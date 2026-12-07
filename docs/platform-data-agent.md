# Platform metadata chat

**Platform admin > Insights > Metadata chat** opens the same right-side drawer
as tenant chat, but uses a **separate Fabric Data Agent, protected workspace,
reader group and service principal**. Human platform-admin login authorizes the
application request; the backend calls Fabric on that administrator's behalf.
The human does not need agent access.

This feature is opt-in. Code installation alone does not provision its identity,
grant access, publish the agent or enable chat. Obtain separate approval for
Azure/Fabric resources, SQL/security writes, credentials, publication and deployment.

## Scope and security

The approved source has three views, with 22 columns total:

| View | Available information |
| --- | --- |
| `platform_analytics.Snapshot` | Version, computed time, inclusive UTC coverage, expected tenant/daily row counts |
| `platform_analytics.Tenants` | Tenant ID/name, stored readiness status, workspace-configured flag, last-check time, current user/report counts |
| `platform_analytics.DailyUsage` | Tenant/date, request attempts, confirmed failures, unconfirmed requests, completed initial renders, total duration |

No user/report identities, memberships, grants, individual histories, raw errors,
credentials or report business data are copied into this source. No administrative
actions, live capacity health, CU or billing data are available. Report counts
include unpublished nondeleted reports. Platform-only users have no tenant
and are not included in tenant user counts.

Migration 8 materializes aggregate-only tables in transactional management SQL.
The trusted backend refreshes them on a new question, under a serializable
transaction/application lock. It preserves the snapshot version/time when data
is unchanged. Mirroring exposes these tables on the existing SQL analytics
endpoint; the dedicated agent principal gets SELECT on the three named views,
not the underlying tables. Tenant RLS has **no platform bypass** and is unchanged.

SQL setup denies the platform reader group direct `app`/tenant `analytics` reads
and schema-level modifications, and denies tenant readers the new platform
tables/views. Before submitting a question, verification authenticates as the
actual platform service principal and checks its SID, restricted privileges,
explicit raw/detail denials, read-only views, and replicated snapshot version,
timestamp and row counts. Missing objects/connectivity failures are not accepted
as proof of denial. The platform principal cannot also be a registered tenant
principal.

The platform workspace must not be the management or tenant-agent workspace.
Tenant principals are Contributors in the tenant-agent workspace and must never
be able to author or invoke the platform agent. The maintained platform script
allows only the dedicated Contributor and explicit human operators in the
platform workspace: no other application or workspace group. Its reader group
must contain exactly that principal, without nested groups.
The verifier uses Graph's documented group-members expansion because the v1.0
`/members` listing can omit service principals; incomplete membership pages fail
closed.

## Date and answer semantics

The initial limit is **1,000 tenants and 366 inclusive UTC dates**, ending today.
Only daily aggregates exist; today can be partial. Explicit question dates take
precedence. Default/last-30-day questions use 30 inclusive UTC dates, and last-week/
7-day questions use seven. These are not exact rolling timestamp windows.
The chart filter does not control chat.

Omitted covered tenant-days mean zero activity. Weekday/daily averages must
include those zero days; inactivity queries start from tenant inventory, not
only usage rows. Average duration is weighted:
`SUM(TotalDurationMs) / NULLIF(SUM(CompletedRenders), 0) / 1000.0`.
It includes token generation/capacity recovery, not pure visual execution time.
Only status `Failed` counts as a confirmed failed request; unconfirmed attempts
are not necessarily failures. Synthetic demo history can be included.

AI answers can be incorrect. Refuse unavailable/out-of-coverage results rather
than fabricate them. Verify important results against approved aggregate SQL.
Published Preview runtime is required, as for
[tenant chat](tenant-data-agent.md#runtime-selection-and-preservation).

Snapshot coverage and the question window are different: a 30-day analysis is
normally a subset of the 366-day snapshot. Check that coverage **contains** the
requested dates, not that `Snapshot.FromDate` equals the requested start.
Validate row counts across the entire snapshot version before filtering usage
dates or tenants. The reviewed highest-average-render-time example preserves
those checks and excludes undefined averages for tenants with no completed
renders. An empty query caused by a failed guard does not establish inactivity.

## First rollout

For a clean environment, [phased setup](phased-setup.md) automates these steps
around a clearly explained, durable Read-only-sharing checkpoint. The explicit
manual runbook remains appropriate for an existing environment.

Keep `PlatformDataAgentId` empty until the checks below pass. First publish the
current backend with chat disabled using the
[application-only runbook](operations.md#application-only-zip-update).
This makes the explicit Azure-side credential/verification commands available;
it does not authorize or perform the remaining steps.

1. With database-change approval, apply maintained migrations through **8**.
   Wait for all five `app.PlatformAgent*` tables to replicate. Rerun tenant
   `--setup-analytics` with approved endpoint-DDL authority to install the new
   tenant-reader denials. Ordinary startup does not migrate or set SQL security.
2. With resource/grant approval, create and pin a dedicated Entra application/
   service principal, security group containing only that principal, and a
   platform-agent-only workspace on the **existing management capacity**.
   Resource creation is an explicit operator step, not an implicit script side
   effect. Assign the principal Contributor in this workspace, never management
   or customer workspace membership. Allow its service-principal Fabric API
   access through the applicable tenant setting. Do not assign broad SQL roles,
   ARM/Graph permissions or tenant-reader-group membership to the new principal.
3. Give the existing provisioning managed identity ownership of this dedicated
   application; its existing Graph `Application.ReadWrite.OwnedBy` permission
   supports Azure-side credential creation. Choose a distinct Key Vault secret
   name. No production secret is generated/exported by the local operator.
4. Maintain these non-secret pins in external `App` configuration and approved
   App Service `App__<name>` settings:

   | Pin | Meaning |
   | --- | --- |
   | `PlatformAgentWorkspaceId` | New protected workspace, distinct from management/tenant agents |
   | `PlatformAgentClientId`, `PlatformAgentObjectId` | Dedicated app client ID and enterprise service-principal object ID |
   | `PlatformAgentSecretName` | Key Vault secret name only |
   | `PlatformAnalyticsReaderGroupId`, `PlatformAnalyticsReaderGroupName` | Dedicated single-member group |
   | `PlatformDataAgentId` | Published platform agent; leave empty during initial setup |

   Reuse the independently verified `AnalyticsEndpointId`, `AnalyticsSqlServer`,
   `AnalyticsSqlDatabase`, management workspace and logical database item pins.
   `Initialize-Local.ps1` preserves the new pins on reruns.
5. In an approved **Azure App Service Linux console**, from the deployed package
   root and using its production configuration/managed identities, run:

   ```sh
   node src/server/dist/index.js --initialize-platform-agent-secret <dedicated-app-registration-object-id>
   ```

   This is the app-registration object ID, not the enterprise principal object
   ID. When creating a credential, the command checks the matching client ID
   and stores a six-month credential directly in Key Vault. Healthy existing
   credentials are reused; the later real-principal verification must still pass.
   It does not rotate unhealthy credentials. An uncertain Graph/vault outcome
   requires inspection before an explicit retry. Do not weaken NSP/RBAC, put
   secret values in settings, or expose a credential-initialization HTTP route.
6. In Fabric, share the **logical management SQL Database item** to the dedicated
   reader group with **Read only**; leave ReadData/ReadAll/Write and other
   additional permission boxes unchecked. No management workspace role is needed.
   Wait for sharing/group propagation.
   If login still fails, an already-authorized Fabric administrator can inspect
   the actual logical-item and analytics-endpoint ACLs with
   [List Item Access Details](https://learn.microsoft.com/en-us/rest/api/fabric/admin/items/list-item-access-details).
   Confirm the pinned group has `Read` and no additional permissions; do not
   assume a SQL grant proves the Fabric item was shared or broaden permissions
   merely to diagnose a missing share.
7. With approved operator SQL authority, run the following from the repository
   root. Use a separate external non-secret operator configuration with the same
   resource pins and blank runtime/provisioner managed-identity client IDs so
   local SQL DDL uses the authorized Azure CLI identity, not an unavailable
   App Service identity. These commands do not read production credentials.

   ```powershell
   $env:PBIEMBEDDED_CONFIG = $operatorConfigurationPath
   $env:NODE_ENV = 'development'
   node .\src\server\dist\index.js --setup-platform-analytics
   node .\src\server\dist\index.js --refresh-platform-analytics
   ```

   Setup requires the existing tenant `analytics` schema and creates/updates only
   the reviewed aggregate views/denials. It does not alter tenant RLS. Refresh
   writes aggregate snapshot tables and prints safe version/coverage/row counts.
8. Back in the approved Azure console with production runtime configuration:

   ```sh
   node src/server/dist/index.js --verify-platform-analytics
   ```

   Verification reads the stored snapshot and uses the dedicated service
   principal, with no identity fallback. It does not refresh or submit a question.
   Wait for replication and rerun verification if necessary. Also rerun each
   tenant's existing analytics verification: it now requires platform-table
   denials and, when the platform workspace is pinned, platform-view denials.
9. With agent-change approval, use the maintained staging/publication workflow:

   ```powershell
   .\scripts\Initialize-PlatformAgent.ps1 -ConfigurationPath $configurationPath -IsolationVerified
   ```

   The attestation means real SQL checks have passed; it is not itself a SQL
   test. New Fabric agents default to Standard. The script immediately pins a
   newly created agent, then stops until an operator selects **Preview** in the
   Fabric authoring portal. If that selection does not persist, use the
   [saved-definition diagnostic/operator workflow](tenant-data-agent.md#runtime-selection-and-preservation);
   do not bypass the runtime gate. Rerun to stage the exact reviewed source/guidance,
   inspect staging, then publish explicitly:

   ```powershell
   .\scripts\Initialize-PlatformAgent.ps1 -ConfigurationPath $configurationPath -IsolationVerified -Publish
   .\scripts\Initialize-PlatformAgent.ps1 -ConfigurationPath $configurationPath -VerifyOnly
   ```

   It binds one logical SQLDatabase source and selects only the three
   `platform_analytics` views/22 columns from `samples\platform-metadata-agent`.
   It never grants access, silently removes unexpected sources/selections,
   changes runtime through undocumented APIs or resumes capacity.
10. Verify real dedicated-principal answers against aggregate SQL, and denied
    tenant-only/ordinary-user access. Only then enable the pinned
    `PlatformDataAgentId` in approved application settings. App publication,
    configuration changes and Fabric publication remain separate approvals.

## Operations and failure handling

Routes are `GET /api/admin/agent`, `POST /api/admin/agent/messages`, and
`DELETE /api/admin/agent/conversations/<uuid>`. Mutations require CSRF.
The backend rechecks the current platform role before and after the provider
call; no tenant role or individual tenant details are implied.

Platform conversations/messages have separate tables from tenant chat. They are
bound to the application user, dedicated identity, secret name, source and agent
configuration; each conversation expires after eight hours. History is limited
to the previous three successful exchanges, answers to 20,000 characters, and
conversations to 20 attempts. Prompts/answers are stored server-side, not in audit
records or browser disk. Subsequent chat activity purges expired conversations.

Close/Escape/backdrop preserves history, draft and in-flight work on the page.
Leaving Insights starts a new chat. Clear deletes only the current owner's
conversation. Failed/pending request IDs are never resubmitted; successful IDs
return the saved answer only after owner/authority/configuration checks.

Snapshot replication failure before acceptance permits a same-ID retry, because
the question was not submitted. Provider uncertainty, role/configuration changes,
cleared/expired conversations or a changed aggregate snapshot after the call
withhold the answer; start a deliberate new submission rather than replay.
High-volume telemetry can frequently change the snapshot; this first version
has no background refresh, stable historical snapshot archive or live-streaming
chat.

`Initialize-PlatformAgent.ps1 -VerifyOnly` checks published Preview/source/scope/
guidance and current workspace/group restrictions without writes, but does not
prove live SQL/MCP execution. Full deployment preserves all pins and verifies
configured tenant **and** platform agents before cloud writes. Neither is
implicitly authored/published.

Uncertain platform agent writes are journaled externally under
`Deployment.PendingPlatformAgentOperation`. Reconcile that exact operation
before authoring/initialization/deployment; do not remove the journal to retry
blindly. The tenant agent has its own independent journal. See
[operations](operations.md) and [tenant agent diagnostics](tenant-data-agent.md).
