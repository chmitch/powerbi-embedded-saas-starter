import { createHash } from "node:crypto";
import sql from "mssql";
import { ClientSecretCredential, type TokenCredential } from "@azure/identity";
import type { AppConfig } from "./config.js";
import type { Repository } from "./repository.js";
import type { AzureServices } from "./azure.js";
import { sameId } from "./domain.js";
import { requireCondition } from "./errors.js";
import { isAnalyticsSelectDenied } from "./analytics-security.js";

export const platformViews = {
  Snapshot: "SELECT SnapshotId,ComputedAt,FromDate,ThroughDate,TenantRows,DailyRows FROM app.PlatformAgentSnapshot WHERE Id=1",
  Tenants: `SELECT CONVERT(uniqueidentifier,TenantId) AS TenantId,TenantName,Status,HasWorkspace,LastCheckedAt,
    Users,Reports,CONVERT(uniqueidentifier,SnapshotId) AS SnapshotId FROM app.PlatformAgentTenants`,
  DailyUsage: `SELECT CONVERT(uniqueidentifier,TenantId) AS TenantId,DayUtc,Requests,FailedRequests,UnconfirmedRequests,
    CompletedRenders,TotalDurationMs,CONVERT(uniqueidentifier,SnapshotId) AS SnapshotId FROM app.PlatformAgentDailyUsage`,
} as const;
export const platformTables = ["PlatformAgentSnapshot", "PlatformAgentTenants", "PlatformAgentDailyUsage",
  "PlatformAgentConversations", "PlatformAgentMessages"] as const;
const deniedTables = ["Tenants", "Users", "Content", "Nodes", "Grants", "ReportRequests", "ReportRenders", "Sessions",
  "Settings", "Audit", "ProvisioningOperations", "AnalyticsPrincipalTenants", "AgentReportAccess", "AgentConversations",
  "AgentMessages", ...platformTables];
export interface PlatformSnapshot { snapshotId: string; computedAt: string; from: string; through: string; tenantRows: number; dailyRows: number }
export async function platformIdentity(repo: Repository, c: AppConfig) {
  requireCondition(platformAnalyticsConfigured(c), 409, "PlatformAnalyticsNotConfigured", "Configure the dedicated platform identity first.");
  const tenants = await repo.db.read(`SELECT Id FROM app.Tenants
    WHERE EmbeddingClientId=@clientId OR EmbeddingObjectId=@objectId
    UNION ALL SELECT TenantId FROM app.AnalyticsPrincipalTenants WHERE ClientId=@clientId OR ObjectId=@objectId`,
  { clientId: c.PlatformAgentClientId, objectId: c.PlatformAgentObjectId });
  requireCondition(!tenants.length, 409, "PlatformAnalyticsBoundaryInvalid", "The platform agent cannot reuse any tenant's principal.");
}

export async function readPlatformSnapshot(repo: Repository): Promise<PlatformSnapshot> {
  const [row] = await repo.db.read<{
    SnapshotId: string; ComputedAt: Date; FromDate: Date; ThroughDate: Date; TenantRows: number; DailyRows: number;
  }>("SELECT * FROM app.PlatformAgentSnapshot WHERE Id=1");
  requireCondition(row, 409, "PlatformSnapshotMissing", "Explicitly refresh the platform aggregate snapshot before verifying it.");
  return { snapshotId: row.SnapshotId, computedAt: new Date(row.ComputedAt).toISOString(),
    from: new Date(row.FromDate).toISOString().slice(0, 10), through: new Date(row.ThroughDate).toISOString().slice(0, 10),
    tenantRows: row.TenantRows, dailyRows: row.DailyRows };
}

export function platformAnalyticsConfigured(c: AppConfig) {
  const pins = [c.PlatformAgentWorkspaceId, c.PlatformAgentClientId, c.PlatformAgentObjectId, c.PlatformAgentSecretName,
    c.PlatformAnalyticsReaderGroupId, c.PlatformAnalyticsReaderGroupName];
  if (!pins.some(Boolean)) return false;
  requireCondition(pins.every(Boolean) && c.AnalyticsEndpointId && c.AnalyticsSqlServer && c.AnalyticsSqlDatabase,
    409, "PlatformAnalyticsNotConfigured", "Complete the dedicated platform agent identity, workspace and analytics pins.");
  requireCondition(![c.ManagementWorkspaceId, c.AgentWorkspaceId].some(id => sameId(id, c.PlatformAgentWorkspaceId)) &&
    !sameId(c.PlatformAnalyticsReaderGroupId, c.AnalyticsReaderGroupId) &&
    c.PlatformAnalyticsReaderGroupName.toLowerCase() !== c.AnalyticsReaderGroupName.toLowerCase() &&
    ![c.WebClientId, c.RuntimeManagedIdentityClientId, c.ProvisioningManagedIdentityClientId].some(id => sameId(id, c.PlatformAgentClientId)) &&
    ![c.WebClientSecretName, c.SessionSecretName].includes(c.PlatformAgentSecretName),
  409, "PlatformAnalyticsBoundaryInvalid", "Platform chat requires a separate protected workspace, reader group and dedicated service principal/credential.");
  return true;
}

export async function refreshPlatformSnapshot(repo: Repository, now = new Date()): Promise<PlatformSnapshot> {
  const through = now.toISOString().slice(0, 10), start = new Date(Date.parse(through) - 365 * 86400000);
  const from = start.toISOString().slice(0, 10), until = new Date(Date.parse(through) + 86400000);
  return repo.db.transaction(async tx => {
    await tx.query(`DECLARE @lock int;
      EXEC @lock=sp_getapplock @Resource='PBIEmbeddedAOD:platform-agent-snapshot',@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=30000;
      IF @lock<0 THROW 51001,'Platform snapshot lock unavailable',1;`);
    const tenants = await tx.query(`SELECT t.Id AS tenantId,t.Name AS tenantName,t.Status AS status,
      CONVERT(bit,CASE WHEN t.WorkspaceId IS NULL THEN 0 ELSE 1 END) AS hasWorkspace,t.LastCheckedAt AS lastCheckedAt,
      (SELECT COUNT(*) FROM app.Users u WHERE u.TenantId=t.Id) AS users,
      (SELECT COUNT(*) FROM app.Content c WHERE c.TenantId=t.Id AND c.Kind='Report' AND c.Deleted=0) AS reports
      FROM app.Tenants t ORDER BY t.Id`);
    const daily = await tx.query(`SELECT TenantId AS tenantId,CONVERT(char(10),DayUtc,23) AS dayUtc,
      SUM(Requests) AS requests,SUM(FailedRequests) AS failedRequests,SUM(UnconfirmedRequests) AS unconfirmedRequests,
      SUM(CompletedRenders) AS completedRenders,SUM(TotalDurationMs) AS totalDurationMs FROM (
        SELECT q.TenantId,CONVERT(date,q.ServerReceivedAt) AS DayUtc,COUNT(*) AS Requests,
          SUM(CASE WHEN q.Status='Failed' THEN 1 ELSE 0 END) AS FailedRequests,
          SUM(CASE WHEN q.Status IN ('Requested','Authorized') THEN 1 ELSE 0 END) AS UnconfirmedRequests,
          0 AS CompletedRenders,CONVERT(bigint,0) AS TotalDurationMs
        FROM app.ReportRequests q JOIN app.Tenants t ON t.Id=q.TenantId
        WHERE q.ServerReceivedAt>=@start AND q.ServerReceivedAt<@until GROUP BY q.TenantId,CONVERT(date,q.ServerReceivedAt)
        UNION ALL
        SELECT r.TenantId,CONVERT(date,r.ServerReceivedAt),0,0,0,COUNT(*),SUM(CONVERT(bigint,r.DurationMs))
        FROM app.ReportRenders r JOIN app.Tenants t ON t.Id=r.TenantId
        WHERE r.ServerReceivedAt>=@start AND r.ServerReceivedAt<@until GROUP BY r.TenantId,CONVERT(date,r.ServerReceivedAt)
      ) d GROUP BY TenantId,DayUtc ORDER BY TenantId,DayUtc`, { start, until });
    requireCondition(tenants.length <= 1000 && daily.length <= 366000, 409, "PlatformSnapshotTooLarge",
      "The platform chat snapshot exceeds the initial 1,000-tenant/366-day limit.");
    const hash = createHash("sha256").update(JSON.stringify({ from, through, tenants, daily })).digest("hex");
    const snapshotId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    const [existing] = await tx.query<{ SnapshotId: string; ComputedAt: Date }>("SELECT SnapshotId,ComputedAt FROM app.PlatformAgentSnapshot WHERE Id=1");
    if (sameId(existing?.SnapshotId, snapshotId)) return { snapshotId, computedAt: new Date(existing!.ComputedAt).toISOString(),
      from, through, tenantRows: tenants.length, dailyRows: daily.length };
    const computedAt = new Date();
    await tx.query(`DELETE app.PlatformAgentDailyUsage; DELETE app.PlatformAgentTenants; DELETE app.PlatformAgentSnapshot;
      INSERT app.PlatformAgentTenants(TenantId,TenantName,Status,HasWorkspace,LastCheckedAt,Users,Reports,SnapshotId)
      SELECT tenantId,tenantName,status,hasWorkspace,lastCheckedAt,users,reports,@snapshotId FROM OPENJSON(@tenants)
      WITH(tenantId uniqueidentifier,tenantName nvarchar(200),status nvarchar(40),hasWorkspace bit,lastCheckedAt datetime2,users int,reports int);
      INSERT app.PlatformAgentDailyUsage(TenantId,DayUtc,Requests,FailedRequests,UnconfirmedRequests,CompletedRenders,TotalDurationMs,SnapshotId)
      SELECT tenantId,dayUtc,requests,failedRequests,unconfirmedRequests,completedRenders,totalDurationMs,@snapshotId FROM OPENJSON(@daily)
      WITH(tenantId uniqueidentifier,dayUtc date,requests int,failedRequests int,unconfirmedRequests int,completedRenders int,totalDurationMs bigint);
      INSERT app.PlatformAgentSnapshot(Id,SnapshotId,ComputedAt,FromDate,ThroughDate,TenantRows,DailyRows)
      VALUES(1,@snapshotId,@computedAt,@from,@through,@tenantRows,@dailyRows)`,
    { tenants: JSON.stringify(tenants), daily: JSON.stringify(daily), snapshotId, computedAt, from, through,
      tenantRows: tenants.length, dailyRows: daily.length });
    return { snapshotId, computedAt: computedAt.toISOString(), from, through, tenantRows: tenants.length, dailyRows: daily.length };
  });
}

async function connection(c: AppConfig, credential: TokenCredential) {
  requireCondition(/^[a-z0-9.-]+\.datawarehouse\.fabric\.microsoft\.com$/i.test(c.AnalyticsSqlServer) &&
    c.AnalyticsSqlServer !== c.SqlServer && c.AnalyticsSqlDatabase, 409, "AnalyticsEndpointInvalid", "Use the pinned SQL analytics endpoint.");
  const token = await credential.getToken("https://database.windows.net/.default");
  requireCondition(token, 503, "PlatformAgentIdentityUnavailable", "The platform analytics identity could not authenticate.");
  const pool = new sql.ConnectionPool({ server: c.AnalyticsSqlServer, database: c.AnalyticsSqlDatabase,
    authentication: { type: "azure-active-directory-access-token", options: { token: token.token } },
    options: { encrypt: true, trustServerCertificate: false }, requestTimeout: 45000 });
  try {
    await pool.connect();
    const result = await pool.request().query("SELECT DB_NAME() AS name");
    requireCondition(result.recordset[0]?.name === c.AnalyticsSqlDatabase, 409, "AnalyticsEndpointInvalid", "Unexpected analytics database.");
    return pool;
  } catch (error) { await pool.close(); throw error; }
}

export async function setupPlatformAnalyticsSecurity(c: AppConfig, credential: TokenCredential) {
  requireCondition(platformAnalyticsConfigured(c), 409, "PlatformAnalyticsNotConfigured", "Configure platform analytics first.");
  const pool = await connection(c, credential), group = `[${c.PlatformAnalyticsReaderGroupName.replaceAll("]", "]]")}]`;
  try {
    for (const table of platformTables) {
      const result = await pool.request().input("name", `app.${table}`).query("SELECT OBJECT_ID(@name,'U') AS id");
      requireCondition(result.recordset[0]?.id, 409, "AnalyticsReplicationPending", "Wait for migration 8 tables to replicate before platform analytics setup.");
    }
    await pool.request().query("IF SCHEMA_ID('platform_analytics') IS NULL EXEC('CREATE SCHEMA platform_analytics AUTHORIZATION dbo')");
    const ownership = await pool.request().query(`SELECT CASE WHEN a.principal_id=p.principal_id THEN 1 ELSE 0 END AS matched
      FROM sys.schemas a CROSS JOIN sys.schemas p WHERE a.name='app' AND p.name='platform_analytics'`);
    requireCondition(ownership.recordset[0]?.matched === 1, 409, "PlatformAnalyticsBoundaryInvalid",
      "Aggregate views and application tables must share an owner for restricted view access. Review schema ownership explicitly.");
    await pool.request().query(`DENY SELECT ON SCHEMA::app TO ${group}`);
    await pool.request().query(`DENY SELECT ON SCHEMA::analytics TO ${group}`);
    for (const schema of ["app", "analytics", "platform_analytics"]) {
      await pool.request().query(`DENY INSERT,UPDATE,DELETE,EXECUTE,ALTER ON SCHEMA::${schema} TO ${group}`);
    }
    const tenantGroup = c.AnalyticsReaderGroupName ? `[${c.AnalyticsReaderGroupName.replaceAll("]", "]]")}]` : null;
    if (tenantGroup) {
      await pool.request().query(`DENY SELECT ON SCHEMA::platform_analytics TO ${tenantGroup}`);
      for (const table of platformTables) await pool.request().query(`DENY SELECT ON OBJECT::app.${table} TO ${tenantGroup}`);
    }
    for (const [view, query] of Object.entries(platformViews)) {
      await pool.request().query(`CREATE OR ALTER VIEW platform_analytics.${view} AS ${query}`);
      await pool.request().query(`GRANT SELECT ON OBJECT::platform_analytics.${view} TO ${group}`);
    }
  } finally { await pool.close(); }
}

export class PlatformAnalytics {
  constructor(private repo: Repository, private azure: AzureServices) {}
  async verify(snapshot: PlatformSnapshot) {
    const c = this.azure.config;
    await platformIdentity(this.repo, c);
    const pool = await connection(c, new ClientSecretCredential(c.DirectoryTenantId, c.PlatformAgentClientId,
      await this.azure.secret(c.PlatformAgentSecretName)));
    try {
      const identity = await pool.request().input("clientId", sql.UniqueIdentifier, c.PlatformAgentClientId)
        .input("objectId", sql.UniqueIdentifier, c.PlatformAgentObjectId).query(`SELECT CASE WHEN
          SUSER_SID()=CONVERT(binary(16),@clientId) OR SUSER_SID()=CONVERT(binary(16),@objectId) THEN 1 ELSE 0 END AS matched,
          HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','CONTROL') AS databaseControl,
          HAS_PERMS_BY_NAME('platform_analytics','SCHEMA','ALTER') AS schemaAlter`);
      requireCondition(identity.recordset[0]?.matched === 1 && identity.recordset[0]?.databaseControl === 0 &&
        identity.recordset[0]?.schemaAlter === 0, 409, "PlatformAnalyticsBoundaryInvalid", "Platform analytics identity/privileges are not restricted.");
      const permissions = await pool.request().query(`SELECT HAS_PERMS_BY_NAME(v.name,'OBJECT',p.permission) AS allowed
        FROM (VALUES('platform_analytics.Snapshot'),('platform_analytics.Tenants'),('platform_analytics.DailyUsage')) v(name)
        CROSS JOIN (VALUES('INSERT'),('UPDATE'),('DELETE'),('ALTER'),('CONTROL')) p(permission)`);
      requireCondition(permissions.recordset.length === 15 && permissions.recordset.every(row => row.allowed === 0),
        409, "PlatformAnalyticsBoundaryInvalid", "Platform aggregate views must be read-only.");
      for (const table of deniedTables) {
        let denied = false;
        try { await pool.request().query(`SELECT TOP(1) * FROM app.${table}`); }
        catch (error) { denied = isAnalyticsSelectDenied(error); }
        requireCondition(denied, 409, "PlatformAnalyticsBoundaryInvalid", "Platform agent can read an application table directly, or explicit denial was not verified.");
      }
      for (const view of ["Tenants", "Users", "Reports", "Requests", "Renders", "EffectiveReportAccess"]) {
        let denied = false;
        try { await pool.request().query(`SELECT TOP(1) * FROM analytics.${view}`); }
        catch (error) { denied = isAnalyticsSelectDenied(error); }
        requireCondition(denied, 409, "PlatformAnalyticsBoundaryInvalid", "Platform agent must not read tenant-detail analytics views.");
      }
      const actual = await pool.request().query(`SELECT CONVERT(varchar(36),SnapshotId) AS snapshotId,ComputedAt,
        CONVERT(char(10),FromDate,23) AS fromDate,CONVERT(char(10),ThroughDate,23) AS throughDate FROM platform_analytics.Snapshot`);
      requireCondition(actual.recordset.length === 1 && sameId(actual.recordset[0]?.snapshotId, snapshot.snapshotId) &&
        new Date(actual.recordset[0]!.ComputedAt).toISOString() === snapshot.computedAt &&
        actual.recordset[0]?.fromDate === snapshot.from && actual.recordset[0]?.throughDate === snapshot.through,
      503, "PlatformSnapshotPending", "The aggregate snapshot is still replicating. Retry after replication catches up; the question was not submitted.");
      for (const [view, count] of [["Tenants", snapshot.tenantRows], ["DailyUsage", snapshot.dailyRows]] as const) {
        const result = await pool.request().input("snapshotId", sql.UniqueIdentifier, snapshot.snapshotId).query(`SELECT COUNT(*) AS rows,
          COALESCE(SUM(CASE WHEN SnapshotId=@snapshotId THEN 1 ELSE 0 END),0) AS matched FROM platform_analytics.${view}`);
        requireCondition(result.recordset[0]?.rows === count && result.recordset[0]?.matched === count, 503, "PlatformSnapshotPending",
          "The aggregate snapshot is still replicating. Retry later; the question was not submitted.");
      }
      const [stored] = await this.repo.db.read<{ SnapshotId: string }>("SELECT SnapshotId FROM app.PlatformAgentSnapshot WHERE Id=1");
      requireCondition(sameId(stored?.SnapshotId, snapshot.snapshotId), 503, "PlatformSnapshotPending", "The snapshot changed during verification. Retry later.");
    } finally { await pool.close(); }
  }
}
