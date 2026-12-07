import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import type { Executor } from "./db.js";
import type { Repository } from "./repository.js";
import { assertNotManagementResource, effectivePermissions, Permission, sameId, type ContentItem, type Grant,
  type NavigationNode, type User } from "./domain.js";
import { requireCondition } from "./errors.js";
import { buildDemoData, demoFields, demoId, demoMarkerName, demoSource, demoUsageMarkerName, type DemoData } from "./demo-data.js";
import { demoSampleCatalog, demoSampleRevision, demoSamplesBoundName } from "./demo-samples.js";

const day = 86_400_000;
const manifestSchema = z.object({ version: z.literal(1), anchor: z.iso.datetime(), workspaceId: z.uuid(), rootId: z.uuid() });
type Usage = Pick<DemoData, "requests" | "renders">;

export function buildDemoUsage(template: Usage, tenantId: string, lastDay: string, now: Date): Usage {
  z.uuid().parse(tenantId); z.iso.date().parse(lastDay);
  requireCondition(Number.isFinite(now.getTime()), 400, "InvalidDemoDate", "Use a valid demo history end date.");
  const dates = new Map<string, DemoData["requests"]>();
  const renders = new Map(template.renders.map(row => [String(row.Id).toLowerCase(), row]));
  for (const row of template.requests) {
    const date = String(row.ServerReceivedAt).slice(0, 10);
    dates.set(date, [...(dates.get(date) ?? []), row]);
  }
  const sourceDates = [...dates.keys()].sort().slice(0, -1);
  const result: Usage = { requests: [], renders: [] };
  for (let time = Date.parse(lastDay) + day; time <= now.getTime(); time += day) {
    const date = new Date(time).toISOString().slice(0, 10);
    const candidates = sourceDates.filter(source => new Date(source).getUTCDay() === new Date(time).getUTCDay());
    if (!candidates.length) continue;
    const choice = createHash("sha256").update(`${tenantId.toLowerCase()}:${date}`).digest().readUInt32LE(0);
    const sourceDate = candidates[choice % candidates.length]!;
    const shift = time - Date.parse(sourceDate);
    const shifted = (row: DemoData["requests"][number]) => Object.fromEntries(Object.entries(row)
      .map(([key, value]) => [key, key.endsWith("At") ? new Date(Date.parse(String(value)) + shift).toISOString() : value]));
    for (const original of dates.get(sourceDate)!) {
      const render = renders.get(String(original.RenderId).toLowerCase());
      const request = shifted(original), completed = render ? shifted(render) : undefined;
      if ([request, ...(completed ? [completed] : [])].some(row => Object.entries(row)
        .some(([key, value]) => key.endsWith("At") && Date.parse(String(value)) > now.getTime()))) continue;
      const renderId = demoId(tenantId, `usage:${date}:render:${original.Id}`);
      result.requests.push({ ...request, Id: demoId(tenantId, `usage:${date}:request:${original.Id}`), RenderId: renderId });
      if (completed) result.renders.push({ ...completed, Id: renderId });
    }
  }
  return result;
}

export class DemoUsage {
  constructor(private repo: Repository, private config: AppConfig) {}

  private async context(tx: Executor, tenantId: string, actor: User) {
    requireCondition(actor.IsPlatformAdmin, 403, "PlatformAdminRequired", "Platform administrator permission is required.");
    const [current] = await tx.query<User>("SELECT * FROM app.Users WHERE Id=@actorId", { actorId: actor.Id });
    requireCondition(current?.IsPlatformAdmin && sameId(current.ObjectId, actor.ObjectId) && sameId(current.DirectoryId, actor.DirectoryId),
      403, "PlatformAdminRequired", "Your platform administrator identity or role changed. Sign in again.");
    const [tenant] = await tx.query<{ Id: string; WorkspaceId: string | null }>(
      "SELECT Id,WorkspaceId FROM app.Tenants WHERE Id=@tenantId", { tenantId });
    requireCondition(tenant, 404, "NotFound", "Tenant not found.");
    assertNotManagementResource(tenant.WorkspaceId, this.config.ManagementWorkspaceId, this.config.AgentWorkspaceId,
      this.config.PlatformAgentWorkspaceId);
    const [marker] = await tx.query<{ Value: string }>("SELECT Value FROM app.Settings WHERE Name=@name",
      { name: demoMarkerName(tenantId) });
    if (!marker) return { tenant, manifest: null, latestDay: null };
    const manifest = manifestSchema.parse(JSON.parse(marker.Value));
    requireCondition(sameId(manifest.workspaceId, tenant.WorkspaceId), 409, "DemoTenantChanged",
      "The tenant workspace changed. Review the demo package before extending history.");
    const userIds = Array.from({ length: 15 }, (_, index) => ({ Id: demoId(tenantId, `user:${index}`) }));
    const [latest] = await tx.query<{ LatestDay: string | null }>(`SELECT CONVERT(char(10),MAX(ServerReceivedAt),23) AS LatestDay FROM (
      SELECT ServerReceivedAt FROM app.ReportRequests WHERE TenantId=@tenantId AND UserId IN
        (SELECT Id FROM OPENJSON(@userIds) WITH(Id uniqueidentifier))
      UNION ALL SELECT ServerReceivedAt FROM app.ReportRenders WHERE TenantId=@tenantId AND UserId IN
        (SELECT Id FROM OPENJSON(@userIds) WITH(Id uniqueidentifier))
    ) demoUsage`, { tenantId, userIds: JSON.stringify(userIds) });
    return { tenant, manifest, latestDay: latest?.LatestDay ?? null };
  }

  async status(tenantId: string, actor: User, now = new Date()) {
    return this.repo.db.transaction(async tx => {
      const { tenant, manifest, latestDay } = await this.context(tx, tenantId, actor);
      return { available: Boolean(manifest), workspaceId: tenant.WorkspaceId, latestDay, today: now.toISOString().slice(0, 10) };
    });
  }

  async extend(tenantId: string, actor: User, workspaceId: string, through: string, now = new Date()) {
    requireCondition(through === now.toISOString().slice(0, 10), 409, "DemoUsageDateChanged",
      "The UTC date changed. Refresh the demo usage preview before confirming.");
    return this.repo.db.transaction(async tx => {
      await tx.query(`DECLARE @lock int;
        EXEC @lock=sp_getapplock @Resource=@resource,@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=30000;
        IF @lock<0 THROW 51001,'Demo usage lock unavailable',1;`, { resource: `sync:${tenantId.toLowerCase()}` });
      const { tenant, manifest, latestDay } = await this.context(tx, tenantId, actor);
      requireCondition(manifest && latestDay, 409, "DemoDataMissing", "Install demo data with synthetic history before extending usage.");
      requireCondition(sameId(tenant.WorkspaceId, workspaceId), 409, "DemoTenantChanged",
        "The tenant workspace changed. Refresh and confirm again.");
      const active = await tx.query("SELECT Id FROM app.ProvisioningOperations WHERE TenantId=@tenantId AND Status='Running'", { tenantId });
      requireCondition(!active.length, 409, "SetupInProgress", "Wait for tenant setup or demo installation to finish.");
      requireCondition(latestDay <= through, 409, "DemoUsageFuture", "Synthetic history contains future dates. Review it before extending.");
      if (latestDay === through) return { changed: false, from: null, through, days: 0, requests: 0, renders: 0 };
      let template = buildDemoData(tenantId, workspaceId, manifest.rootId, new Date(manifest.anchor));
      const users = await tx.query<User>("SELECT * FROM app.Users WHERE TenantId=@tenantId", { tenantId });
      for (const expected of template.users) {
        const user = users.find(user => sameId(user.Id, String(expected.Id)));
        requireCondition(user && sameId(user.DirectoryId, String(expected.DirectoryId)) && sameId(user.ObjectId, String(expected.ObjectId)) &&
          !user.IsPlatformAdmin && !user.IsTenantAdmin, 409, "DemoUsersChanged",
        "Synthetic users changed or are missing. Review demo ownership before extending history.");
      }
      const content = await tx.query<ContentItem>("SELECT * FROM app.Content WHERE TenantId=@tenantId", { tenantId });
      const nodes = await tx.query<NavigationNode>("SELECT * FROM app.Nodes WHERE TenantId=@tenantId", { tenantId });
      const grants = await tx.query<Grant>("SELECT * FROM app.Grants WHERE TenantId=@tenantId", { tenantId });
      const [bound] = await tx.query<{ Value: string }>("SELECT Value FROM app.Settings WHERE Name=@name",
        { name: demoSamplesBoundName(tenantId) });
      if (bound) {
        z.object({ revision: z.literal(demoSampleRevision), reports: z.literal(6), models: z.literal(6) }).parse(JSON.parse(bound.Value));
        const mapping = new Map<string, ContentItem>();
        for (const sample of demoSampleCatalog) {
          const [journal] = await tx.query<{ Value: string }>("SELECT Value FROM app.Settings WHERE Name=@name",
            { name: `DemoSample:v1:${tenantId.toLowerCase()}:${sample.key}` });
          requireCondition(journal, 409, "DemoBindingsIncomplete", "The sample ownership journal is missing.");
          const state = z.object({ revision: z.literal(demoSampleRevision), workspaceId: z.uuid(), reportId: z.uuid(), modelId: z.uuid() })
            .parse(JSON.parse(journal.Value));
          const report = content.find(item => sameId(item.Id, demoId(tenantId, `report:${sample.slot}`)));
          requireCondition(sameId(state.workspaceId, workspaceId) && report?.Kind === "Report" &&
            sameId(report.ExternalId, state.reportId) && sameId(report.ModelExternalId, state.modelId),
          409, "DemoTenantChanged", "A demo report binding changed. Review the sample package before extending history.");
          for (const source of sample.sources) mapping.set(demoId(tenantId, `report:${source}`), report);
        }
        template = { ...template,
          requests: template.requests.map(row => ({ ...row, ContentId: mapping.get(String(row.ContentId))!.Id })),
          renders: template.renders.map(row => ({ ...row, ContentId: mapping.get(String(row.ContentId))!.Id })) };
      } else {
        for (const expected of template.reports) {
          const report = content.find(item => sameId(item.Id, String(expected.Id)));
          requireCondition(report?.Kind === "Report" && sameId(report.ExternalId, String(expected.ExternalId)) &&
            !report.Published && !report.ModelExternalId && !report.EmbedUrl, 409, "DemoTenantChanged",
          "A metadata-only demo report changed. Review its ownership before extending history.");
        }
      }
      const eligible: DemoData["requests"] = template.requests.filter(row => {
        const user = users.find(user => sameId(user.Id, String(row.UserId)))!;
        const report = content.find(item => sameId(item.Id, String(row.ContentId)));
        const node = nodes.find(node => sameId(node.ContentItemId, report?.Id));
        if (!report || report.Deleted || !node || (bound && (!report.Published || report.UnsafeDependency || report.RequiresIdentity))) return false;
        const mask = effectivePermissions(user, node.Id, nodes, grants);
        if (!(mask & Permission.ViewReport)) return false;
        if (row.Mode !== "view") {
          const model = content.find(item => item.Kind === "Model" && sameId(item.ExternalId, report.ModelExternalId));
          const modelNode = nodes.find(node => sameId(node.ContentItemId, model?.Id));
          if (!(mask & Permission.EditReport) || (row.Mode === "copy" && !(mask & Permission.CopyReport)) ||
            (bound && (!model || model.Deleted || model.UnsafeDependency || model.RequiresIdentity || !modelNode ||
              !(effectivePermissions(user, modelNode.Id, nodes, grants) & Permission.UseSemanticModelForAuthoring)))) return false;
        }
        return true;
      }).map(row => ({ ...row, ReportName: content.find(item => sameId(item.Id, String(row.ContentId)))!.Name,
        UserDisplayName: users.find(user => sameId(user.Id, String(row.UserId)))!.DisplayName }));
      const requestIds = new Set(eligible.map(row => String(row.RenderId)));
      const renders = template.renders.filter(row => requestIds.has(String(row.Id))).map(row => {
        const report = content.find(item => sameId(item.Id, String(row.ContentId)))!;
        return { ...row, ReportId: report.ExternalId, ReportName: report.Name,
          UserDisplayName: users.find(user => sameId(user.Id, String(row.UserId)))!.DisplayName };
      });
      requireCondition(eligible.length, 409, "DemoUsageNoEligibleData", "No demo users currently have access to usable demo reports.");
      const data = buildDemoUsage({ requests: eligible, renders }, tenantId, latestDay, now);
      for (const section of ["requests", "renders"] as const) {
        const columns = Object.keys(demoFields[section][1]).map(key => `[${key}]`).join(",");
        await tx.query(`IF EXISTS(SELECT 1 FROM app.${demoFields[section][0]} a JOIN ${demoSource(section)} b ON a.Id=b.Id)
          THROW 51001,'Demo usage IDs already exist outside the observed history; review before retrying',1;
          INSERT app.${demoFields[section][0]}(${columns}) SELECT ${columns} FROM ${demoSource(section)}`,
        { data: JSON.stringify({ [section]: data[section] }) });
      }
      if (data.requests.length) {
        await tx.query(`MERGE app.Settings WITH(HOLDLOCK) AS t USING(SELECT @name AS Name) s ON t.Name=s.Name
          WHEN MATCHED THEN UPDATE SET Value=@value WHEN NOT MATCHED THEN INSERT(Name,Value) VALUES(@name,@value);`,
        { name: demoUsageMarkerName(tenantId), value: JSON.stringify({ version: 1, workspaceId, through }) });
        await tx.query(`INSERT app.Audit(ActorId,TenantId,Action,ResourceId,Outcome)
          VALUES(@actorId,@tenantId,'ExtendDemoUsage',@resource,'Succeeded')`,
        { actorId: actor.Id, tenantId, resource: `${latestDay} through ${through}: ${data.requests.length} synthetic requests` });
      }
      const addedDates = [...new Set(data.requests.map(row => String(row.ServerReceivedAt).slice(0, 10)))].sort();
      return { changed: Boolean(data.requests.length), from: addedDates[0] ?? null, through, days: addedDates.length,
        requests: data.requests.length, renders: data.renders.length };
    });
  }
}
