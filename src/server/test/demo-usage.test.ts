import { it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { config } from "../src/config.js";
import { buildDemoData, demoId, demoMarkerName, demoUsageMarkerName, manageDemoData, type DemoData } from "../src/demo-data.js";
import { buildDemoUsage, DemoUsage } from "../src/demo-usage.js";
import { consolidateDemoData, demoSampleCatalog, demoSampleRevision, demoSamplesBoundName, DemoSamplePackage, type SampleBinding } from "../src/demo-samples.js";
import type { User } from "../src/domain.js";
import type { Executor, Params } from "../src/db.js";
import type { Repository } from "../src/repository.js";
import type { AzureServices } from "../src/azure.js";
import type { FabricService } from "../src/fabric.js";

const tenantId = randomUUID(), workspaceId = randomUUID(), rootId = randomUUID();
const anchor = new Date("2026-11-24T18:00:00.000Z"), now = new Date("2026-12-07T13:00:00.000Z");
const original = buildDemoData(tenantId, workspaceId, rootId, anchor);
const actor: User = { Id: randomUUID(), ObjectId: randomUUID(), DirectoryId: randomUUID(), TenantId: null,
  DisplayName: "Operator", IsPlatformAdmin: true, IsTenantAdmin: false, DefaultPermissions: 0 };

it("extends only following UTC days with repeatable tenant/date IDs, linked renders and no future events", () => {
  const usage = buildDemoUsage(original, tenantId, "2026-11-24", now);
  assert.deepEqual(buildDemoUsage(original, tenantId.toUpperCase(), "2026-11-24", now), usage);
  const baseIds = new Set([...original.requests, ...original.renders].map(row => row.Id));
  const renders = new Map(usage.renders.map(row => [row.Id, row]));
  const daily = new Map<string, number>();
  for (const request of usage.requests) {
    const date = String(request.ServerReceivedAt).slice(0, 10);
    assert.ok(date > "2026-11-24" && date <= "2026-12-07");
    daily.set(date, (daily.get(date) ?? 0) + 1);
    assert.ok(!baseIds.has(request.Id));
    const render = renders.get(request.RenderId);
    assert.equal(Boolean(render), request.Status === "Rendered");
    if (render) {
      for (const field of ["TenantId", "UserId", "ContentId", "Mode", "RequestedAt", "ServerReceivedAt"])
        assert.equal(render[field], request[field]);
      assert.equal(Date.parse(String(render.RenderedAt)) - Date.parse(String(render.RequestedAt)), render.DurationMs);
    }
  }
  assert.equal(daily.size, 13);
  const weekdays = [...daily].filter(([date]) => ![0, 6].includes(new Date(date).getUTCDay()) && date !== "2026-12-07");
  const weekends = [...daily].filter(([date]) => [0, 6].includes(new Date(date).getUTCDay()));
  assert.ok(weekdays.reduce((sum, [, count]) => sum + count, 0) / weekdays.length >
    weekends.reduce((sum, [, count]) => sum + count, 0) / weekends.length * 2);
  for (const row of [...usage.requests, ...usage.renders]) {
    for (const [key, value] of Object.entries(row)) if (key.endsWith("At")) assert.ok(Date.parse(String(value)) <= now.getTime());
  }
  assert.equal(new Set(usage.requests.map(row => row.Id)).size, usage.requests.length);
  assert.deepEqual(buildDemoUsage(original, tenantId, "2026-12-07", now), { requests: [], renders: [] });
  assert.deepEqual(buildDemoUsage(original, tenantId, "2026-12-06", new Date("2026-12-07T00:00:00Z")), { requests: [], renders: [] });
});

function fixture(bound = false) {
  let data: DemoData = structuredClone(original);
  const settings = new Map<string, string>([[demoMarkerName(tenantId),
    JSON.stringify({ version: 1, anchor: anchor.toISOString(), workspaceId, rootId })]]);
  if (bound) {
    const bindings: SampleBinding[] = demoSampleCatalog.map(sample => {
      const reportId = randomUUID(), modelId = randomUUID(), modelContentId = randomUUID();
      settings.set(`DemoSample:v1:${tenantId}:${sample.key}`, JSON.stringify({ revision: demoSampleRevision,
        workspaceId, reportId, modelId }));
      return { key: sample.key, reportId, modelId, reportContentId: randomUUID(), embedUrl: `https://app.powerbi.com/reportEmbed?reportId=${reportId}`,
        model: { Id: modelContentId, TenantId: tenantId, ExternalId: modelId, Kind: "Model", Name: sample.title,
          ModelExternalId: null, EmbedUrl: null, Published: true, Deleted: false, RequiresIdentity: false, UnsafeDependency: false },
        modelNode: { Id: randomUUID(), TenantId: tenantId, ParentId: rootId, ContentItemId: modelContentId,
          Label: sample.title, BreakInheritance: false, SortOrder: 0 } };
    });
    data = consolidateDemoData(data, bindings, []);
    settings.set(demoSamplesBoundName(tenantId), JSON.stringify({ revision: demoSampleRevision, reports: 6, models: 6 }));
  }
  const calls: { text: string; params: Params }[] = [];
  const state = { workspaceId, latestDay: "2026-11-24", active: false, admin: true, actorObjectId: actor.ObjectId };
  const tx = { query: async (text: string, params: Params = {}) => {
    calls.push({ text, params });
    if (text.startsWith("SELECT * FROM app.Users WHERE Id")) return [{ ...actor, IsPlatformAdmin: state.admin, ObjectId: state.actorObjectId }];
    if (text.startsWith("SELECT Id,WorkspaceId")) return [{ Id: tenantId, WorkspaceId: state.workspaceId }];
    if (text.startsWith("SELECT Value FROM app.Settings")) return settings.has(String(params.name)) ? [{ Value: settings.get(String(params.name)) }] : [];
    if (text.startsWith("SELECT CONVERT")) {
      assert.match(text, /WHERE TenantId=@tenantId AND UserId IN/);
      assert.deepEqual(JSON.parse(String(params.userIds)), Array.from({ length: 15 },
        (_, index) => ({ Id: demoId(tenantId, `user:${index}`) })));
      return [{ LatestDay: state.latestDay }];
    }
    if (text.startsWith("SELECT Id FROM app.ProvisioningOperations")) return state.active ? [{ Id: randomUUID() }] : [];
    if (text.startsWith("SELECT * FROM app.Users WHERE TenantId")) return data.users;
    if (text.startsWith("SELECT * FROM app.Content")) return data.reports;
    if (text.startsWith("SELECT * FROM app.Nodes")) return data.nodes;
    if (text.startsWith("SELECT * FROM app.Grants")) return data.grants;
    if (text.includes("INSERT app.ReportRequests(")) {
      const inserted = JSON.parse(String(params.data)).requests as DemoData["requests"];
      for (const row of inserted) state.latestDay = [state.latestDay, String(row.ServerReceivedAt).slice(0, 10)].sort().at(-1)!;
    }
    if (text.startsWith("MERGE app.Settings")) settings.set(String(params.name), String(params.value));
    return [];
  } } as Executor;
  const repo = { db: { transaction: async <T>(work: (tx: Executor) => Promise<T>) => work(tx) } } as unknown as Repository;
  return { service: new DemoUsage(repo, config), repo, calls, state, settings, data };
}

for (const bound of [false, true]) it(`extends ${bound ? "sample-bound" : "metadata-only"} history atomically without changing existing data and reruns as a no-op`, async () => {
  const f = fixture(bound);
  const result = await f.service.extend(tenantId, actor, workspaceId, "2026-12-07", now);
  assert.ok(result.changed && result.requests > result.renders && result.days === 13);
  const writes = f.calls.filter(call => /\b(?:INSERT|UPDATE|DELETE|MERGE)\b/.test(call.text));
  assert.equal(writes.length, 4);
  assert.ok(writes.every(call => !/\b(?:UPDATE|DELETE)\s+app\.(?:Users|Content|Nodes|Grants|ReportRequests|ReportRenders)/.test(call.text)));
  assert.ok(f.calls[0]!.text.includes("IF @lock<0 THROW"));
  const requestInsert = writes.find(call => call.text.includes("INSERT app.ReportRequests("))!;
  const requests = JSON.parse(String(requestInsert.params.data)).requests as DemoData["requests"];
  const renderInsert = writes.find(call => call.text.includes("INSERT app.ReportRenders("))!;
  const renders = JSON.parse(String(renderInsert.params.data)).renders as DemoData["renders"];
  for (const row of [...requests, ...renders]) {
    assert.equal(row.TenantId, tenantId);
    assert.ok(f.data.users.some(user => user.Id === row.UserId));
    assert.ok(f.data.reports.some(report => report.Id === row.ContentId));
    if (row.ReportId) assert.equal(row.ReportId, f.data.reports.find(report => report.Id === row.ContentId)!.ExternalId);
  }
  assert.ok(f.settings.has(demoUsageMarkerName(tenantId)));
  const before = f.calls.length;
  assert.equal((await f.service.extend(tenantId, actor, workspaceId, "2026-12-07", now)).changed, false);
  assert.ok(!f.calls.slice(before).some(call => /\b(?:INSERT|UPDATE|DELETE|MERGE)\b/.test(call.text)));
  const priorIds = new Set(requests.map(row => row.Id));
  const next = f.calls.length;
  assert.equal((await f.service.extend(tenantId, actor, workspaceId, "2026-12-08", new Date("2026-12-08T19:00:00Z"))).days, 1);
  const nextInsert = f.calls.slice(next).find(call => call.text.includes("INSERT app.ReportRequests("))!;
  const nextRequests = JSON.parse(String(nextInsert.params.data)).requests as DemoData["requests"];
  assert.ok(nextRequests.every(row => !priorIds.has(row.Id) && String(row.ServerReceivedAt).startsWith("2026-12-08")));
});

it("rejects unseeded, changed, protected, active, stale-date and unauthorized targets before history writes", async () => {
  const unseeded = fixture(); unseeded.settings.delete(demoMarkerName(tenantId));
  assert.equal((await unseeded.service.status(tenantId, actor, now)).available, false);
  await assert.rejects(unseeded.service.extend(tenantId, actor, workspaceId, "2026-12-07", now), { code: "DemoDataMissing" });
  const cases: [(f: ReturnType<typeof fixture>) => void, string][] = [
    [f => { f.state.workspaceId = randomUUID(); }, "DemoTenantChanged"],
    [f => { f.state.active = true; }, "SetupInProgress"],
    [f => { f.state.admin = false; }, "PlatformAdminRequired"],
    [f => { f.state.actorObjectId = randomUUID(); }, "PlatformAdminRequired"],
    [f => { f.state.latestDay = "2026-12-08"; }, "DemoUsageFuture"],
    [f => { f.data.users[0]!.ObjectId = randomUUID(); }, "DemoUsersChanged"],
    [f => { f.data.reports[0]!.ExternalId = randomUUID(); }, "DemoTenantChanged"],
  ];
  for (const [change, code] of cases) {
    const f = fixture(); change(f);
    await assert.rejects(f.service.extend(tenantId, actor, workspaceId, "2026-12-07", now), { code });
    assert.ok(!f.calls.some(call => call.text.includes("INSERT app.Report")));
  }
  const stale = fixture();
  await assert.rejects(stale.service.extend(tenantId, actor, workspaceId, "2026-12-06", now), { code: "DemoUsageDateChanged" });
  const protectedTarget = fixture();
  const protectedService = new DemoUsage(protectedTarget.repo, { ...config, PlatformAgentWorkspaceId: workspaceId });
  await assert.rejects(protectedService.extend(tenantId, actor, workspaceId, "2026-12-07", now), { code: "ProtectedManagementResource" });
});

it("uses the current permissions and sample bindings without granting access or inventing usage for inactive reports/users", async () => {
  const f = fixture(true);
  const revokedUser = String(f.data.users[0]!.Id);
  f.data.grants = f.data.grants.filter(grant => grant.UserId !== revokedUser);
  const noUsage = demoId(tenantId, "report:8");
  const result = await f.service.extend(tenantId, actor, workspaceId, "2026-12-07", now);
  assert.ok(result.changed);
  const requestInsert = f.calls.find(call => call.text.includes("INSERT app.ReportRequests("))!;
  const requests = JSON.parse(String(requestInsert.params.data)).requests as DemoData["requests"];
  assert.ok(requests.every(row => row.UserId !== revokedUser && row.ContentId !== noUsage &&
    row.UserId !== demoId(tenantId, "user:14")));
  const broken = fixture(true);
  broken.data.reports.find(row => row.Kind === "Report")!.ExternalId = randomUUID();
  await assert.rejects(broken.service.extend(tenantId, actor, workspaceId, "2026-12-07", now), { code: "DemoTenantChanged" });
});

it("prevents the original seed/remove and sample conversion commands from orphaning extended history", async () => {
  const tx = { query: async (text: string, params: Params = {}) => {
    if (text.startsWith("SELECT t.Id")) return [{ Id: tenantId, WorkspaceId: workspaceId, RootId: rootId }];
    if (params.name === demoUsageMarkerName(tenantId)) return [{ Value: "{}" }];
    if (text.includes("INSERT app.") || text.startsWith("DELETE")) assert.fail("No history mutation is allowed");
    return [];
  } } as Executor;
  const db = { transaction: async <T>(work: (tx: Executor) => Promise<T>) => work(tx) };
  await assert.rejects(manageDemoData(db, [tenantId], "remove"), { code: "DemoUsageManaged" });
  const repo = { tenant: async () => ({ Id: tenantId, WorkspaceId: workspaceId }), db: {
    read: async () => [{ Value: "{}" }],
  } } as unknown as Repository;
  const service = new DemoSamplePackage(repo, { config } as AzureServices, {} as FabricService);
  await assert.rejects(service.apply(tenantId, new Map(), false), { code: "DemoUsageManaged" });
});
