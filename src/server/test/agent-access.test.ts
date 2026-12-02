import { it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { refreshAgentAccess, reportAccessRows } from "../src/agent-access.js";
import type { Repository } from "../src/repository.js";
import type { Executor, Params } from "../src/db.js";
import { Permission as P, type ContentItem, type Grant, type NavigationNode, type Tenant, type User } from "../src/domain.js";

it("computes inherited effective access with the embedding rules, not administrator roles or direct grants", () => {
  const tenant = { Id: randomUUID(), WorkspaceId: randomUUID() } as Tenant;
  const user = { Id: randomUUID(), TenantId: tenant.Id, DisplayName: "Admin", IsTenantAdmin: true,
    IsPlatformAdmin: true, DefaultPermissions: P.ViewReport | P.CreateReport } as User;
  const model = { Id: randomUUID(), TenantId: tenant.Id, ExternalId: randomUUID(), Kind: "Model", Published: true } as ContentItem;
  const report = { Id: randomUUID(), TenantId: tenant.Id, ExternalId: randomUUID(), Kind: "Report",
    ModelExternalId: model.ExternalId, Name: "Report", Published: true } as ContentItem;
  const root = { Id: randomUUID(), TenantId: tenant.Id, ParentId: null } as NavigationNode;
  const folder = { Id: randomUUID(), TenantId: tenant.Id, ParentId: root.Id } as NavigationNode;
  const node = { Id: randomUUID(), TenantId: tenant.Id, ParentId: folder.Id, ContentItemId: report.Id } as NavigationNode;
  const modelNode = { Id: randomUUID(), TenantId: tenant.Id, ParentId: root.Id, ContentItemId: model.Id } as NavigationNode;
  const nodes = [root, folder, node, modelNode], content = [model, report];
  const rows = (grants: Grant[] = []) => reportAccessRows(tenant, [user], content, nodes, grants);
  assert.equal(rows()[0]!.canView, true);
  assert.equal(rows()[0]!.canEdit, false);
  folder.BreakInheritance = true;
  assert.equal(rows()[0]!.canView, false);
  const grants = [{ TenantId: tenant.Id, NodeId: folder.Id, UserId: user.Id, Mask: P.ViewReport | P.EditReport | P.CopyReport },
    { TenantId: tenant.Id, NodeId: modelNode.Id, UserId: user.Id, Mask: P.UseSemanticModelForAuthoring }];
  assert.deepEqual([rows(grants)[0]!.canView, rows(grants)[0]!.canEdit, rows(grants)[0]!.canCopy], [true, true, true]);
  user.DefaultPermissions = 0;
  assert.equal(rows(grants)[0]!.canCopy, false);
  report.Published = false; assert.equal(rows(grants)[0]!.canView, false);
  report.Published = true; model.RequiresIdentity = true; assert.equal(rows(grants)[0]!.canView, false);
  model.RequiresIdentity = false; model.UnsafeDependency = true; assert.equal(rows(grants)[0]!.canView, false);
  model.UnsafeDependency = false; folder.ParentId = node.Id; folder.BreakInheritance = false;
  assert.throws(() => rows(grants), { code: "NavigationCycle" });
});

it("excludes foreign identities/reports and never interprets foreign grants as permission", () => {
  const tenant = { Id: randomUUID(), WorkspaceId: randomUUID() } as Tenant, other = randomUUID();
  const user = { Id: randomUUID(), TenantId: tenant.Id, DefaultPermissions: 0 } as User;
  const report = { Id: randomUUID(), TenantId: tenant.Id, Kind: "Report", Published: true } as ContentItem;
  const node = { Id: randomUUID(), TenantId: tenant.Id, ContentItemId: report.Id } as NavigationNode;
  const result = reportAccessRows(tenant, [user, { ...user, Id: randomUUID(), TenantId: other }],
    [report, { ...report, Id: randomUUID(), TenantId: other }], [node],
    [{ TenantId: other, NodeId: node.Id, UserId: user.Id, Mask: 127 }]);
  assert.equal(result.length, 1); assert.equal(result[0]!.permissionMask, 0); assert.equal(result[0]!.canView, false);
});

it("reuses replicated snapshot versions and timestamps until effective access or its display metadata changes", async () => {
  const tenant = { Id: randomUUID(), WorkspaceId: randomUUID() } as Tenant;
  const user = { Id: randomUUID(), TenantId: tenant.Id, DisplayName: "Reader", DefaultPermissions: P.ViewReport } as User;
  const model = { Id: randomUUID(), TenantId: tenant.Id, ExternalId: randomUUID(), Kind: "Model", Published: true } as ContentItem;
  const report = { Id: randomUUID(), TenantId: tenant.Id, ExternalId: randomUUID(), Kind: "Report",
    ModelExternalId: model.ExternalId, Name: "Sales", Published: true } as ContentItem;
  const root = { Id: randomUUID(), TenantId: tenant.Id, ParentId: null } as NavigationNode;
  const node = { Id: randomUUID(), TenantId: tenant.Id, ParentId: root.Id, ContentItemId: report.Id } as NavigationNode;
  let saved: { count: number; snapshotId: string; computedAt: Date } | undefined, writes = 0;
  const query = async <T>(text: string, params: Params = {}): Promise<T[]> => {
    assert.equal(params.id, tenant.Id);
    if (text.startsWith("SELECT *")) {
      assert.match(text, /WITH\(HOLDLOCK\)/);
      return (text.includes("app.Tenants") ? [tenant] : text.includes("app.Users") ? [user] :
        text.includes("app.Content") ? [model, report] : text.includes("app.Nodes") ? [root, node] : []) as T[];
    }
    if (text.startsWith("SELECT COUNT")) return (saved ? [saved] : []) as T[];
    assert.match(text, /DELETE app.AgentReportAccess WHERE TenantId=@id/);
    const rows = JSON.parse(String(params.rows)) as { canView: boolean }[];
    assert.equal(rows[0]!.canView, report.Published && Boolean(user.DefaultPermissions & P.ViewReport));
    saved = { count: rows.length, snapshotId: String(params.snapshotId), computedAt: params.computedAt as Date };
    writes++; return [];
  };
  const repo = { db: { transaction: <T>(work: (tx: Executor) => Promise<T>) => work({ query }) } } as Repository;
  const initial = await refreshAgentAccess(repo, tenant.Id);
  saved!.computedAt = new Date("2026-01-01T00:00:00Z");
  const unchanged = await refreshAgentAccess(repo, tenant.Id);
  assert.equal(unchanged.snapshotId, initial.snapshotId);
  assert.equal(unchanged.computedAt, "2026-01-01T00:00:00.000Z"); assert.equal(writes, 1);
  user.DefaultPermissions = 0;
  const revoked = await refreshAgentAccess(repo, tenant.Id);
  assert.notEqual(revoked.snapshotId, initial.snapshotId); assert.equal(writes, 2);
  report.Name = "Renamed";
  assert.notEqual((await refreshAgentAccess(repo, tenant.Id)).snapshotId, revoked.snapshotId);
  user.DefaultPermissions = P.ViewReport;
  const restored = await refreshAgentAccess(repo, tenant.Id);
  report.Published = false;
  assert.notEqual((await refreshAgentAccess(repo, tenant.Id)).snapshotId, restored.snapshotId);
});
