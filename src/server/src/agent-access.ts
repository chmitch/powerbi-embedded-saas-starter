import { createHash } from "node:crypto";
import type { Repository } from "./repository.js";
import type { ContentItem, Grant, NavigationNode, Tenant, User } from "./domain.js";
import { assertEmbedding, effectivePermissions, Permission, sameId } from "./domain.js";
import { AppError, requireCondition } from "./errors.js";

export function reportAccessRows(tenant: Tenant, users: User[], content: ContentItem[], nodes: NavigationNode[], grants: Grant[]) {
  const reports = content.filter(item => sameId(item.TenantId, tenant.Id) && item.Kind === "Report" && !item.Deleted);
  const members = users.filter(user => sameId(user.TenantId, tenant.Id));
  requireCondition(reports.length * members.length <= 50_000, 409, "AgentInventoryTooLarge",
    "This tenant exceeds the chat permission-snapshot limit. Use the administration console to review access.");
  return members.flatMap(user => reports.map(report => {
    const node = nodes.find(n => sameId(n.TenantId, tenant.Id) && sameId(n.ContentItemId, report.Id));
    const model = content.find(m => sameId(m.TenantId, tenant.Id) && m.Kind === "Model" && sameId(m.ExternalId, report.ModelExternalId));
    const modelNode = model && nodes.find(n => sameId(n.TenantId, tenant.Id) && sameId(n.ContentItemId, model.Id));
    const mask = node ? effectivePermissions(user, node.Id, nodes, grants) : 0;
    const modelMask = modelNode ? effectivePermissions(user, modelNode.Id, nodes, grants) : 0;
    const allowed = (mode: "view" | "edit" | "copy") => {
      if (!node || !model) return false;
      try {
        assertEmbedding(user, tenant, report, model, mask, mode, modelMask);
        if (mode === "copy") {
          const root = nodes.find(n => sameId(n.TenantId, tenant.Id) && !n.ParentId);
          return Boolean(root && (effectivePermissions(user, root.Id, nodes, grants) & Permission.CreateReport));
        }
        return true;
      } catch (error) { if (error instanceof AppError) return false; throw error; }
    };
    return { userId: user.Id, reportId: report.Id, userDisplayName: user.DisplayName, reportName: report.Name,
      permissionMask: mask, canView: allowed("view"), canEdit: allowed("edit"), canCopy: allowed("copy") };
  })).sort((a, b) => a.userId.localeCompare(b.userId) || a.reportId.localeCompare(b.reportId));
}

export async function refreshAgentAccess(repo: Repository, tenantId: string) {
  return repo.db.transaction(async tx => {
    const [tenant] = await tx.query<Tenant>("SELECT * FROM app.Tenants WITH(HOLDLOCK) WHERE Id=@id", { id: tenantId });
    requireCondition(tenant, 404, "NotFound", "Tenant not found.");
    const users = await tx.query<User>("SELECT * FROM app.Users WITH(HOLDLOCK) WHERE TenantId=@id ORDER BY Id", { id: tenantId });
    const content = await tx.query<ContentItem>("SELECT * FROM app.Content WITH(HOLDLOCK) WHERE TenantId=@id ORDER BY Id", { id: tenantId });
    const nodes = await tx.query<NavigationNode>("SELECT * FROM app.Nodes WITH(HOLDLOCK) WHERE TenantId=@id ORDER BY Id", { id: tenantId });
    const grants = await tx.query<Grant>("SELECT * FROM app.Grants WITH(HOLDLOCK) WHERE TenantId=@id ORDER BY NodeId,UserId", { id: tenantId });
    const rows = reportAccessRows(tenant, users, content, nodes, grants);
    const hash = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    const snapshotId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    const [existing] = await tx.query<{ count: number; snapshotId: string | null; computedAt: Date | null }>(`SELECT COUNT(*) AS count,
      MIN(CONVERT(nvarchar(36),SnapshotId)) AS snapshotId,MIN(ComputedAt) AS computedAt
      FROM app.AgentReportAccess WITH(UPDLOCK,HOLDLOCK) WHERE TenantId=@id`, { id: tenantId });
    if (existing?.count === rows.length && sameId(existing.snapshotId, snapshotId)) {
      return { snapshotId, rows: rows.length, computedAt: new Date(existing.computedAt!).toISOString() };
    }
    const computedAt = new Date();
    await tx.query(`DELETE app.AgentReportAccess WHERE TenantId=@id;
      INSERT app.AgentReportAccess(TenantId,UserId,ReportId,UserDisplayName,ReportName,PermissionMask,CanView,CanEdit,CanCopy,SnapshotId,ComputedAt)
      SELECT @id,userId,reportId,userDisplayName,reportName,permissionMask,canView,canEdit,canCopy,@snapshotId,@computedAt
      FROM OPENJSON(@rows) WITH(userId uniqueidentifier,reportId uniqueidentifier,userDisplayName nvarchar(200),
        reportName nvarchar(200),permissionMask int,canView bit,canEdit bit,canCopy bit);`,
    { id: tenantId, rows: JSON.stringify(rows), snapshotId, computedAt });
    return { snapshotId, rows: rows.length, computedAt: computedAt.toISOString() };
  });
}
