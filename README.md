# Power BI Embedded SaaS Starter

A React/TypeScript frontend and Express/TypeScript backend for hosting Power BI
reports from Microsoft Fabric in a multitenant application. The backend owns
authorization, credentials, and embed-token generation; the browser never calls
privileged Fabric APIs directly.

## Capabilities

The application supports:

- Platform administration: create/adopt tenant workspaces, appoint tenant admins,
  optionally seed new tenants with a single sample or the full demo package,
  install the full demo package into existing tenants, and create,
  assign, resize, pause, resume, or delete customer Fabric capacities. Bulk pause
  and resume target only capacities currently assigned to registered tenants.
- Platform-only demo refresh: extend an opted-in tenant's synthetic usage from
  the day after its last synthetic activity through today, without duplicating
  history, changing real usage or starting customer compute.
- Tenant administration: register existing Entra users, synchronize and publish
  content, add the bundled sample report, and manage shared navigation with
  inherited folder/report permissions. Existing tenant admins can appoint additional
  admins from their registered own-tenant users without granting report access.
- App Owns Data report viewing, editing, Save As, and creation from approved models.
  Each tenant has its own workspace and embedding service principal; ordinary
  users belong to exactly one application tenant.
- Initial report render history: authenticated user/tenant/report, request
  timestamp and request-to-first-render duration, including capacity startup.
  See [render history and administrator insights](ARCHITECTURE.md#report-render-history-and-administrator-insights).
- Metadata-backed Platform admin and Tenant admin insights pages. Platform
  insights show only tenant aggregates; tenant administrators can inspect their
  own users' request history and report performance without starting tenant capacity.
  Usage/performance use bar and line charts with rolling week/month/quarter/year
  presets and custom dates; only individual user request history remains a table.
- Optional tenant-analytics security setup: a separate agent workspace on management
  capacity, reused tenant principals, and curated SQL analytics endpoint views
  protected by principal-to-tenant RLS.
- Opt-in [tenant metadata chat](docs/tenant-data-agent.md) on Tenant admin Insights:
  a published Fabric Data Agent answers metadata, usage and effective-access
  questions through backend MCP calls as the tenant principal. Requires explicit
  agent publication/configuration; platform status alone grants no tenant chat
  access, and report business data is out of scope.
- Opt-in [platform metadata chat](docs/platform-data-agent.md) on Platform admin
  Insights: the same drawer with a separate agent/service principal and
  aggregate-only tenant inventory, usage, failures and render performance.
  No user/report details, report business data or administrative actions.
- Optional [sample-data package](docs/development.md#synthetic-demonstration-data),
  selectable during new-tenant provisioning: fictional users, permissions and
  90 days of synthetic report usage history aligned to
  six real [Microsoft sample reports/models](https://github.com/microsoft/powerbi-desktop-samples/tree/main/new-power-bi-service-samples).
  Verified PBIX copies and their license are bundled in `samples\demo`, separate
  from the Store Sales onboarding sample. They are not automatically installed
  into tenants by deployment or application startup. Operator CLI workflows
  remain available for explicitly approved existing demonstration tenants.

[Setup](#setup) | [Azure deployment](#deploy-to-azure) |
[Tenant onboarding](#first-sign-in-and-tenant-onboarding) |
[Administrator guide](docs/administration.md) |
[Architecture and limitations](ARCHITECTURE.md) |
[Development guide](docs/development.md) |
[Existing-environment operations](docs/operations.md)

## Architecture at a glance

![Conceptual solution overview](docs/architecture.svg)

One Linux App Service B1 instance serves both frontend and backend. Persistence
is a transactional **SQL Database in Fabric**, on a dedicated management F2
capacity. It stores tenant/workspace mappings, users and membership,
administrator roles, permission grants, content metadata, navigation, audit
records, initial-render history, encrypted sessions and provisioning state, not the reports' analytical
data. Production credentials live in Key Vault behind an enforced Network
Security Perimeter (NSP). Tenant report workspaces use separate customer capacity;
multiple tenant workspaces may share that compute without sharing permissions.
Optional metadata chat uses two isolated Fabric data agents on management
capacity: a shared tenant agent authenticated as each tenant's principal, and
a dedicated-principal platform agent restricted to fleet aggregates. Both are
called only by the backend and query secured mirrored management SQL views.

See the [resource layout](docs/architecture-deployment.svg),
[editable diagrams](docs/architecture.drawio), and
[detailed design](ARCHITECTURE.md), including
[assumptions and dependencies](ARCHITECTURE.md#assumptions-and-dependencies).

## Setup

Run commands from the repository root in **PowerShell 7**. Choose either local
development or Azure deployment; deploying does not require local initialization.

### Prerequisites

| Requirement | Local preview | Connected local / Azure |
| --- | --- | --- |
| Node.js 22 LTS and npm | Required | Required; Azure uses Node 22 LTS |
| PowerShell 7 and Azure CLI | Not needed for npm-only preview | Required by provisioning scripts |
| Azure subscription and Entra workforce account | Not needed | Required, with the permissions below |
| Fabric tenant and available regional capacity | Not needed | Required for management SQL and report hosting |

No .NET SDK, local SQL server, Cosmos DB, VNet, or gateway is required.
Local secret-file provisioning requires Windows for its current-user-only DACL.

For connected setup, the operator needs Azure resource/provider creation,
custom-role creation and role-assignment rights, Entra app-registration rights,
and Fabric capacity/workspace/SQL creation and SQL migration permissions.
**Azure Contributor alone cannot grant RBAC or directory consent.**
Production deployment additionally configures App Service, managed identities,
Key Vault, and NSP resources. Subscription policy and regional quota must allow them.

An authorized Entra administrator must grant the provisioning identity Graph
application permissions `Application.ReadWrite.OwnedBy` and `User.Read.All`;
`GroupMember.ReadWrite.All` is also required when an embedding group or analytics
reader group is configured.
The deployment can request those grants with `-GrantGraphPermissions`.
`-GrantAdminConsent` grants the sign-in app's delegated Power BI management scopes.
These switches do not elevate an unauthorized operator.

A Fabric administrator must allow the intended service principals to use Fabric/
Power BI APIs and embed content. If those tenant settings are restricted to a
security group, pass its existing ID with `-ServicePrincipalGroupId`; deployment
adds the runtime identity and later tenant provisioning adds tenant identities.
Scripts do not change global Fabric settings or bypass organizational policies.

### Preview without Azure

```powershell
npm ci
npm run build
npm start
```

Open `http://localhost:3000`. Without external configuration, this displays the
setup screen only: no fake sign-in, database, or authorization bypass is provided.
Stop the foreground server with `Ctrl+C` before starting another instance.

### Connected local development

This creates **billable management Fabric infrastructure**, but no App Service or
customer report workspace/capacity. Use a unique prefix for a new environment.
For an existing environment, reuse its original settings and configuration path.

```powershell
az login --tenant "<directory-id>"
az account set --subscription "<subscription-id>"
az account show --query "{subscription:name,subscriptionId:id}" --output json

npm ci
$local = @{
    NamePrefix = 'demo'
    Location = 'westus3'
    ManagementCapacitySku = 'F2'
    UseLocalSecrets = $true
    ConfigurationPath = Join-Path $env:LOCALAPPDATA 'PBIEmbeddedAOD\demo-pbiembedded\configuration.json'
}

# Preview; this neither provisions resources nor validates live permissions.
.\scripts\Initialize-Local.ps1 @local -WhatIf

# After approving the resources, permissions, and costs:
.\scripts\Initialize-Local.ps1 @local -GrantAdminConsent -Confirm:$false
.\scripts\Start-Local.ps1 -ConfigurationPath $local.ConfigurationPath
```

If Fabric tenant settings use an embedding group, add
`$local.ServicePrincipalGroupId = '<existing-group-id>'` before initialization.
`CreateServicePrincipalGroup = $true` is an alternative requiring directory
group-creation permission; a Fabric admin must still configure the tenant settings.

Initialization creates/reuses the dedicated F2, management workspace and SQL
Database, Entra sign-in app, and credentials. `Start-Local.ps1` builds, applies
versioned SQL migrations, and starts the same-origin application at
`http://localhost:3000`; it does not provision cloud infrastructure.

`UseLocalSecrets` explicitly selects **plaintext development-only credentials**
in `secrets\secrets.json` beside the external configuration. Windows permissions
restrict access to the current user. Keep this directory out of Git, shared/synced
folders, logs, and unprotected backups. Production rejects this credential store.
Omitting that switch selects Key Vault instead, which requires separately
approved local networking/RBAC; a role assignment does not bypass network rules.

## Deploy to Azure

For a new environment with **both tenant and platform metadata chat**, use the
validated [phased setup](docs/phased-setup.md). `Setup.ps1 -Phase Prepare` automates the
resource setup, then pauses with exact database/group links and **Read only**
sharing instructions. `-Phase Resume` verifies real permissions and principals,
finishes separately approved agent publications and enables chat only after
live answers match SQL and the serving process loads both agent pins. Progress is
saved outside the checkout; a terminal can be closed at the permissions checkpoint.
This flow additionally uses Azure CLI's Python/SSH support for fixed Azure-side
initialization and checks, without exporting credentials.
See the [completion criteria and validation boundary](docs/phased-setup.md#completion-and-validation-boundary);
app health or published agents alone do not mean full setup is complete.

### Baseline application deployment and infrastructure changes

The `Deploy.ps1` workflow below provisions the baseline application without
commissioning new metadata agents, or explicitly updates infrastructure.
For a routine code update to an existing app, use the
[application-only ZIP runbook](docs/operations.md#application-only-zip-update)
instead. It preserves existing cloud settings/grants and checks required SQL
migrations before publication.

For optional analytics use `-EnableAnalytics` with new-environment deployment, or
the [incremental analytics runbook](docs/operations.md#incremental-tenant-analytics-setup)
for an existing environment. Database item Read sharing remains a one-time Fabric
portal action; configuration alone is not proof of tenant isolation.
Metadata chat additionally requires the explicit
[shared-agent staging/publication workflow](docs/tenant-data-agent.md#scripted-agent-staging-and-publication).
`-EnableAnalytics` does not create/publish an agent. When `TenantDataAgentId` is
already pinned, full deployment verifies its published source/selection/guidance
before provisioning and preserves the pin; it never silently republishes it.
The shared agent requires Fabric's **Preview runtime**, selected explicitly in
Fabric and captured at publication. Setup checks staging before publication;
deployment verifies the published selection rather than resetting it.
See [runtime selection](docs/tenant-data-agent.md#runtime-selection-and-preservation).

Deployment uses a separate environment and Key Vault, not a local-file credential
configuration. Do **not** run local initialization first for this environment.
The default footprint is billable: **one Linux B1 plan/web app and a dedicated
management F2**, plus Key Vault/NSP and two managed identities.
All ARM resources target one resource group in **West US 3** by default.
Fabric workspaces/SQL items and Entra objects are outside ARM resource-group scope.
No customer report capacity is purchased during application deployment.

To populate a new demonstration tenant, select **Sample data > Full demo package**
in **Add Tenant** after deployment. For an existing ready tenant, open **Tenant
Details > Demo sample package**, confirm the installation, and select **Install
full demo package**. This uses the existing workspace without rerunning setup.

For an existing demo tenant, **Tenant Details > Refresh synthetic demo usage >
Extend demo usage through today** fills subsequent UTC days using the demo's
weekday/weekend pattern. It requires explicit confirmation, preserves real
usage and never creates future events; today can be partial. See
[keeping demonstration usage current](docs/administration.md#keep-demonstration-usage-current)
for eligibility, repeat-run behavior and cleanup restrictions.

The [sample-data package runbook](docs/development.md#synthetic-demonstration-data)
documents the source/license, synthetic-history conversion, operator CLI and
cleanup limits. The six PBIX files and license in `samples\demo` are included as
private backend assets in the App Service ZIP; packaging does not install demo
data into any tenant.

```powershell
az login --tenant "<directory-id>"
az account set --subscription "<subscription-id>"
az account show --query "{subscription:name,subscriptionId:id}" --output json

$deployment = @{
    NamePrefix = 'demoweb'
    Location = 'westus3'
    ManagementCapacitySku = 'F2'
    AppServiceSku = 'B1'
    ConfigurationPath = Join-Path $env:LOCALAPPDATA 'PBIEmbeddedAOD\demoweb-pbiembedded\configuration.json'
}

# When required by Fabric's existing group-scoped tenant settings:
# $deployment.ServicePrincipalGroupId = '<existing-group-id>'

.\scripts\Deploy.ps1 @deployment -WhatIf

# After approving the resources, grants, consent, and costs:
.\scripts\Deploy.ps1 @deployment -GrantGraphPermissions -GrantAdminConsent -Confirm:$false
```

**Run the final command directly in PowerShell for an uninterrupted script run.**
With Azure CLI already signed in under an authorized workforce account, all
decisions are supplied up front and there are no intermediate script questions.
Copilot command approvals are separate from PowerShell confirmation.
Fully unattended CI/CD with a dedicated deployment identity is not implemented.

The script:

1. Restores locked dependencies and runs type checks, builds, and tests.
2. Checks regional quota counters and validates the actual Linux plan with ARM
   Provider validation before creating billable infrastructure.
3. Creates/reuses management Fabric SQL, Entra configuration, Key Vault/enforced
   NSP, the B1 app, and distinct runtime/provisioning managed identities.
4. Applies SQL migrations/grants, configures the returned HTTPS hostname and
   callback, and synchronously deploys the compiled app and Linux dependencies.
5. Initializes missing production credentials **inside Azure**, then requires
   `/health/live` and `/health/ready` to pass before reporting success.

The ZIP includes all compiled chat code, production MCP dependencies, the single
sample and the six-report demo package/license. A Fabric data agent is a separate
published cloud item, not part of that archive. See
[component coverage](docs/operations.md#deployment-component-coverage) for
automated components and remaining portal/administrator gates. Health checks
do not establish embedding or agent answer correctness.

The local deployer does not generate production secrets or access the Key Vault
data plane. The provisioning managed identity writes credentials directly to the
vault at startup; healthy existing credentials/session keys are reused.
NSP permits the app's current/possible outbound IPv4 addresses with RBAC still
required. No local-IP allowance, unrestricted-public fallback, or VNet is used.

Keep deployment/startup initialization serialized on this single-instance target.
B1 has no staging slots; deployment can interrupt service. Regional usage
counters and SKU catalogs do not prove deployability: actual Provider validation
can reject an apparently available SKU, and validation is not a reservation.
Deployment never silently selects another SKU/region or resumes a paused
management capacity.

### Verify the running app

Use the **actual URL returned by deployment**, not a guessed hostname:

```powershell
$origin = 'https://<returned-app-hostname>'
(Invoke-RestMethod "$origin/health/live").status
(Invoke-RestMethod "$origin/health/ready").status
(Invoke-RestMethod "$origin/api/status").configured
```

Expect `live`, `ready`, and `True`. Readiness checks the migrated SQL schema and
both required Key Vault credentials under the runtime identity. It does not
prove that a customer report can be embedded or that chat answers are correct.
For phased setup, also require `Setup.ps1 -Phase Status` to report `Complete`;
see the [phased completion checks](docs/phased-setup.md#completion-and-validation-boundary).

### Reruns, failures, and costs

Reuse the same namespace, subscription, region, and external configuration path.
Resources and healthy credentials are reused; a rerun is not a data migration.
Deployment rejects `App__*` environment overrides and unsafe local-file-to-cloud
conversion. Resolve the reported error rather than deleting state or changing IDs.

Failed stages may leave billable resources. There is no destructive automatic
rollback. Pausing management F2 interrupts SQL sessions and sign-in; storage and
other charges may continue. Shared customer capacity operations affect all
assigned workspaces, not just the selected tenant.

Deleting a test environment requires explicit Fabric workspace/item and Entra
cleanup in addition to ARM resource-group deletion. Purge-protected vault names
remain reserved during seven-day retention; choose a fresh namespace or wait,
never bypass retention. No teardown script is included.

## Administrator responsibilities

| Role | Owns | Does not receive automatically |
| --- | --- | --- |
| **Platform admin** | Tenant creation/adoption, customer capacity, tenant service-principal/workspace setup, and tenant-admin appointments | Customer report access or tenant content/user management |
| **Tenant admin** | Their tenant's user registration, additional-admin appointments for registered members, permission grants, content review/publication, folders and report labels | Platform/capacity control, primary-admin replacement/revocation, or external Fabric publishing rights |

Creating a tenant is a backend-orchestrated flow: validate/register setup,
prepare the tenant app/service principal and credential, prepare/select capacity,
create the workspace, grant the service principal access, assign capacity,
appoint the human admin, then verify readiness. The human admin's application
role is separate from the service principal's Fabric workspace role.

The [administrator guide](docs/administration.md) explains the creation order,
initial/additional/primary-admin assignment, user permissions, and the difference
between publishing to Fabric and approving content in the application.
General-purpose PBIX/model upload is not implemented. New tenants can optionally
include the bundled sample, or their tenant admin can add it later. For other
content, use external publishing tools and
then synchronize/review it in the portal.

### Manage customer capacities

Open **Platform admin > Fleet Management**. The tenant fleet lists every tenant,
its configuration status and associated capacity/compute state, with quick
**Pause/Resume** actions. Select a tenant name or **Open details** to edit its
configuration on a separate **Tenant Details** screen. **Add Tenant** opens the
separate provisioning/adoption experience.
Capacity states and associations load automatically. Expand **All customer
capacity resources (including unassigned)** for resource-level resize/delete.
Shared-capacity operations affect every workspace using it, not just that tenant.

**Pause all tenant capacities** and **Resume all tenant capacities** require
confirmation of the affected resources. They include each assigned capacity once
within the configured subscription/resource group, excluding management compute,
unassigned resources and capacities outside that scope. Unverifiable assignments
disable bulk actions. Individual failures do not stop the remaining requests;
review the per-capacity results and observed Azure state before retrying.
Acceptance is not completion: the page polls status while open.

Resume restarts compute billing. If `AutoResumeCapacities` is enabled, later
authorized report access can wake a manually paused tenant capacity. See the
[capacity operating guide](docs/administration.md#operate-customer-capacities)
for interruption, deletion and partial-failure limitations.

**Automatic capacity resume** on Fleet Management shows the effective application
policy. When disabled, it prompts the platform admin to opt in; **Enable automatic
resume** requires billing confirmation. **Disable automatic resume** turns off
future recovery without pausing running compute. The saved platform policy
overrides the deployment default and persists in Key Vault (the external local
credential file in development), not SQL, so it remains readable while management
compute is paused. Health checks and background jobs never wake capacities.

## First sign-in and tenant onboarding

1. Open the local or deployed URL and choose **Sign in with Microsoft**. The
   workforce user who ran initialization is recorded as `BootstrapObjectId`.
   Only that configured identity can select **Complete setup** under
   **Initial administration**.
   When analytics is configured, a highlighted first-run notice appears before
   sign-in and on the initial administration screen. It links to the management
   workspace and identifies the actual analytics-reader group for **SQL database
   item Read-only sharing**, with all additional permissions unchecked and no
   management-workspace membership. Complete this in Fabric; **Complete setup**
   does not grant or verify the permission. The notice disappears after bootstrap.
2. Bootstrap creates a platform-only administrator, without tenant membership,
   report access, or a customer workspace. In **Platform admin > Add Tenant**, provision a
   tenant using a workspace name, exact administrator UPN, and either an active
   existing customer capacity or a newly purchased capacity with billing approval.
   Existing workspaces can also be explicitly adopted.
   **Sample data** defaults to **None**. Choose **Single Store Sales report and
   model** for the original onboarding sample, or **Full demo package** for six
   reports/models, 15 fictional application users, secured navigation/permissions
   and 3,000 synthetic report requests over 90 days with linked renders.
   These are not real user accounts, capacity consumption or billing history.
   Full-demo imports require active customer capacity in the configured Azure
   resource group. The initial admin receives view access to its demo folder and
   can manage permissions; platform-only admins do not gain report access.
3. Wait for **Tenant ready**. The backend creates/reuses the tenant identity,
   workspace, grants, assignment, and administrator before verifying access.
   Separate tenant workspaces may share one customer capacity. The protected
   management workspace/capacity cannot be selected.
   Accepted creation opens **Tenant Details** with durable setup progress.
   This screen also shows administrators, workspace/service-principal IDs, and
   saved readiness findings; **Check configuration** refreshes the checks without
   saving unsaved edits or creating infrastructure.
   Failed checks provide confirmed capacity resume and service-principal access
   repair, or prepare a replacement capacity through the same setup form.
   See [configuration repair safeguards](docs/administration.md#repair-failed-tenant-configuration-checks).
4. Sign in as that tenant's administrator. If the sample was included, it is
   already registered, published and available in report navigation. For other
   content, publish reports/models to its assigned
   workspace through supported Power BI/Fabric tooling, then choose
   **Synchronize workspace** in **Tenant admin**.
   To load the demo later, use **Tenant admin > Content and publication >
   Add sample report**.
5. Review and publish imported content, register existing directory users, and
   grant report/model permissions. New items other than the opted-in bundled
   sample are unpublished by default.
   A tenant-admin role alone does not grant report access; the initial admin of
   a newly provisioned tenant receives explicit full root defaults.

Tenant admins can build one shared folder hierarchy, rename navigation labels,
and grant inherited folder/report permissions or break inheritance. Users see
only permitted reports. Platform administration never bypasses tenant content
authorization, and users cannot be silently reassigned between tenants.

Failed tenant setup preserves checkpoints and resources. The original operator
can use **Retry unfinished steps**; after process interruption, allow up to
90 seconds for its lease to expire. Unknown resource-creation outcomes require
manual reconciliation rather than blind recreation. Additional admin appointment
and primary-admin replacement preserve existing content permissions.

The demo asset lives at `samples\Store Sales.pbix`, not under `docs` or the public
frontend. Keep it with the source when cloning/packaging; deployment includes it
for backend-only importing. Add it during new-tenant creation or later from the
own-tenant admin console. Both paths automatically publish just the sample's
report/model and preserve user permissions. An existing sample is not imported
again or republished, even if subsequently unpublished; use ordinary publication
controls to make it available again.
Progress includes the sample import and metadata step. A retry reuses its saved
Power BI import ID; unknown upload outcomes or failed imports require manual
reconciliation instead of duplicate uploads. See
[sample seeding](ARCHITECTURE.md#optional-demo-sample-seeding).

## Configuration and naming

Configuration and credentials stay **outside the checkout**. Always pass the
same explicit `ConfigurationPath` used during setup. Runtime can select it using
`PBIEMBEDDED_CONFIG`; without that variable, the Windows default is
`%LOCALAPPDATA%\PBIEmbeddedAOD\configuration.json`.
App Service instead uses non-secret `App__<setting>` application settings.
Restart the app after configuration changes.

| Setting | Meaning |
| --- | --- |
| `DirectoryTenantId`, `WebClientId` | Entra directory and confidential sign-in app |
| `BootstrapObjectId` | Immutable identity allowed to establish administration |
| `SqlServer`, `SqlDatabase` | Fabric's actual transactional TDS hostname/catalog |
| `LocalSecretsPath` or `KeyVaultUri` | Explicit local store or production vault; never secret values |
| `ManagementWorkspaceId`, `ManagementCapacityId`, `ManagementCapacityResourceId` | Protected infrastructure references |
| `AutoResumeCapacities` | Initial billing opt-in, default false; a saved platform policy overrides it |
| `PublicOrigin` | Browser origin used for the Entra callback |
| `RuntimeManagedIdentityClientId`, `ProvisioningManagedIdentityClientId` | Distinct production managed identities |

Let initialization generate these values. Fabric SQL is not a Warehouse or
read-only SQL analytics endpoint; do not guess its endpoint/catalog name.
`fabric-database.json` beside the configuration preserves management resource IDs.
Existing names/provider/region/IDs are pinned and incompatible changes fail closed.

Names derive from `<NamePrefix>-<SolutionName>`, with solution `pbiembedded`.
For prefix `demo`, the resource group is `demo-pbiembedded-rg`, app/plan end in
`-web`/`-plan`, vault/NSP in `-kv`/`-nsp`, identities in `-runtime-mi`/
`-provision-mi`, workspace in `-mgmt`, and SQL item in `-configdb`.
Fabric capacity uses the hyphen-free name `demopbiembeddedmgmt`.
Both parts start with a lowercase letter and allow lowercase letters/digits and
single internal hyphens; the combined namespace must be at most 21 characters.
Names are never truncated/randomized to resolve conflicts.
Key Vault, web app and capacity names must be available; choose an explicitly
different prefix for a genuinely new environment if a name is taken.

### Optional failure-driven capacity recovery

`AutoResumeCapacities` defaults to `false`. Passing `-EnableCapacityAutoResume`
explicitly opts into restarting capacity billing on user demand; reruns preserve
an existing opt-in. Recovery runs only after relevant failures, never on a
healthy-path preflight, health probe, or background sync.

**Anyone able to reach foreground application endpoints may wake management
capacity**, because SQL sessions cannot authenticate until that capacity runs.
Tenant capacity recovery still requires tenant/item authorization and a verified
workspace-capacity binding. Refresh existing tenant settings after enabling it.
Only safe reads/token generation retry; submitted writes, saves, and interactive
editors are not replayed. See the [recovery design](ARCHITECTURE.md#capacity-recovery).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Setup screen persists | Start with the generated external configuration path; creating cloud resources alone does not configure the backend. Restart after changes. |
| Readiness fails or sign-in cannot load | Check management capacity state, SQL migrations/runtime grants, and credential-store access. Liveness alone does not verify dependencies. |
| Key Vault access denied | Verify both NSP/network access and the actual identity's RBAC. Do not open the vault publicly or add local secret reads to deployment. |
| App Service quota error despite apparent headroom | Use the actual Provider-validation failure for Azure Support; usage counters are not proof that provisioning is permitted. |
| Signed in but no reports/admin access | Complete eligible bootstrap or ask the appropriate admin for tenant membership/role and published item permissions. Sign-in is not authorization. |
| Tenant setup interrupted | Reopen its saved operation and retry as the original operator after lease expiry; reconcile unknown creation outcomes before recreating resources. |

## Development and validation

Start with the [development guide](docs/development.md) for source/test navigation,
local workflow, dependency handling and task-specific validation.

```powershell
npm run check
npm test
npm run build
.\scripts\Test-Scripts.ps1
```

Restore with `npm ci` on a fresh checkout, after dependency changes or when a
validation command reports missing packages. Backend and PowerShell tests use
fixtures/mocks, not live Azure provisioning. There is no configured linter or CI
workflow. The development guide explains focused tests and browser verification.

| Path | Contents |
| --- | --- |
| `src\server\src` | API, authorization, Fabric/ARM/Graph integration, SQL, sessions and provisioning |
| `src\server\test` | Focused backend and embedding-contract tests |
| `src\web\src` | React report experience and separate admin consoles |
| `scripts` | Local setup, Azure deployment, mocked regressions and diagram generation |
| `samples` | Fixed Store Sales onboarding PBIX and the optional six-report package in `samples\demo`, with its license |
| `docs` | Development/operations/admin guides, architecture diagrams and icon attribution |
| `.github\copilot-instructions.md` | Compact mandatory guardrails and task-based reading map |

Keep workspace manifests/root lockfile together; do not commit modules, compiled
assets, real configuration, credentials or cloud logs. See
[dependency and generated-asset guidance](docs/development.md#dependencies-and-generated-assets).

## License

This project's original code and documentation are licensed under the
[MIT License](LICENSE).

Third-party assets retain their existing terms, including the Microsoft sample
reports in `samples\demo` ([license](samples/demo/LICENSE)) and the Azure
architecture icons ([notice and usage guidance](docs/icons/NOTICE.md)).

## Known limitations

Initial render history requires migration 4; request-attempt tracking and
platform insights require migration 5. Tenant analytics principal mapping
requires migration 6; tenant metadata chat requires migration 7 and updated
analytics endpoint security. Platform metadata chat requires migration 8, its
separate identity/workspace, aggregate views and tenant/platform SQL denials.
Check the current migrations before publishing incompatible
code; application-only ZIP deployment does not migrate SQL.
See the [explicit migration procedure](docs/operations.md#explicit-database-migration).
Tracking is best-effort and durations are client-reported, not billing-grade.
Failed/abandoned attempts before request tracking was enabled cannot be recovered.
Insights depend on management SQL availability, not tenant capacity. These are
native app pages, not embedded reports or Fabric CU/billing consumption analytics.
Tenant details additionally require the configured SQL analytics endpoint and
updated curated views (`--setup-analytics`): queries use the tenant principal and
database RLS with no shared-identity fallback. Mirrored data can lag. Platform
aggregates continue using transactional SQL.

The phased setup path has passed live Azure/Fabric commissioning; this does not
replace authenticated browser acceptance tests. Power BI preload/bootstrap has
unit, type and build coverage, but its authorized-browser behavior and performance
remain unverified. See [embedding warmup validation](docs/development.md#power-bi-embedding-warmup).

General-purpose portal PBIX/model upload (apart from the fixed bundled
sample), effective-identity RLS, paginated/composite models,
consumer/federated identity, directory invitations, and configurable role bundles
are not implemented. Unsupported required model security/dependencies fail closed.
Models must already have working data connections; gateways and data-source
credential management are out of scope.

The single-process release has no durable job queue, distributed initialization/
reconciliation lock, automated production secret rotation, complete offboarding,
backup/restore procedures, central telemetry, rate limiting, or unattended CI/CD.
See [architecture limitations and future work](ARCHITECTURE.md#limitations-and-future-work).
