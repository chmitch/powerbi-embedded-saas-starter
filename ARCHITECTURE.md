# Power BI Embedded SaaS Starter: Architecture

This document describes what the tenant portal does, how its components and
security boundaries work, and the reasons for the selected design. The
[README](README.md) provides setup instructions,
[development guide](docs/development.md) maps contributor workflows, and
[operations guide](docs/operations.md) covers existing-environment updates.

## Solution overview

The solution is an npm-workspace application: React/TypeScript frontend and
Express/TypeScript backend, hosted together behind one origin. It uses
App Owns Data embedding, Microsoft Entra sign-in, server-side SQL sessions,
and SQL Database in Fabric as its system of record.

The Fabric SQL database stores **application metadata**: tenants and their
workspace/embedding-identity mappings, registered users and tenant membership,
platform/tenant administrator roles, user permission defaults and item grants,
report/model inventory and publication status, and the shared navigation
hierarchy. It also stores audit records, encrypted sessions, application settings
and tenant-provisioning checkpoints. Roles are administrator flags and permission
bits, not configurable role definitions.

This management database is not the analytical data store for embedded reports:
report definitions, semantic models and their analytical data remain in Fabric/
Power BI and the models' configured data sources. Production client credentials
and the session-encryption key live in Key Vault; SQL holds credential references
and encrypted session/token-cache data rather than plaintext client secrets.

Platform administrators provision tenant workspaces, manage customer capacity,
and appoint tenant administrators. Tenant administrators register users, approve
reports/models, and manage shared navigation and inherited permissions. Authorized
users view, edit, copy, or create reports within their assigned tenant workspace.
Each tenant has a dedicated embedding identity; users belong to one application
tenant and cannot select another tenant's workspace for embedding.

For demos, new-tenant setup offers **Sample data** choices: None (default), a
single Store Sales report/model, or the full six-report package. The single-sample
backend path imports the bundled Store Sales PBIX into that tenant's workspace,
registers its report/model and navigation metadata in SQL, and publishes just
those sample artifacts for users with the required permissions.
Tenant administrators can also choose **Add sample report** later in their
own-tenant console, without changing capacity, workspace, identities or grants.

The optional [sample-data package](docs/development.md#synthetic-demonstration-data)
provides fictional users, permissions and usage history, with conversion to six
real Microsoft sample reports/models bundled under `samples\demo`. It is an
explicit new-tenant setup choice or a confirmed **Install full demo package**
action in existing Tenant Details, with an operator CLI also available.
Deployment packages the files but does not seed data; neither startup
nor the tenant-admin sample action installs the full package. Sample business data and synthetic usage
must not be treated as real customer activity.

## Logical topology

![Conceptual solution overview](docs/architecture.svg)

The conceptual view places the signed-in user above the highlighted application,
tenant analytics to the right, and supporting identities/data below. It groups
services by responsibility, not by Azure resource-group membership. Double
arrows show requests/responses; the content arrow shows the reports/models used
for embedding, not a second deployed data pipeline.
SQL and Key Vault are backend dependencies, never browser services.
One shared application process remains a trust boundary across tenants, despite
separate tenant embedding identities.

The optional chat paths are separate from report embedding. The backend invokes
one shared tenant agent as the requesting tenant's principal, or a separate
platform agent as its dedicated principal. Their workspaces are isolated. Both
query mirrored management SQL: tenant views enforce principal-bound RLS, while
platform views expose only materialized fleet aggregates. Humans need application
authorization, not direct agent access; the browser never calls either agent.

### Deployment layout

![Azure resource placement and Fabric capacity assignment](docs/architecture-deployment.svg)

The first diagram explains **how the solution fits together**; this one explains **what is
deployed and where compute is assigned**. Dashed arrows mean capacity assignment,
not requests, network access, or authorization. Both optional agent workspaces
reuse management capacity, not customer-report capacity; agent credentials and
reader groups remain separate.

Both views are pages in the [editable draw.io file](docs/architecture.drawio).
They and the SVG previews are generated from
`scripts\Export-Architecture.mjs` using
`node .\scripts\Export-Architecture.mjs`. Icons are embedded for offline use;
[attribution](docs/icons/NOTICE.md) accompanies the unmodified artwork.

### Resource boundaries

| Boundary | Contents and responsibility |
| --- | --- |
| Azure resource group | One Linux B1 plan/web app, two user-assigned managed identities, Key Vault/NSP, dedicated management F2, and any separately purchased customer Fabric capacities |
| Management Fabric workspace | Transactional SQL Database holding application state; never a customer tenant |
| Optional agent Fabric workspace | Data agent only, on management capacity; tenant principals may be Contributors here, never in the management workspace |
| Optional platform-agent Fabric workspace | Separate aggregate-only agent, on management capacity; dedicated platform principal and explicit human operators only, never tenant principals |
| Tenant Fabric workspace | One exclusive workspace per application tenant; reports/models and a dedicated embedding principal |
| Microsoft Entra directory | Sign-in application, tenant applications/service principals, optional embedding security group, and directory users |
| Power BI service | Issues backend-requested embed tokens and renders analytics in the browser iframe |

Fabric capacities are ARM resources. Fabric workspaces, SQL items, reports and
models are service objects, not ARM resource-group children; Entra objects are
also outside that group. Multiple tenant workspaces may share a customer capacity.
Compute placement is not a tenant authorization boundary.

The new-environment default is **West US 3 (`westus3`)**. Existing external configurations
remain pinned to their own region/subscription/IDs; changing defaults never moves
resources. No queue, separate worker host, distributed cache, VNet, private
endpoint, VPN, gateway, or central telemetry service is deployed.

## Assumptions and dependencies

### Design assumptions

| Assumption | Architectural consequence |
| --- | --- |
| Customer workspaces live in the operator's Fabric environment | An application tenant is a logical customer boundary, not a separate Entra/Fabric directory; cross-directory customer hosting is not implemented. |
| Users already exist in the configured Entra workforce directory | Registration links directory identities to application records; it does not create accounts, send invitations or enable consumer/federated sign-in. |
| Ordinary users belong to one application tenant | The backend derives the workspace from SQL membership; there is no user-selectable tenant switching. Platform-only administrators may have no tenant. |
| Each tenant has one exclusive workspace and embedding principal | Customer capacity may be shared, but workspace membership, application metadata and token scope remain isolated. |
| Models have working data connections and supported security/dependencies | Data-source credentials, refresh setup, gateways and model networking are managed outside the portal. Required effective-identity RLS and unsupported model dependencies block embedding. |
| Customer content is deployed through external Power BI/Fabric tools | The portal discovers, reviews and authorizes content. Setup and tenant administration can add a fixed bundled demo PBIX; general-purpose uploads and model deployment are not implemented. |
| Hosting is a single App Service instance | Background work and startup coordination run in-process; interrupted tenant provisioning requires operator retry, and scale-out requires additional coordination. |

### External and runtime dependencies

| Dependency | Required capability or operational effect |
| --- | --- |
| Azure subscription, regional availability and organizational policy | Permit B1 App Service, management F2, Key Vault/NSP, managed identities, resource providers and required role assignments. Customer report capacity is provisioned separately. |
| Microsoft Entra ID and Microsoft Graph | Provide workforce sign-in, application/service-principal creation, exact user lookup and optional security-group membership. Deployment requires appropriate directory consent and operator privileges. |
| Fabric and Power BI tenant settings and APIs | Permit the intended service principals to use APIs and embed content; an authorized Fabric administrator manages global settings and any allowed security group. |
| Fabric capacities and transactional SQL Database | Management capacity supports metadata reads/writes, SQL-backed sessions and sign-in; tenant capacity supports report use. Pausing management compute interrupts application access unless explicitly enabled recovery resumes it. |
| Azure Key Vault, managed identity and NSP | Supply production credentials and the session key. Both identity/RBAC and allowed application egress are required; network access alone does not grant secret access. |
| Service connectivity | The backend must reach Entra/Graph, ARM, Fabric/Power BI APIs, the Fabric SQL TDS endpoint and Key Vault; the browser must reach the portal, Entra sign-in and Power BI embedding services. |
| Power BI/Fabric licensing and publishing rights | Capacity must support the intended embedding workload. People publishing directly to Fabric need separately assigned service permissions and applicable licenses; application roles do not supply them. |
| Application toolchain | Node.js 22 LTS/npm run and build the React/Express application; PowerShell 7 and an authenticated Azure CLI drive setup/deployment. The browser uses the Power BI JavaScript SDK for embedded interaction. |

Detailed identity grants, network controls, capacity recovery and deployment
procedures are described in the corresponding sections below.

## Accepted decisions

| Decision | Rationale and invariant |
| --- | --- |
| React + Express/TypeScript | Separate frontend/backend responsibilities, with one same-origin deployment; no ASP.NET dependency |
| App Owns Data only | Generate all view/edit/create/copy tokens on the backend; user management tokens never become embedding credentials |
| SQL Database in Fabric | Relational constraints, transactions, hierarchical ACLs, encrypted sessions and operation state; not Cosmos, SQLite, Azure SQL hosting, Warehouse or a SQL analytics endpoint |
| One tenant per ordinary user | Resolve membership from trusted SQL records, not client-selected tenant/workspace IDs |
| Separate administration scopes | Platform administration manages infrastructure and appointments, not customer content access |
| Dedicated management compute | Keep application persistence/sign-in separate from customer report capacity |
| One Linux B1 instance | Lightweight initial target; in-process work, in-place updates, no slots or HA guarantee |
| Key Vault + enforced NSP | Production secrets stay in Azure, with managed identity/RBAC and explicit app egress rules; no unprotected-public fallback |
| Dedicated tenant principals | Each embeds only its assigned tenant workspace; optional analytics reuses it for isolated agent-workspace and restricted endpoint access; profiles/federated credentials are not implemented |
| Shared navigation with inherited grants | One canonical security parent per item; aliases do not change Power BI artifact names |
| Native administrator insights | Read management SQL without depending on customer compute; platform usage stays aggregate-only, tenant detail stays own-tenant |

## Code and component map

| Component | Canonical implementation |
| --- | --- |
| HTTP routes, sessions, bootstrap and admin boundaries | `src\server\src\app.ts` |
| Entra authorization-code flow and encrypted session store | `src\server\src\auth.ts` |
| Configuration, Azure identities, credential access, Graph and ARM calls | `src\server\src\config.ts`, `azure.ts`, `local-secrets.ts`, `deployment-secrets.ts` |
| Tenant/item authorization and token shape | `src\server\src\domain.ts`, `fabric.ts` |
| Versioned SQL and repository operations | `src\server\src\db.ts`, `migrations.ts`, `repository.ts` |
| Guided setup with SQL checkpoints/leases | `src\server\src\provisioning.ts` |
| Fixed demo PBIX asset and tenant-scoped import | `src\server\src\sample.ts`, `fabric.ts`, `samples\Store Sales.pbix` |
| Optional synthetic history and six-report sample package | `src\server\src\demo-data.ts`, `demo-samples.ts`, `samples\demo` |
| Platform-confirmed extension of synthetic usage through today | `src\server\src\demo-usage.ts`; `src\web\src\demo-usage.tsx` |
| In-process reconciliation and failure-driven recovery | `src\server\src\background.ts`, `capacity-recovery.ts` |
| Scoped ARM inventory, capacity changes and billing opt-in | `src\server\src\capacity-management.ts`, `capacity-policy.ts` |
| Initial request/render tracking and SQL insight queries | `src\server\src\report-requests.ts`, `report-renders.ts`, `insights.ts` |
| Optional analytics endpoint RLS, identity mapping and verification | `src\server\src\analytics-security.ts`, `scripts\Initialize-Analytics.ps1` |
| Tenant-admin metadata chat, snapshots, MCP and right-side drawer | `src\server\src\agent-access.ts`, `tenant-agent.ts`, `fabric-agent.ts`; `src\web\src\tenant-agent.tsx` |
| Explicit shared-agent staging/publication and read-only verification | `scripts\Initialize-TenantAgent.ps1`, `TenantAgent.ps1`, `samples\tenant-metadata-agent` |
| Platform-admin aggregate-only chat and dedicated source/identity | `src\server\src\platform-agent.ts`, `platform-analytics.ts`, `platform-agent-credential.ts`; `scripts\Initialize-PlatformAgent.ps1`, `samples\platform-metadata-agent` |
| Phased new-environment setup, durable recovery and Azure-side verification | `scripts\Setup.ps1`, `ChatSetup.ps1`, `Invoke-ChatSetupJob.py` |
| Report viewer/authoring, token-free SDK warmup and lifecycle guards | `src\web\src\reports.tsx`, `embedding.ts`, `powerbi-runtime.ts` |
| Platform routing, fleet/details and capacity controls | `src\web\src\platform.tsx`, `platform-route.ts`, `tenant-details.tsx`, `capacity-manager.tsx` |
| Own-tenant administration and application shell | `src\web\src\main.tsx` |
| Native insight pages, DTOs and dependency-free charts | `src\web\src\insights.tsx`, `insight-types.ts`, `insight-charts.tsx`, `insight-chart-data.ts` |

Within a row, abbreviated filenames share the first module's directory unless
an explicit path is shown. See the [development guide](docs/development.md)
for test selection and local workflows.

## Authentication and service identities

### User sign-in and sessions

The confidential Entra application uses MSAL Node authorization-code redemption,
PKCE, state and nonce checks against the configured workforce directory.
The stable membership key is `(DirectoryId, ObjectId)`, not email.
Successful sign-in alone never creates application membership.

The browser holds an HttpOnly application-session cookie and sends a CSRF header
for mutations. Production cookies require HTTPS. The delegated Power BI
management token cache stays in an AES-GCM-encrypted SQL session; the session
key comes from the configured credential store. Session regeneration occurs at
sign-in. No access tokens or client credentials are persisted in browser storage.

Delegated tokens are used only for authorized workspace administration, discovery,
capacity assignment and similar management calls. Future consumer/federated
identity must preserve the same internal authorization model and deliberate
account linking; matching email addresses must not merge identities.

### Service identity responsibilities

| Identity | Current access |
| --- | --- |
| Deployment operator | Signed-in workforce user provisioning ARM/Entra/Fabric and applying SQL migrations/grants |
| Runtime managed identity | Key Vault Secrets User, management workspace Viewer plus SQL DML on the `app` schema |
| Provisioning managed identity | Key Vault Secrets Officer, Graph app ownership/creation and user lookup, optional embedding-group membership, RG-scoped Fabric capacity operator |
| Tenant embedding principal | Credential in the selected store; Admin on its tenant workspace and Power BI token generation; optional Contributor in the agent workspace and database item Read with restricted analytics SQL grants |

Graph application grants are `Application.ReadWrite.OwnedBy`, `User.Read.All`,
and optionally `GroupMember.ReadWrite.All`. The provisioner owns the sign-in app
for Azure-side credential initialization. The custom ARM role currently permits
`Microsoft.Fabric/capacities/*` only in the configured resource group.
Management-workspace Viewer is necessary for Fabric item connection permission
and also includes workspace data/OneLake read access; keep that workspace
management-only. SQL user SIDs use managed-identity **client IDs**, while Fabric
role assignments use principal **object IDs**.

Distinct managed identities share the same App Service process: they separate
grants, not process isolation. A compromised shared backend could access multiple
tenant credentials. No tenant principal receives management-workspace access.

## Optional data-agent analytics security

The opt-in topology has three workspace boundaries: management SQL, an
agent-only workspace on the same management capacity, and customer tenant
workspaces on customer compute. The diagrams show the baseline layout; this
optional agent workspace is an additional service object, not another SQL
database or newly purchased capacity.

Reuse of each tenant's embedding principal is an accepted initial tradeoff:
credentials remain backend-only, but credential compromise now includes
that tenant's analytics access. Embed tokens themselves cannot authenticate to
SQL or the agent. Contributor in the isolated agent workspace follows Microsoft's
[service-principal preview setup](https://learn.microsoft.com/en-us/fabric/data-science/data-agent-service-principal);
it is not query-only permission and allows agent content changes. Never place
management SQL in that workspace or grant these principals management-workspace
membership, including through groups.

For SQL Database sources the agent queries the **SQL analytics endpoint**,
not the transactional TDS endpoint. Attach the logical **SQL Database item**
through Fabric's source-management API so Fabric resolves the correct type
and endpoint; do not register its SQL analytics endpoint as a Warehouse.
Automatic mirroring copies application
tables, not transactional permissions/views. Configure endpoint security
independently. A dedicated security group receives database **item Read only**
through the Fabric portal, then SQL SELECT on named `analytics` views only;
no ReadData, ReadAll, Write, broad schema grant, or endpoint CREATE USER.
Sensitive operational tables and the principal mapping are SELECT-denied.

Migration 6 stores unique trusted tenant/client/object-ID bindings.
One schema-bound `analytics.TenantIsolation` policy protects tenant, user,
content, navigation, grant, request, render and effective-access snapshot rows. Its predicate compares
`SUSER_SID()` with the persisted principal IDs and otherwise returns no rows:
there is no administrator bypass or client-controlled session context.
Mirroring exposes GUID columns as text; explicitly convert principal IDs back
to `uniqueidentifier` before comparing their binary SIDs.
SQL sees the **calling service principal**, not the interactive human's ID.
The backend must separately require current own-tenant administrator membership
before using that tenant's credential for any agent request.
Human administrator promotions/replacement/revocation therefore require no
additional Fabric grants or per-user RLS policies.

Curated views cover tenant/user/report inventory, request attempts, initial
renders and backend-computed effective-access snapshots. Opt-in tenant-admin
chat calls a published Fabric Data Agent through MCP using the tenant principal.
Conversation history is user/tenant/identity-bound; the browser supplies no
identity, endpoint or arbitrary history. Migration 7 and endpoint-security setup
are required. Agent authoring/publication and source selection remain explicit
operator steps through `Initialize-TenantAgent.ps1` or the Fabric portal; full
deployment verifies an existing published pin but never implicitly publishes it.
The accepted shared-agent runtime is **Preview**, selected for the observed
query-quality/performance improvements. Agent setup requires Preview in staging
and rechecks it before publication; read-only deployment verification requires
Preview in the published settings. Runtime selection is explicit in Fabric,
is captured at publication, and never changes tenant authentication or RLS.
No automatic Standard fallback or undocumented REST runtime setter is used.
The reviewed package selects six views and 43 columns. Ambiguous writes are
journaled externally and block later authoring/full deployment until reconciled.
Platform aggregate agent chat is implemented separately and remains opt-in.
See [tenant metadata chat](docs/tenant-data-agent.md) for setup and limits.
Direct grants must never be described as effective access.
Native Tenant Insights uses the tenant's principal and these RLS-protected views,
without tenant query predicates or shared-identity fallback. Backend own-tenant
administrator authorization remains mandatory. Native Platform Insights
aggregates still query transactional SQL using the runtime identity.
Platform users never reuse a tenant-detail source for cross-tenant questions.
Migration 8 materializes current tenant fleet metadata and up to 366 inclusive UTC
dates of daily request/failure/render/duration aggregates, bounded to 1,000 tenants.
A separate protected platform workspace hosts its own published Preview agent,
called through backend MCP with a dedicated service principal/Key Vault credential.
Only three `platform_analytics` views (22 columns) are granted. Raw application/
tenant-detail reads and modifications are denied to that identity; tenant readers
are denied platform tables/views. Tenant RLS is not weakened or bypassed.
The backend verifies real principal permissions and mirrored version/time/row
counts before submission and withholds answers after role/configuration/snapshot
changes. Platform conversation tables/history are separate and user/configuration
bound. There are no user/report details, administrative actions or live capacity/
billing data in this source. Dates are daily UTC buckets, not exact rolling
timestamp windows; zero days and weighted duration matter. See the
[platform agent rollout](docs/platform-data-agent.md) for identity provisioning,
Azure-side credentials, security, explicit publication and failure handling.

Guided provisioning conditionally adds group membership and agent-workspace
Contributor for the existing principal. Existing/manual identity configuration
requires the explicit analytics repair endpoint or incremental script.
Replication/item/group grants may lag. Verification must run as each actual
tenant principal, confirm its SID and one visible own-tenant row, reject all
foreign/null-tenant rows, reject sensitive-table reads and deny security-altering
privileges. Resource creation or an empty query alone is not verification.
See the [incremental runbook](docs/operations.md#incremental-tenant-analytics-setup).

## Administrator operating model

Platform administration owns the **tenant infrastructure and onboarding control
plane**; tenant administration owns the **application user/content experience
inside one tenant**. These application roles do not confer Entra directory,
Azure RBAC, direct Fabric publishing permissions or report-access bypasses.

| Scope | Platform admin | Tenant admin |
| --- | --- | --- |
| Tenant/capacity lifecycle and embedding identity setup | Owns | Not permitted |
| Primary appointment/replacement and any admin revocation | Owns | Not permitted |
| Additional tenant-admin appointment | Owns | May promote registered own-tenant users; no automatic report grants |
| Ordinary tenant membership and user/item permission grants | No authority from platform status alone | Own tenant only |
| Content synchronization/publication and shared navigation | No authority from platform status alone | Own tenant only |
| Report viewing/authoring | Requires tenant membership and effective item/model grants | Requires effective item/model grants |

See the [administrator guide](docs/administration.md) for the human responsibilities,
actual resource-creation sequence, administrator handoff/changes, and user/content
operating procedures. Guided creation grants Fabric workspace Admin to the
**tenant service principal**, not automatically to the **human tenant admin**.
Content lifecycle has separate external Fabric deployment, portal discovery,
portal approval and user-authorization steps.

## Tenant isolation and authorization

An application tenant is not an Entra directory, workspace, or capacity.
Every tenant has at most one assigned workspace and every registered workspace
maps exclusively to one tenant. Pending tenants may exist without a workspace.

Ordinary users have exactly one tenant. A platform-only admin may have no tenant
only with tenant-admin status and default tenant permissions cleared. A dual-role
admin still has at most one tenant. Membership reassignment is not implemented.
SQL constraints and backend checks reject cross-tenant associations.

Platform admins create/adopt tenants, manage infrastructure/capacities, and appoint
tenant admins. They cannot use platform status to read reports, edit navigation,
manage tenant users, or bypass embedding authorization. Tenant admins manage
only their own tenant. Ordinary user-registration/permission APIs cannot set
administrative flags; a separate appointment endpoint lets tenant admins promote
registered own-tenant users, without primary replacement, revocation or platform promotion.

Platform appointment accepts an exact UPN or manual object-ID/display-name pair.
Tenant-user registration uses the same server-side exact-UPN resolver, after
own-tenant admin authorization. Graph selects only identity fields, escapes
OData keys/guest UPNs, validates the exact returned UPN and GUID, and never resolves
email aliases by taking the first search result. Manual IDs remain available
when lookup is unavailable. Neither path creates a directory account/invitation.

### Current permission model

| Permission | Bit | Meaning |
| --- | --- | --- |
| `ViewReport` | 1 | View an authorized published report |
| `EditReport` | 2 | Edit an authorized report, with model-authoring permission |
| `CreateReport` | 4 | Create reports in the tenant workspace |
| `CopyReport` | 8 | Save As, subject to source/edit/create checks |
| `UseSemanticModelForAuthoring` | 16 | Use a published tenant model for authoring |
| `ManageContent` | 32 | Content-management capability; portal uploads are deferred |
| `ManageNavigation` | 64 | Manage navigation labels/structure where authorized |

These are ACL bits, not configurable role definitions. Tenant-admin membership/
permission management and platform management use separate role flags.
Additional tenant-admin appointments grant no report permissions and preserve
existing defaults/grants. Guided creation explicitly gives a **new tenant's
initial admin** all seven default bits (127), as ordinary inherited grants,
not an ACL bypass. Retries must not overwrite subsequent permission edits.
Primary-admin replacement removes only the former primary's admin flag,
preserving membership, defaults, grants, and additional administrators.

### Navigation and publication

Flat navigation means report nodes directly under a tenant root. Folders, order
and labels form one tenant-wide hierarchy, not personalized layouts. Viewers see
only permitted reports and their nonempty ancestor branches.

Effective grants combine user defaults and canonical ancestor/node grants until
an inheritance break. Default is deny; there is no explicit-deny precedence.
Moves reject cycles and cross-tenant parents. Moving/breaking inheritance may
change access; the current UI warns rather than computing an effective-access diff.
Navigation aliases are independent of Fabric report names.

Newly discovered reports/models remain **unpublished**, even when broad root
grants exist. Tenant admins review publication independently of user permissions.
The opted-in bundled sample is the narrow exception: setup or the tenant-admin
sample action publishes only the report/model IDs returned by its own import,
after checking dependencies/security.
Role flags alone do not authorize report rendering. Direct permissions users
already hold in Fabric are outside the application's ACL enforcement.

## Backend embed-token contract

1. Authenticate the application session and reload the user/sole tenant.
2. Resolve requested item IDs through tenant-owned SQL records and check effective
   report/model permissions and publication state.
3. Read the actual report/model dependency from Power BI using that tenant's
   principal. Reject rebound, cross-workspace, missing, RLS-required, or unsupported
   chained/composite dependencies.
4. Generate the narrow token for only the authorized items/operation and return
   its expiry and embedding configuration to the browser.
5. Reauthorize renewal, saves requiring a new token, and copy/create operations.

View/edit tokens contain no target-workspace entitlement. Copy/create tokens
include only the server-resolved tenant destination; the browser cannot override
workspace or tenant context. Model authoring is checked independently of report
editing. Existing tokens may remain usable until expiry after a permission change;
the acceptable revocation window still needs production definition.

Effective-username RLS is future work. Trusted tenant/model identity and role
mappings must be resolved on the backend when implemented. For now, required
effective identities **fail closed**, never retrying without RLS. RLS would
supplement tenant/item isolation, not replace it.

### Report UX and lifecycle

Reports use standard SDK `embed`, not phased `load`/manual `render`.
Existing reports enable interaction on `rendered`; new reports use `createReport`
and become ready on `loaded`. Named SDK permission enum values are used rather
than treating them like the application ACL bitmask.

One lazy SDK service performs token-free `preload` per authorized tenant-user
session and `bootstrap` on the actual existing-report container while backend
authorization runs. The same container/service then uses standard `embed`;
neither warmup step authorizes content, generates a token or records a render.
Unsupported URLs and new-report creation fall back to ordinary embedding.
Session cleanup removes warmup frames; renewal does not bootstrap again.
`VITE_POWERBI_WARMUP=false` disables both optimizations at frontend build time.
Authorized-browser behavior/performance remains unverified; see
[embedding warmup validation](docs/development.md#power-bi-embedding-warmup).

Compact chrome and an anchored, keyboard-accessible Reports popover leave canvas
space available. Full-screen-style Focus is explicit/default-off and resizes the
same iframe. Focus, Save As and token updates preserve unsaved edits.
Model selection precedes new-report creation; Save As uses the backend destination.
SDK `saved` confirmation triggers inventory reconciliation; new/copy sessions
close so unpublished content is not left open. Confirmation timeouts do not claim
success or blindly retry. Switching reports/views or leaving an editor warns
before discarding work. Cleanup invalidates old callbacks and renewal timers.
Sanitized SDK messages must never dump token-bearing configuration.

## Persistence and reconciliation

The shared transactional Fabric SQL database holds application metadata and
operational state under schema `app`, separate from tenant analytical content.
The tables are:

| Table | Stored state |
| --- | --- |
| `SchemaVersions` | Applied migration versions; `migrations.ts` defines the required schema |
| `Tenants` | Workspace mapping, embedding-identity references, lifecycle/readiness, primary administrator |
| `Users` | Stable directory identity, sole tenant, admin flags, root permission defaults |
| `Content` | Reports/models, external IDs, report-model dependency, publication/deletion/security flags |
| `Nodes` | Canonical navigation/security hierarchy, labels, order and inheritance breaks |
| `Grants` | User/item permission masks scoped to a tenant |
| `Settings` | Bootstrap completion, verified workspace-capacity bindings, and optional demo manifests/import journals/leases |
| `Audit` | Safe actor/action/resource/outcome records |
| `ReportRenders` | Completed initial report renders: authenticated identity and report snapshots, request/receipt/completion times and elapsed milliseconds |
| `ReportRequests` | Authenticated initial known-report request attempts, identity/report snapshots, first client/server timestamps, outcome and stable server-generated render nonce |
| `Sessions` | Encrypted server-side session and token-cache data with expiry |
| `ProvisioningOperations` | Idempotent setup/sample requests, progress, checkpoints, lease and outcome |
| `AnalyticsPrincipalTenants` | Unique tenant/client/object-ID bindings for optional SQL analytics endpoint RLS |
| `AgentReportAccess`, `AgentConversations`, `AgentMessages` | Effective tenant access snapshots and isolated tenant chat state |
| `PlatformAgentSnapshot`, `PlatformAgentTenants`, `PlatformAgentDailyUsage` | Versioned aggregate-only platform source materialization |
| `PlatformAgentConversations`, `PlatformAgentMessages` | Separately persisted user/identity/configuration-bound platform chat state |

Migrations run under a SQL application lock. Version 2 preserves existing users
while allowing platform-only admins; version 3 adds setup operations and primary
admin metadata; version 4 adds report-render history; version 5 adds initial
request attempts for usage history; version 6 adds protected analytics principal bindings.
Version 7 adds tenant metadata chat/effective-access snapshots; version 8 adds
the separate platform aggregate snapshot and conversation tables.
Tenant-aware constraints, exclusive workspace/root/content
indexes, and transactions protect associations. No invitation, external-identity,
custom-role, outbox, or separate dependency-graph tables are implemented.

The in-process five-minute reconciler inventories only registered workspaces
with configured tenant identities; tenant admins can synchronize explicitly.
New items get unpublished content/security nodes. Existing aliases/grants survive
backing-item renames; deletions/dependencies are recorded. Invalid/incomplete
responses do not intentionally become successful empty inventories.
Embed requests independently recheck live dependencies.

### Report render history and administrator insights

Each open/reload of an existing report records at most one initial successful
SDK `rendered` event in `app.ReportRenders`, including view/edit/copy modes.
Browser timing starts immediately before the initial embed request and uses
`performance.now()` through first render completion. It includes authentication,
token generation, loading and any capacity startup/recovery. Recovery retains the
original start and receipt; token renewals, `loaded`, later page/filter renders,
and unsaved new-report editor readiness do not create usage records.
Mode is the initial embed authorization mode; a later Save As/copy authorization
inside an already rendered editing session is not another initial render.

After successful embed authorization, the backend issues a short-lived,
purpose-separated HMAC receipt using the existing persistent session signing
secret. It binds a server-generated render ID to the authenticated user/directory/
object ID, tenant, registered report and workspace IDs, report/user name snapshots,
mode, client request timestamp, and server request-receipt timestamp. The browser
cannot substitute another actor, tenant or report. Completion requires current
sign-in, matching identity/tenant and CSRF; receipts expire after 24 hours.
Recording does not mint tokens or require new Fabric calls.

A serializable transaction and unique render ID prevent replay/concurrent
completion from adding rows or overwriting the first measurement. Identity and
report IDs/names are historical snapshots, without user/content foreign keys
that would prevent later offboarding or artifact removal.
`RequestedAt` is the browser's UTC request timestamp; `ServerReceivedAt` is captured
before session/capacity recovery; `DurationMs` is monotonic client elapsed time;
`RenderedAt` is derived from the client start plus that duration; `RecordedAt`
is the database UTC ingestion timestamp. Clock skew can affect client timestamps.
Durations are client-reported diagnostics, not tamper-proof proof of viewing or
billing-grade measurements. No tokens, filter values, report data or IP addresses
are retained in these records.

Completion is a small same-origin keepalive request. Tracking failures do not
block report interaction and show a warning; abandoned loads, unavailable storage,
expired sessions or failed delivery can leave no record. There is no durable
browser queue, automatic write replay or retention job. Verify the current
schema before publication; code-only ZIP publication does not apply migrations.

Administrator insights are **native app pages**, not embedded Power BI reports.
Platform aggregates read transactional management SQL with the runtime identity;
tenant details read the SQL analytics endpoint using the tenant's embedding
principal. Tenant queries rely on database RLS, not tenant-ID predicates. The
backend checks the SQL identity and requires exactly one visible own-tenant row
before reading details; missing configuration/mappings, unavailable analytics or
unexpected tenant visibility fail closed without a shared-identity fallback.
Mirrored tenant inventory and telemetry are eventually consistent and can lag
recent changes. Verify the curated view definitions in `analytics-security.ts`
and apply them with `--setup-analytics` before enabling Tenant Insights. The backend makes no
workspace inventory, embed-token, customer-capacity or billing API calls.
Management SQL, application authentication and credential-store availability
remain prerequisites. Paused customer capacity does not block the pages.

Platform admin > Insights calls `GET /api/admin/insights`. It returns total
tenants/users/hosted reports, per-tenant users/hosted reports and completed renders,
and per-tenant daily render counts. Tenant comparisons use bar charts and daily
usage uses line charts. Queries select only aggregate usage data;
user/report detail filters are rejected. Total users includes platform-only
accounts. Tenant counts include all registered users and nondeleted reports,
including unpublished reports; they are current metadata counts, not a historical
as-of inventory.

Tenant admin > Insights calls `GET /api/tenants/:id/insights`. The authenticated
user must have explicit tenant administration and membership in that exact tenant;
platform authority is never a substitute. Summary includes current user/report
counts and daily renders. A `reportId` filter returns that report's daily average
request-to-render duration and renders by UTC day/hour. A `userId` filter returns
a report-frequency bar chart and newest-first request history (50 rows per page).
Daily/hourly report usage and daily average durations use line charts; only the
user request-history view remains a table. Charts have numeric values, UTC axis
labels and pointer/keyboard data inspection, without another charting dependency.
Dual-role users may access only their own tenant's details in Tenant Admin;
Platform Admin stays aggregate-only. Usage visibility grants no content/embed
permissions, and these pages expose neither SQL credentials nor direct SQL access.

Date ranges are inclusive UTC calendar dates and default to the last 7 days.
Rolling presets offer week/month/quarter/year (7/30/90/365 days ending today);
custom ranges support up to 366 days, including leap years. Buckets and history ordering use server request receipt
time, not potentially skewed client time. Missing daily/hourly buckets display
zero. Average duration is only over completed renders; missing completions are
not treated as zero-duration renders, and duration-chart lines break across days
without completions. User/report selectors include historical
snapshots in the selected range, preferring current metadata names when present;
historical names may differ from today's names. Selectors are bounded to 500
entries with an explicit truncation notice, user bar charts to the top 500 reports,
and request history to 1,001 pages per range. There is no CU or billing consumption
measurement in these pages.

New browser sessions send a stable request UUID with initial/recovery embed
requests, but not renewals or Save As authorization. Before Fabric authorization,
the backend attempts to insert `app.ReportRequests` for that authenticated
user's known tenant report, including permission-denied and capacity-failed
requests. A serializable transaction binds the UUID to tenant/user/content/mode/
start; recovery reuses its first server receipt time and server-generated render
nonce. Successful authorization and failures update status; signed render
completion links the attempt and render row atomically. Repeated authorization
after a lost response cannot count that tracked attempt twice.

Requested/Authorized attempts without completion remain **unconfirmed**: they
may be loading, abandoned, client-failed or missing telemetry. Failed means the
backend embed request failed, not necessarily a failure of Power BI rendering.
Unknown/foreign report IDs, invalid/unauthenticated requests and requests never
received by the server are not tracked as report usage. Storage failures remain
nonblocking and can omit rows. The user log merges older completed-render rows
without duplicating linked attempts; earlier failed/abandoned requests cannot be
backfilled. No tenant embedded analytics models or onboarding report packages
are needed for this design.

Power BI report/model discovery must not depend on unsupported Fabric item events.
Distributed reconciliation, transactional outbox dispatch, comprehensive inventory
pagination/throttling hardening and production-scale scheduling remain future work.

## Bootstrap and tenant provisioning

Deployment, initial platform bootstrap and customer onboarding are independent.
Bootstrap checks deployment-controlled directory/object ID and transactionally
creates a platform-only admin plus persisted completion. It does not require
workspace adoption/creation or a successful report token. Restarting or a failed
SQL read never reopens enrollment.

### Guided creation and settings

The platform form collects workspace name, primary-admin exact UPN and either an
active existing capacity or an explicitly approved new SKU. The backend:

1. Checks authorization/membership and creates the pending tenant/root plus
   an idempotent SQL operation.
2. Creates/reuses the tenant Entra application, service principal, credential
   and optional embedding-group membership.
3. Reuses an active customer capacity, or creates one with billing approval and
   waits for both ARM and Fabric visibility.
4. Creates/reuses the workspace and persists its exclusive tenant mapping.
5. Grants the intended tenant service principal workspace Admin, assigns capacity,
   and waits for observed assignment.
6. Appoints the initial/replacement human administrator atomically in application
   SQL; this does not automatically grant them a human Fabric workspace role.
7. Verifies actual tenant-principal workspace access.
8. If samples were selected for a new tenant, imports/publishes the single bundled
   report/model or installs the full demo package, including fictional users,
   hierarchy/grants and synthetic history aligned to its six real reports/models.
9. If analytics is configured, maps the tenant principal and reconciles its
   analytics-reader group and isolated agent-workspace access.

Readiness establishes infrastructure/runtime access, not arbitrary content
deployment, publication or end-user report grants. Without sample seeding, a
ready empty tenant is valid.
The platform admin hands off content/user operations to the appointed tenant
admin, who uses the workflow in [the administrator guide](docs/administration.md#tenant-admin-run-the-tenant-experience).

Settings edits reuse tenant/workspace/identity IDs; rename/capacity changes do
not recreate the workspace or discard content/ACLs. Additional administrator
appointments remain independent. Data-source/gateway settings are excluded.
Creation and assignment use the checkpointed setup endpoints; separate one-off
workspace/identity/access/assignment and standalone capacity-creation routes are
not supported. Targeted capacity resume and workspace-access repair remain
separate confirmed operations.

Setup workers run in-process with 90-second SQL leases, 20-second lease-only
heartbeats, and a unique running-operation-per-tenant index. Completed steps pin
external IDs. Tokens remain in worker memory, not persisted operation state.
After interruption, the original operator must explicitly retry with a fresh
delegated token after lease expiry; this is **not** an unattended durable queue.
Heartbeats cannot revert completed state. Ambiguous app/workspace creation
without a pinned ID requires manual reconciliation; neither retry nor a new
request may blindly recreate it. Failed resources are not automatically deleted.

### Optional demo sample seeding

`samples\Store Sales.pbix` is a backend asset included in source control and the
Azure deployment ZIP, not the public frontend directory. The setup request
accepts optional `includeSample` and `includeDemoPackage` booleans, both defaulting
to off and mutually exclusive; it accepts
no client file path, upload URL or destination workspace. Existing-tenant settings
and workspace adoption do not seed implicitly; a tenant admin can request the
sample separately once their tenant is ready.

The full package loads six checksum-pinned local PBIXs and their license from
`samples\demo`, also private backend ZIP assets. Before creating resources, setup
rejects missing/changed assets. After runtime verification it pins the workspace,
verifies the customer ARM capacity binding regardless of auto-resume policy,
seeds the deterministic synthetic history and runs the existing journaled
import/conversion service. No import-stage capacity resume is authorized.
The package's renewable lease and per-file import IDs complement the setup lease;
progress callbacks also checkpoint under the live setup lease. Conversion,
publication and its committed marker are transactional. A retry after that commit
does not reseed or republish subsequent administrator edits. The full package's
demo folder breaks inheritance and explicitly grants the initial admin View.
Fictional users are not directory accounts or admins; history is synthetic app
usage, not CU consumption/billing. Unknown uploads require manual reconciliation.
The tenant-admin single-sample action recognizes a full-package setup and does
not add a second Store Sales report. Existing-tenant setup cannot opt into either
package; it uses a separate confirmed platform-only demo installation endpoint
and `kind: demo` operation instead. This pins the existing workspace/capacity,
rechecks the original operator's platform authority and tenant readiness, and
runs only the demo importer. It never replays setup, grants the platform operator
content access or changes tenant readiness on failure. Installed markers from
CLI conversion are recognized too; repeated requests reopen the existing
operation or report the package already installed.

Separately, a platform administrator can
[extend synthetic usage through today](docs/administration.md#keep-demonstration-usage-current).
The backend derives the starting day only from manifest-owned fictional users'
history, samples prior same-weekday patterns and rechecks current inherited
permissions and sample bindings. A serialized SQL transaction appends linked
requests/renders, an actor-bound audit and a lifecycle marker; it does not
rewrite history or call Fabric. Tenant/date-scoped deterministic IDs and the
last observed synthetic day make repeat runs safe. No startup or background
refresh is installed; the lifecycle marker blocks unsafe reseeding/removal and
sample reconversion.

The tenant-admin **Add sample report** action uses tenant-scoped sample
status/add/retry endpoints under `/api/tenants/:id/sample`. The backend requires
the current own-tenant admin role and derives the destination from membership;
platform status alone is insufficient. Standalone sample operations use the
same SQL operation table/leases, with `kind: sample` and a pinned workspace ID.
They run only the sample step, with the tenant service principal and no delegated
operator token, Graph/ARM provisioning, admin appointments or permission changes.
The worker rechecks the initiating admin's role and workspace before importing
and publishing. The original admin can retry while still authorized.

A per-tenant SQL transaction and the running-operation constraint coordinate
sample requests with setup. Both initial seeding and manual addition are
recognized, so repeated requests reopen the existing operation instead of
importing a second copy or republishing content edited/unpublished afterward.
Standalone sample failures do not change tenant readiness or block other reports.
Tenant sample endpoints cannot retry platform setup operations.
An initial setup failure is not treated as an existing sample when its sample
step never started, no upload/checkpoint or recovery uncertainty exists, and the
latest tenant setup subsequently succeeded. This allows a separate tenant-admin
sample request without changing the historical failure. Attempted, accepted,
completed and ambiguous imports continue to block a second import.
The superseded initial request cannot be retried through the platform endpoint
to bypass this rule or replay old infrastructure settings.

After administrator appointment and runtime verification, the worker uses that
tenant's service principal to submit a multipart Power BI import into its
server-resolved workspace. `nameConflict=Abort` prevents overwriting existing
content. The operation checkpoints the upload intent and returned import ID,
then polls that import to completion. The bundled PBIX is limited to 64 MiB by
the application; this is not a general large-file import facility.

Normal inventory synchronization creates/updates the tenant's `Content` and
`Nodes` records. The worker verifies that the returned report belongs to the
returned model and neither has unsupported dependencies/security, then publishes
only that pair. Publication and its completion checkpoint commit in one SQL
transaction; retries do not republish a sample subsequently unpublished by a
tenant admin. No user grants are changed by seeding. The new tenant's initial
admin can use the sample through their existing full root defaults; other users
still need permission grants.

Pending imports and metadata failures retry using the saved import ID, not a
second upload. An unknown upload outcome without a saved ID, or a terminal
Power BI import failure, requires manual workspace/import-history reconciliation.
The worker never blindly overwrites, deletes or reimports artifacts. Other
discovered content remains unpublished. Data-source/refresh configuration is
still external to the portal.

### Adoption and readiness

Discovery lists workspaces visible to the authorized operator, not necessarily
the whole Fabric tenant. Adoption requires verifiable direct workspace Admin
access; group-derived Admin support is incomplete. It registers an exclusive
mapping without implicitly granting membership, copying artifacts, changing
data sources, assigning capacity, or publishing content.

A tenant can be registered while missing capacity/runtime access. Keep it
administratively manageable but block content use until required checks pass.
Readiness records workspace/capacity visibility, capacity state and actual
tenant-principal workspace access with timestamps and pass/fail/unknown results.
An operator's visibility does not prove runtime access; a generic 403 is not
proof that a workspace role alone is missing. Empty content is not itself a
configuration failure. Repairs are explicit, authorized and rechecked; never
substitute the operator's token for embedding.

## Capacity management

ARM manages capacity create/resize/pause/resume/delete; Fabric/Power BI APIs
assign workspaces. Multiple tenant workspaces can share a capacity without
reserving it or changing other assignments. **Platform admin > Fleet Management**
automatically loads tenant configuration status, ARM state and registered capacity
associations. Its tenant rows offer pause/resume and links to separate
**Tenant Details**; an expandable resource inventory retains resize/delete.
**Add Tenant** is a separate guided provisioning/adoption screen, which hands off
accepted operations to tenant details for durable progress. Details show
configuration/admin controls, identity/workspace facts and explicit saved-state
readiness checks, without fleet-wide capacity controls. Platform navigation uses
hash URLs for browser back/forward and direct tenant links; the same guarded
backend APIs remain authoritative.
Failed tenant findings expose narrow repair APIs: current-assignment-verified
customer capacity resume and confirmed configured-principal workspace access
repair. Both require platform authorization, CSRF and audit, and are blocked
during running setup. Membership is inspected before choosing Add (POST) or
Update (PUT); already-correct Admin membership is skipped. Accepted resumes
are observed before rechecking readiness, without write replay. Replacement
capacity choices use durable guided setup rather than a second creation path.
Unknown credentials/group/tenant-policy failures remain explicit manual findings.
Individual pause/resume/resize controls check
stable resource state and skip already-satisfied requests. Resize preserves
workspace assignments, tenant content and permissions.

`capacity-management.ts` combines scoped, paginated ARM inventory with SQL tenant
mappings and current delegated Power BI workspace/capacity discovery. It requires
a unique Fabric-to-ARM match; persisted auto-resume bindings are not the bulk
selection authority. **Pause all tenant capacities** and **Resume all tenant
capacities** include distinct currently assigned customer resources only, within
the configured subscription/resource group. Management and unassigned resources
are excluded, known out-of-scope tenant capacities are reported, and unverifiable
assignments block bulk submission. The browser confirms the exact resource set;
the backend rejects stale selections and rechecks assignments before each change.

Bulk changes are sequential, audit each result, skip resources already in the
desired state and continue after individual failures. SQL/audit failure stops
further requests. There is no rollback or durable capacity-operation queue;
interrupted backend requests can leave partially submitted work. Azure acceptance
is distinct from completion. The browser polls each accepted resource every five
seconds for up to 15 minutes, reports failures/unconfirmed outcomes, and stops
observation on unmount. Refresh Azure state before a deliberate retry; submitted
capacity writes are never automatically replayed.

Management workspace/capacity IDs are externally pinned. They are excluded from
adoption, tenant assignment, in-app customer capacity mutation and embedding,
even if tenant records are misconfigured. Tenant principals never receive
management-workspace membership; see the restricted database item Read/endpoint
exception under [analytics security](#optional-data-agent-analytics-security).
Capacity deletion blocks known registered-workspace assignments but cannot prove
the absence of unmanaged consumers. Shared-capacity changes affect every assigned
tenant; full impact/decommissioning workflows and load-based sizing remain work.
Resume restarts compute billing. Enabled automatic resume can wake a manually
paused tenant capacity; pausing does not create a persistent no-resume policy.

### Capacity recovery

`AutoResumeCapacities` is the initial billing opt-in, default `false`;
`-EnableCapacityAutoResume` enables the deployment default and reruns preserve it.
Platform admins can inspect, enable or disable the effective policy in
**Fleet Management > Automatic capacity resume**. The disabled state prompts
for an explicit opt-in; enabling requires billing confirmation. This is an
application policy, not a Fabric resource property.

`capacity-policy.ts` persists a versioned boolean/revision record under
`capacity-auto-resume-policy` in the existing Key Vault/development credential
store, not SQL. A saved policy overrides deployment configuration across
restarts. The runtime loads it before database/session access and refreshes it
on foreground demand with a one-minute cache; admin reads force refresh.
Only a genuine missing record falls back to the deployment default. Denied,
invalid, disabled or expired records disable recovery and produce a platform
warning. Existing credential-store reader/writer grants are reused; no broader
App Service ARM write role is needed.

Admin updates require platform authority, CSRF, current revision and billing
confirmation, with global audit intent/completion. In-process serialization
prevents stale reads/writes from restoring an old policy; uncertain writes are
read back without replay. This targets the maintained single-instance deployment,
not a cross-instance compare-and-swap protocol. Turning the policy off does not
pause resources or cancel already submitted Azure work. If SQL is already
unavailable with recovery disabled, an Azure operator must restore compute before
using the console; a saved disabled policy remains authoritative over an env flag.
There is no successful-path capacity preflight or daily schedule.

On a relevant foreground SQL connection/read failure, recovery checks the
external `ManagementCapacityResourceId`, resumes only confirmed paused/suspended
resources and waits for Active/data readiness. Generic SQL authorization errors
or an already-active/disabled/unknown resource are not reasons to blindly restart.
Because SQL-backed sessions cannot authenticate while compute is paused,
**reachable anonymous foreground requests may restart management billing**.
Use external authentication/network restrictions if that policy is inappropriate.
Static files, health probes and background reconciliation never wake capacity.

Tenant recovery requires effective item/model authorization, a persisted
`WorkspaceCapacity:<workspaceId>` binding in `Settings`, and current workspace
assignment revalidation. Admin settings/guided assignment refresh the unique
Fabric-to-ARM mapping in the configured subscription/resource group.
Stale, ambiguous or out-of-scope mappings fail closed; no browser-selected ARM
resource is trusted. Authorization is reloaded after startup.

Resume is single-flight per resource within one process, with bounded polling
and cooldown, not a distributed lock. Retry only safe reads/connections/token
generation or one initial still-inert iframe. Never replay submitted writes,
transactions, provisioning requests, saves or an interactive editor.

## Deployment and secret handling

New environments with both metadata chats use the validated
[`scripts\Setup.ps1` phased coordinator](docs/phased-setup.md).
`scripts\Deploy.ps1` provisions the baseline application or performs explicitly
approved infrastructure updates; it does not commission new agents.
Local development uses
`Initialize-Local.ps1` and `Start-Local.ps1`; direct Fabric setup is in
`Initialize-FabricDatabase.ps1`. Commands and prerequisite grants are in the README.
All use externally stored configuration; `Common.ps1` owns naming and guards.

### Provisioning versus application-only updates

The [README prerequisites](README.md#prerequisites) and
[Azure deployment workflow](README.md#deploy-to-azure) are the canonical commands
for new-environment provisioning or explicitly approved infrastructure changes.
Graph/Power BI grant switches require an already authorized operator; they do
not elevate permissions. Reuse pinned configuration/namespace for reruns.

Routine application updates follow the
[operations runbook](docs/operations.md#application-only-zip-update). Package and
publish compiled code plus locked Linux dependencies without changing resources,
grants, cloud settings, startup, runtime, health configuration or Always On.
Required SQL migrations are an explicit prior step, not part of ZIP publication.
Do not overwrite intentional cloud/local differences such as origin or identity.
After initial deployment, follow
[first sign-in and tenant onboarding](README.md#first-sign-in-and-tenant-onboarding)
to bootstrap platform administration and provision customer tenants.

### Configuration and naming

Names are derived from `<prefix>-<solution>` (solution `pbiembedded`), limited to
21 characters and never silently truncated/randomized. Fabric capacity names
remove hyphens. Naming version 2, provider, resolved names, region, subscription
and management IDs pin reruns; incompatible values require a deliberate
migration/new namespace. Fabric returns the actual SQL TDS endpoint/catalog;
its companion SQL analytics endpoint (reported as `SQLEndpoint` or
`MirroredWarehouse` in item inventory) is not the transactional database or a
Warehouse. Agent source attachment uses `Deployment.ManagementDatabaseId`,
never `App.AnalyticsEndpointId`.

### Deployment sequence

1. Validate tools, locked dependencies, type checks, builds/tests and production
   dependency portability.
2. Check regional/SKU counters, create/reuse the non-billable resource group and
   validate the exact Linux plan with ARM **Provider** validation.
3. Provision/reuse management F2/workspace/SQL, sign-in app, vault/NSP, identities,
   explicit grants/consent, and B1 plan/web app.
4. Apply migrations with the deployer's SQL identity and grant runtime DML;
   configure non-secret settings, actual returned HTTPS hostname/callback and
   startup command.
5. Package only manifests, compiled frontend/backend (including chat), the bundled
   sample PBIX and six-report demo assets/license, and locked Linux/x64 production
   dependencies (including MCP); synchronously ZIP-deploy, then require liveness
   and readiness before reporting success.

Analytics endpoint setup and shared-agent publication are separate optional
phases with item-sharing, replication and real-principal verification gates.
Phased setup coordinates these gates around a durable Read-only-sharing pause,
preserves completed answer proof on resume, and avoids rewriting unchanged app
settings. It saves `Complete` only after verifying both agent pins in the actual
serving process and readiness. A zero-tenant environment cannot claim
tenant-principal execution; browser embedding/chat acceptance remains separate.
Agent instructions/examples/source selection are not deployed by application
ZIP publication. The [component matrix](docs/operations.md#deployment-component-coverage)
and [agent runbook](docs/tenant-data-agent.md#scripted-agent-staging-and-publication)
define the maintained paths and remaining manual steps.

Quota counters/catalog entries do not guarantee provisioning availability;
an omitted SKU row may defer to mandatory Provider validation, but exhausted or
missing/ambiguous total regional counters fail closed. Validation does not reserve
capacity. No fallback SKU/region or automatic management-capacity resume is allowed.
The full current script is workforce-user driven; service-principal/OIDC CI
authentication is not implemented.

Windows `az.cmd` can strip inline JSON quotes, so health-check configuration uses
`healthCheckPath=/health/ready`. ZIP deployment uses
`--async false --track-status false`: wait for artifact deployment, then use
explicit HTTP probes rather than unreliable CLI Linux startup tracking.

### Azure-only credential initialization

Infrastructure setup uses `-DeferSecrets`; the local deployment process neither
generates production secrets nor reads/writes the vault data plane.
Startup runs `--initialize-secrets <sign-in-app-object-id>` using the provisioning
managed identity, verifies app ownership/client identity, and writes a six-month
web credential and random session key directly to Key Vault. No HTTP initializer
endpoint, local secret payload, secret app setting or secret-bearing ZIP exists.

Healthy existing credentials are reused. Expired/disabled/unreadable credentials
fail closed rather than silently rotating. Only safe propagation reads retry;
password generation is not blindly repeated. Failed writes are checked before
revocation so an indeterminate committed write is not invalidated. An ambiguous
outcome can require operator recovery. Serialize deployment/startup on this
single-instance target; distributed initialization locking and explicit Azure-side
rotation remain unimplemented.

### Key Vault networking and access

The vault starts closed, receives an **Enforced** NSP association, then uses
`SecuredByPerimeter`, with settings verified by readback. The app is an external
perimeter client: only its current/possible outbound IPv4 `/32` prefixes are added
to the application rule. Obsolete script-managed deployment-source rules are
removed on rerun. No operator data-plane role or local-IP rule is required.

NSP rules and RBAC are independent; shared App Service egress is not an identity
boundary. The runtime uses the Key Vault SDK as Secrets User, the provisioner as
Secrets Officer. Organizational policy must permit this design. Never weaken
network controls, use exemption tags, bypass retention or claim that RBAC fixes
network denial. Plan/egress changes require deployment to refresh the rule.

### Local credentials and operations

Explicit `-UseLocalSecrets` stores plaintext named credentials under the external
configuration directory, protected by a current-user Windows DACL. Runtime rejects
repository paths, links into the checkout and local credentials in production/
App Service. There is no automatic file/vault fallback. Use one process per local
secret file, outside synced/shared folders. `-RotateWebSecret` is a local-setup
option, not a complete production rotation workflow; session-key rotation also
invalidates encrypted sessions.

Never write real secrets/tokens/private keys into source, ignored files,
configuration examples, frontend bundles, command-line outputs or logs.
Ignored paths are defense in depth, not permission to store secrets in the repo.
Use approved secret/advisory scanning before publishing or production use.

Reruns reuse IDs/healthy credentials; a failed deployment may leave billable
resources, and B1 updates may interrupt service. Code rollback requires a
known-good source/lockfile deployment; SQL rollback/recovery is separate.
Teardown must explicitly remove Fabric/Entra objects as well as ARM resources.
Purge-protected vault names remain retained for seven days.

## Limitations and future work

This is the durable scope record, not an implementation queue or blanket
authorization. Requested future work, possible enhancements and unresolved policy
choices are different; record new accepted decisions here when scope changes.

### Requested but deferred

| Capability | Required boundary when implemented |
| --- | --- |
| General-purpose portal PBIX upload | Authorize effective `ManageContent`, not tenant-admin status solely for upload; backend import into the authenticated tenant workspace with existing registration/publication/security checks. The fixed bundled sample is implemented, not general upload. |
| Effective-username RLS | Resolve trusted user/model identity and roles server-side, including renewals; unsupported required identity currently fails closed. |
| Consumer/third-party federated sign-in | Preserve internal membership/authorization and deliberate account linking; do not merge identities solely by email. Workforce Entra sign-in is the implemented path. |

The earlier idea of packaged embedded administrator reports is superseded by
native metadata-backed insights. It is not outstanding onboarding/report-package
work. Tenant compute independence and aggregate-only platform access remain
accepted requirements.

### Possible extensions and operational gaps

General semantic-model deployment beyond PBIX import, paginated/chained/composite
models, invitations, configurable role bundles, access-diff preview and richer
publication/versioning are not implemented; exact scope requires a new decision.
Service-principal profiles require API-support evaluation rather than assuming
Fabric REST supports them. Managed identity/federation for tenant credentials is
an extension, not the current dedicated-principal secret implementation.

The single-instance design has no HA guarantee, durable job queue, distributed
worker/reconciliation/outbox or scale-out initialization lock. Central telemetry
(Application Insights/Azure Monitor), Fabric capacity metrics, rate limiting,
automated dependency/secret scanning, backup/restore, full offboarding/retention,
production credential rotation and unattended CI/CD remain operational gaps.
The operations runbook does not claim these are implemented.

### Unresolved decisions

Capacity pooling/service levels, export/direct-service access policy, acceptable
revocation latency, bootstrap recovery, group-derived adoption, readiness freshness,
supported upload formats, publication/versioning workflows, and synchronization
scale/throttling strategy require explicit decisions. Recheck licensing/SKU
eligibility: App Owns Data consumers and direct human Fabric publishing have
different licensing requirements.

### Explicitly out of scope

Model data-source connectivity/credentials, gateways, and Fabric/model VNet
design/automation. Assume working semantic-model connections. Do not expand the
initial release into these areas without an explicit request.

## Microsoft references

- [Service-principal multitenancy](https://learn.microsoft.com/en-us/power-bi/developer/embedded/multitenancy-service-principals)
- [Generate embed tokens](https://learn.microsoft.com/en-us/power-bi/developer/embedded/generate-embed-token)
- [Create and edit reports](https://learn.microsoft.com/en-us/javascript/api/overview/powerbi/create-edit-report-embed-view)
- [Import PBIX into a workspace](https://learn.microsoft.com/en-us/rest/api/power-bi/imports/post-import-in-group)
- [Observe an import](https://learn.microsoft.com/en-us/rest/api/power-bi/imports/get-import-in-group)
- [Embedded row-level security](https://learn.microsoft.com/en-us/power-bi/developer/embedded/embedded-row-level-security)
- [Capacity and licensing](https://learn.microsoft.com/en-us/power-bi/developer/embedded/embedded-capacity)
- [Fabric capacity management](https://learn.microsoft.com/en-us/rest/api/microsoftfabric/fabric-capacities?view=rest-microsoftfabric-2023-11-01)
- [Workspace capacity assignment](https://learn.microsoft.com/en-us/rest/api/fabric/core/workspaces/assign-to-capacity)
- [Fabric item-event exclusions](https://learn.microsoft.com/en-us/fabric/real-time-hub/create-streams-fabric-workspace-item-events)
- [Pause and resume capacities](https://learn.microsoft.com/en-us/fabric/enterprise/pause-resume)
- [External ID authentication options](https://learn.microsoft.com/en-us/entra/external-id/customers/concept-authentication-methods-customers)
