# Development guide

This is the task-oriented starting point for a new contributor or Copilot
session. It describes the checkout, not the state of a previous conversation or
Azure deployment.

[Project overview and setup](../README.md) |
[Architecture and decisions](../ARCHITECTURE.md) |
[Administrator guide](administration.md) |
[Operations](operations.md)

## Recover context efficiently

1. Read the README overview and `.github\copilot-instructions.md` guardrails.
2. Inspect `git status --short`, manifests and the source/tests relevant to the
   request. Preserve unrelated worktree changes.
3. Use the architecture component map and the reading map below to load only
   relevant details. Source defines current implementation; architecture records
   accepted intent. Record discrepancies instead of silently changing the design.
4. Read [limitations and future work](../ARCHITECTURE.md#limitations-and-future-work)
   before extending scope. A listed future feature is not implementation approval.

| Work | Canonical context |
| --- | --- |
| Identity/roles/membership | Architecture: authentication, administrator operating model, tenant isolation |
| Tokens, permissions, report lifecycle | Architecture: backend embed-token contract, navigation/publication |
| SQL and usage charts | Architecture: persistence, report render history and administrator insights |
| Setup/sample/capacity workflows | Architecture: provisioning/capacity sections; administration guide |
| Connected local setup | README: connected local development and configuration |
| New Azure environment with both chats | Phased setup: permissions pause, completion gates and recovery |
| Existing Azure deployment | Operations: application-only update and migration |

Copilot CLI reads `.github\copilot-instructions.md` as custom instructions;
ordinary linked Markdown is task context to read when needed, not a promise that
every linked file is automatically loaded. Use `/instructions` or
`copilot instruction list` to inspect discovered instructions. Do not add another
automatically loaded file merely to repeat these guardrails.

## Toolchain and repository layout

Use Node.js 22 LTS/npm. Connected setup and scripts require PowerShell 7 and
Azure CLI. Windows filesystem examples use backslashes; service URLs and Markdown
links use normal URL separators. There is no .NET SDK, local SQL substitute,
configured linter, or CI workflow.

| Path | Responsibility |
| --- | --- |
| `src\server\src` | Express APIs, auth, SQL, authorization, Fabric/Graph/ARM, provisioning and usage |
| `src\server\test` | Backend, HTTP boundaries, SQL query contracts and browser embedding helpers |
| `src\web\src` | React report experience, platform/tenant administration and native insights |
| `scripts` | Initialization, full Azure provisioning/deployment, mocked regressions, diagrams |
| `samples\Store Sales.pbix` | Fixed backend-only sample for setup/tenant-admin import |
| `samples\demo` | Six verified Microsoft PBIX files and license for the optional sample-data package |
| `samples\tenant-metadata-agent` | Reviewed shared-agent instructions, SQL examples and exact source view/column allowlist |
| `samples\platform-metadata-agent` | Separate platform aggregate-only source contract, instructions and SQL examples |
| `src\server\src\demo-usage.ts`, `src\web\src\demo-usage.tsx` | Confirmed platform-only extension of manifest-owned synthetic history |
| `docs` | Developer/operator/admin guides, generated diagrams and icon attribution |

The [architecture component map](../ARCHITECTURE.md#code-and-component-map)
identifies canonical modules. Do not create duplicate authorization, provisioning,
or telemetry implementations in the frontend.

`Setup.ps1` and `ChatSetup.ps1` coordinate fresh Azure setup with a durable
permissions pause; `Invoke-ChatSetupJob.py` runs fixed checks through Azure CLI's
owned SSH tunnel without exporting production credentials. It uses Azure CLI's
Python/paramiko installation, not an application Python dependency.
Focused setup tests are `Test-ChatSetup.ps1` and `Test-ChatSetupJob.py`;
all Azure calls are mocked. Use the Azure CLI interpreter selected by setup,
not an unrelated Python installation:

```powershell
.\scripts\Test-ChatSetup.ps1
& '<Azure CLI Python path>' -B .\scripts\Test-ChatSetupJob.py
```

The Python suite is separate from `Test-Scripts.ps1`. Keep generated Python
bytecode out of Git; `-B` avoids creating it during validation.

## Local development

On a fresh checkout, restore the root lockfile with `npm ci`. For an existing
checkout, restore after dependency changes or a command reports missing packages.
Use the existing root/workspace scripts:

```powershell
npm run check
npm test
npm run build
npm start
```

Without external configuration, startup shows only the setup screen; there is no
mock authentication or database bypass. Open `http://localhost:3000`.

For connected development, follow the
[README setup](../README.md#connected-local-development). Reuse the approved
external configuration; do not provision a replacement environment simply to run
the app.

```powershell
$env:PBIEMBEDDED_CONFIG = '<absolute-external-configuration-path>'
$env:NODE_ENV = 'development'
npm run dev
```

`npm run dev` watches backend TypeScript only. Build frontend changes with
`npm run build --workspace @pbi/web`; the backend serves compiled frontend assets.
`scripts\Start-Local.ps1 -ConfigurationPath <path>` builds, applies migrations
when configuration exists, and starts the app: it is not read-only validation.
Set the external config before direct npm startup/migration commands. Clear stale
`App__*` overrides so they do not accidentally change database/identity targets.

Local HTTP must remain loopback-bound. Stop the foreground server with `Ctrl+C`;
do not terminate other processes by executable name in a shared environment.

### Power BI embedding warmup

The browser schedules one token-free `preload()` per authorized tenant-user
session. Opening content cancels pending preload work rather than waiting for it.
Existing reports with a recognized public-cloud report URL bootstrap their actual
container while backend authorization runs, then embed on the same SDK service
and element. Missing/unsupported URLs and new-report creation use ordinary
embedding; bootstrap failures fall back without retrying authorization.

Warmup does not generate tokens, resume capacity or record report renders.
Report URLs and permissions still come from the backend. Cleanup removes preload
frames and resets report containers on session closure; token renewal does not
bootstrap again. Set `VITE_POWERBI_WARMUP=false` when building the frontend to
disable both optimizations for comparison or rollback.

See Microsoft's [performance guidance](https://learn.microsoft.com/en-us/power-bi/developer/embedded/embedded-performance-best-practices)
and [bootstrap limitations](https://learn.microsoft.com/en-us/javascript/api/overview/powerbi/bootstrap-better-performance).
Compare cold/warm cache and first `loaded`/`rendered` timings in a real browser;
SDK warmup events must not count as completed report renders.
Unit/type/build checks cover this implementation, but authorized-browser
preload/bootstrap behavior and performance have not yet been validated.
Successful phased deployment or backend chat checks do not satisfy that test.

## Validation by change

Use the smallest existing test selection covering the changed behavior. The root
`npm test` runs the complete server suite; it is not a file-selector wrapper.
Selected files can be run directly from the repository root:

```powershell
node --import tsx --test .\src\server\test\authorization.test.ts .\src\server\test\embedding-contract.test.ts
```

| Change | Checks to select |
| --- | --- |
| Tenant/item authorization and token shape | `authorization`, `embedding-contract`, applicable `http` tests |
| Membership/admin/UPN registration | `tenant-users`, `tenant-admin-appointments`, `directory`, `setup-http`, applicable authorization tests |
| Analytics principal mapping, endpoint RLS and grants | `analytics-security`, types/build, script checks; real tenant-principal endpoint verification before enabling queries |
| Report lifecycle helpers | `embedding-contract`, types/build, real-browser checks for SDK behavior |
| Request/render tracking or insight charts | `report-requests`, `report-renders`, `insights`, `tenant-analytics`, `analytics-security`, types/build |
| Tenant metadata chat | `agent-access`, `fabric-agent`, `tenant-agent`, `agent-http`, `analytics-security`, types/build and browser chat flows |
| Platform metadata chat | `platform-agent`, `platform-analytics`, `agent-http`, tenant chat/analytics regressions, types/build, mocked tenant/platform agent scripts and browser drawer flows |
| Provisioning/sample imports and demo usage extension | `provisioning`, `sample`, `tenant-sample-http`, `demo-data`, `demo-samples`, `demo-usage`, `setup-http` |
| Capacity/policy/repair | `capacity-management`, `capacity-http`, `capacity-policy`, `capacity-recovery`, `tenant-remediation` |
| Script/config/network/package behavior | `scripts\Test-Scripts.ps1`; application tests if contracts also change |
| Phased setup, answer normalization or Azure-console checks | `Test-ChatSetup.ps1`, Azure CLI Python `-B scripts\Test-ChatSetupJob.py`; live commissioning is a separate approved operation |
| Documentation only | Local link/anchor checks; parse changed command examples without executing cloud writes |

Test names above are files under `src\server\test` with `.test.ts` suffix.
Run `npm run check` and build when source/bundle behavior changes. Both workspaces
reject unused locals and parameters during type checking. Tests use
fixtures/mocks; the PowerShell suite exercises parsing, path guards, dry runs,
packaging, consent/NSP failures and health gates **without provisioning Azure**.

## Synthetic demonstration data

The optional **sample-data package** is selectable in **Platform admin > Add
Tenant > Sample data > Full demo package**, or **Tenant Details > Demo sample
package > Install full demo package** for an existing ready tenant. It is off by default: neither
`Deploy.ps1` nor application startup installs data. The normal ZIP includes the
private backend assets so guided new-tenant provisioning can install them.
It is mutually exclusive with the single `samples\Store Sales.pbix` option
used by onboarding and the tenant-admin sample action. Existing demonstration
tenants can still use the explicitly approved operator CLI workflow below.

| Component | Purpose |
| --- | --- |
| `src\server\src\demo-data.ts` | Seed/preview/remove the metadata-only fictional users, reports, permissions and usage |
| `samples\demo` | Repository-local copies of the six pinned Microsoft PBIX files and their MIT license |
| `src\server\src\demo-samples.ts` | Import the verified local files, convert the existing synthetic seed and optionally grant admin view access |
| `src\server\src\demo-usage.ts` | Append confirmed synthetic request/render history through the current UTC day without reseeding |

For ongoing demonstrations, platform administrators can
[extend existing synthetic usage through today](administration.md#keep-demonstration-usage-current)
from Tenant Details. This is separate from installing/importing the package:
application deployment, startup and background jobs never run the extension.
Convert a metadata-only seed to real samples first if that conversion is needed.

Guided setup preflights all six local hashes/license before tenant/resource
creation, waits for runtime readiness, seeds metadata and synthetic usage, then
imports the real reports and binds the history. `includeDemoPackage: true` is
new-tenant only and cannot be combined with `includeSample: true`. No client path,
URL or destination override is accepted. A dedicated setup step publishes each
import's progress. It uses the same SQL manifests, ownership checks and import
journals as the CLI; a committed package marker lets a retried final setup
checkpoint preserve subsequent admin edits. The initial admin gets demo-folder
view access, not an ACL bypass.

Existing-tenant installation instead uses the platform-only
`POST /api/admin/tenants/:id/demo` with an idempotency UUID, the confirmed
server-saved workspace ID and literal `confirmDemoData: true`. A `kind: demo`
operation contains only the demo step; the existing SQL operation lease and
running-tenant constraint coordinate it with setup and tenant-admin samples.
The worker rechecks platform authority and tenant scope, pins current capacity,
and uses the same importer without replaying infrastructure or changing
readiness. Settings expose installed/operation metadata for the Tenant Details
action, including packages from guided setup and CLI conversion. A committed
package is not reseeded or republished.

For the CLI workflow, configure the selected tenant normally, seed metadata
first, then optionally convert it to real reports. Both stages require approved
database/workspace writes. Existing real users, reports, models and usage are
preserved. The package does not create Entra users or alter real membership/admin
roles. Guided infrastructure setup still buys capacity only through its separate
billing confirmation. The package itself never buys, resizes or assigns compute.
Guided demo import verifies its current active customer capacity against ARM
inside the configured resource group, even when automatic resume is disabled;
recording that binding does not enable automatic resume or authorize waking it.

### Metadata-only seed

The operator-only `demo-data` utility adds 15 fictional application users,
10 unpublished metadata-only reports, folder/report grants and 3,000 request
attempts per explicitly selected tenant, spread over 90 UTC days. Most attempts
have linked renders; others demonstrate failed/incomplete loads. Two reports
have no usage and one user is inactive. Names are prefixed `[DEMO]`. Synthetic
directory/object IDs do not create Entra accounts. Reports have no model/embed
URL and cannot open. No workspace API, real-user grant or administrator-role
change is involved. Counts and usage, including platform aggregates, include
these synthetic records; they must not be interpreted as genuine activity.

Build the server, use approved external configuration with the signed-in SQL
operator (not production managed identities), and preview before obtaining
database-write approval to apply:

```powershell
npm run build --workspace @pbi/server
$env:PBIEMBEDDED_CONFIG = '<absolute-external-configuration-path>'
$env:NODE_ENV = 'development'
node .\src\server\dist\demo-data.js --preview '<tenant-id-1>' '<tenant-id-2>'
node .\src\server\dist\demo-data.js --apply '<tenant-id-1>' '<tenant-id-2>'
```

IDs are deterministic and the original history anchor is recorded in
`app.Settings`. Repeating `--apply` verifies the original records and adds no
duplicates. A repeat also restores sync-deleted demo reports after validating
all their other fields. With separate deletion approval, use the same command with `--remove`
instead. Cleanup checks the manifest and original record contents and deletes
only the exact generated keys, not a name prefix or tenant-wide range. Changed
records, missing manifests with colliding IDs or dependent real records require
review rather than automatic repair/deletion. Operations are transactional
across the selected tenants and audited. Run `demo-data.test.ts` for generator
and lifecycle checks.

These retry/removal guarantees apply only before history extension or sample
conversion. Once `DemoUsage:v1:<tenant-id>` exists, the original seed's
`--preview`, `--apply` and `--remove`, and sample reconversion, reject the tenant.
Do not delete manifests or lifecycle markers to force a retry or cleanup; those
commands cannot safely remove the appended history.

The analytics mirror can lag after seeding. Workspace synchronization preserves
only the exact demo report/application and external IDs, bound to a valid manifest
for that workspace/root, while they remain unpublished metadata-only examples.
It does not exempt real reports merely because their names start with `[DEMO]`.
Older deployments without this safeguard mark fake reports deleted; upgrade
before restoring their flags. This tool is not an application startup seed or a
production workload generator. Guided full-package setup calls the same seeder.

### Real reports for synthetic telemetry

`demo-samples` is reused by opted-in guided setup and the separately approved
operator CLI, not an automatic deployment step. It imports six demo-scoped PBIX files into each selected
tenant workspace, without overwriting its existing Store Sales or other real
content.

#### Sample provenance and licensing

The reports were acquired from the
[`new-power-bi-service-samples` folder in Microsoft's `powerbi-desktop-samples` repository](https://github.com/microsoft/powerbi-desktop-samples/tree/main/new-power-bi-service-samples).
The package pins revision
[`bcc573acd49faeea262c1398e80a34e72d0f4679`](https://github.com/microsoft/powerbi-desktop-samples/tree/bcc573acd49faeea262c1398e80a34e72d0f4679/new-power-bi-service-samples),
not the moving `main` branch, and checks every PBIX against its SHA-256 value in
`demo-samples.ts`. Retain the accompanying
[MIT license and Microsoft copyright notice](../samples/demo/LICENSE)
when copying or distributing the sample files.

All six PBIX files and `LICENSE` are bundled in `samples\demo`. The importer
reads and checksum-verifies these **local copies**; there is no downloader or
GitHub access during workspace import. Changes to or removal of the upstream
repository do not affect the bundled files. The original onboarding asset at
`samples\Store Sales.pbix` is preserved separately.

All six files and `LICENSE` are included in the normal App Service ZIP under
`samples\demo`, outside the public frontend directory. For an approved Azure-side
operator run, pass that private asset directory to the importer.
Acquiring the samples requires no network access after checkout; importing still
requires Fabric/SQL/Key Vault connectivity and authorization.

#### Conversion and operation

| Original demo reports | Imported demo sample |
| --- | --- |
| Executive Overview; Customer Retention | Competitive Marketing Analysis |
| Revenue Trends | Store Sales |
| Sales Pipeline; Quarterly Planning | Revenue Opportunities |
| Financial Performance; Budget vs Actual | Corporate Spend |
| Legacy Scorecard (unused) | Employee Hiring and History |
| Operational Efficiency; Regional Performance | Regional Sales Sample |

The ten placeholders consolidate into six reports and six models. Historical
request/render IDs, timestamps, durations, statuses and synthetic actors remain
unchanged; references/names point to the actual imported reports. The hiring
sample retains an unused-report scenario. Synthetic users' report permissions
are combined across merged source reports, with model-authoring grants for the
synthetic editors. An explicit `--grant-admin-view` grants current real tenant
administrators view access to the demo folder only. Sample business data is
Microsoft's supplied data; the usage history is still fabricated.

```powershell
npm run build --workspace @pbi/server
$sampleAssets = (Resolve-Path -LiteralPath '.\samples\demo').Path
node .\src\server\dist\demo-samples.js --apply $sampleAssets '<tenant-id-1>' '<tenant-id-2>' --grant-admin-view
```

Run with the approved external configuration and SQL/Fabric/Key Vault identities.
Production tenant secrets must remain inside Azure; do not grant the local
operator vault access or copy secrets locally to run this command. An explicit
`--resume-capacity` permits resuming only the tenant's currently verified existing
capacity and starts billing; it never creates/resizes/reassigns compute.
Management capacity must also be active for configuration SQL. Resuming that
separate capacity requires separate billing approval; `--resume-capacity` is not
blanket permission to resume management compute.

Each import is journaled before upload; retries observe saved import IDs, never
silently replay unknown uploads or adopt colliding report names. A renewable
lease prevents concurrent package runs. Unsupported required model identity,
cross-workspace dependencies or incomplete metadata leave the imports unpublished.
Consolidation/publication is a SQL transaction, but workspace imports cannot be
rolled back by that transaction. Existing live grants on temporary report nodes
or live telemetry referencing placeholders stop consolidation for explicit review.
Live telemetry on newly imported report rows also stops consolidation. After
conversion, synchronization uses the real workspace inventory normally.
Once converted, the original metadata-only seeder refuses that tenant. Removal
of a real sample package requires separate workspace/database ownership review
and approval; the metadata-only `--remove` is not its cleanup command.

Unit tests and dry runs do not prove live identity grants, customer embedding or production readiness.
Real-browser validation must cover the actual SDK/UI contract when mocks cannot.
Use explicit authorization and the operations guide for production checks.

## High-risk implementation details

### Synthetic usage extension

`DemoUsage` exposes platform-only GET/POST at
`/api/admin/tenants/:id/demo/usage`. POST requires CSRF and exact
`{confirmWorkspaceId,confirmThroughDate,confirmDemoData:true}`; dates are the
server's current UTC date, not arbitrary client history ranges.
GET returns `{available,workspaceId,latestDay,today}`; POST returns
`{changed,from,through,days,requests,renders}`. A current history returns
`changed:false` with zero additions. A stale UTC-date confirmation is rejected;
refresh status instead of replaying an uncertain POST automatically.
The original `DemoData:v1` manifest and, for real samples, all six ownership
journals define eligible identities/bindings. A name prefix is not ownership.
Only deterministic fictional user IDs contribute to the last observed day;
real users' recent activity must not suppress a demo backfill.

The transaction rechecks the platform identity, protected workspace, active
setup, users, report/model bindings and current inherited permissions. The
generator reuses prior same-weekday demo patterns, skips future events and
preserves request/render links with tenant/date-namespaced IDs. The same
transaction saves history, a `DemoUsage:v1` lifecycle marker and an actor-bound
audit record. It never writes original history, users, content or grants.
The original metadata seeder/remover and package converter reject extended
histories rather than orphaning rows or reimporting samples.
There is no schema migration, Fabric write, background schedule or automatic
customer-capacity resume. Mirrored tenant insight/chat data can still lag.

### Tenant metadata agent

See [setup, source instructions, limits and API](tenant-data-agent.md).
Migration 7 stores deterministic effective-access snapshots and user/tenant-bound
conversations/messages. `agent-access.ts` uses canonical permission/embedding
helpers; unchanged access retains its snapshot version/time for replication.
`tenant-agent.ts` verifies the mirrored version as the tenant principal before
claiming a question. `fabric-agent.ts` uses the official MCP SDK, a server-pinned
streamable HTTP endpoint, discovered single question tool and Fabric token scope.
It never uses retired Assistants threads/runs or a shared managed identity.

POST accepts only `{conversationId,requestId,question}`. A successful retained
request is deduplicated; pending/failed requests are never resubmitted.
History is server-owned, not browser-supplied. Keep current-role checks,
principal/configuration pinning, response withholding after revocation, strict
CSRF and plain-text rendering when changing this flow. Tests use actual MCP SDK
handshakes over mocked HTTP; they do not prove live Fabric grants or publication.

The backend supplies one UTC reference and explicit rolling 7/30-day bounds to
ground relative dates; explicit dates in the question take precedence. Tests
cover year and leap-day boundaries with retained misleading history. This does
not make model answers deterministic: compare actual UTC windows and results to
tenant-principal SQL after changing either prompts or published guidance.

`scripts\Initialize-TenantAgent.ps1` uses supported staging/source APIs, not
hand-authored Warehouse definitions or retired Assistants APIs. Default operation
is staging only, `-Publish` is explicit, and `-VerifyOnly` makes no writes.
The accepted runtime is Preview. Read settings expose
`experimental.enableExperimentalFeatures`; checks require Boolean `true` in
staging before changes/publication and in the published configuration during
verification. Runtime selection remains a documented portal/SDK step, not a
guessed REST write. Mocks test Standard/missing/malformed values, staged/published
drift and a runtime reset during instruction updates.
`scripts\Test-Scripts.ps1` includes `Test-TenantAgent.ps1` and covers creation,
LROs, reruns, unexpected scope, publication, read-only verification and
uncertain-write journals with mocked Fabric responses. It also checks deployed
chat modules/MCP dependencies and preservation of configured agent pins.
These checks do not publish or test the agent in Azure. Operator commands and
the live two-tenant acceptance checks are in the agent runbook.

### Other boundaries

Detailed contracts live in architecture and administration rather than the
automatically loaded instructions. When touching these areas:

Verify current Microsoft documentation for identity/API support, licensing and
capacity behavior before depending on new capabilities. SQL and Fabric operations
do not share an atomic transaction; design idempotent reconciliation rather than
claiming cross-service rollback.

- **Embedding:** use named SDK Read/ReadWrite/All enums, not application ACL bits
  or `ReadWrite | Copy`. Validate with the real SDK validator. Standard full-URL
  `embed` waits for `rendered`; new `createReport` waits for `loaded`. Ignore
  disposed-instance events/authorization and preserve unsaved edits across Focus,
  token renewal and Save As. Never log token-bearing configuration.
- **Report shell:** retain compact combined chrome, no persistent footer, an
  anchored/collapsible Reports popover with bounded scrolling, Escape/outside-click
  dismissal, viewport containment, trigger focus and auto-close on permitted
  selection. Keep secondary actions under More. Focus is explicit/default-off,
  resizes the same iframe and resets when leaving reports. Do not add fixed canvas
  minimum heights or bypass unsaved-edit guards.
- **Identity/ACLs:** key users by immutable directory/object IDs. Exact UPN lookup
  is backend-only and authorized before Graph access; never accept mixed manual/
  lookup fields or ambiguous email aliases. Additional admin appointments do not
  grant content access. Navigation structure and user inheritance controls remain
  separate; hide the implicit root in tenant navigation selectors and use
  "Top level" for root placement.
- **Provisioning:** accepted work survives navigation. Heartbeats renew leases,
  never progress or terminal state; delegated tokens remain in memory. Sample
  retry rules include superseded failed setup and ambiguous uploads: read the
  full [sample contract](../ARCHITECTURE.md#optional-demo-sample-seeding) before
  changing them. Do not republish artifacts edited after completion. Tenant creation
  uses `POST /api/admin/tenants`; configuration/capacity assignment uses
  `POST /api/admin/tenants/:id/setup`. New capacity creation belongs to those
  checkpointed operations, not a separate standalone capacity-create endpoint.
- **Readiness:** checks inspect saved settings, not unsaved form drafts. Unknown
  diagnostics and generic 403s are not proof of a missing workspace role. Verify
  the actual tenant principal; targeted repairs inspect existing membership and
  observe accepted compute changes before rechecking, without write replay.
- **Capacity:** bulk selection uses current registered assignments, not cached
  recovery bindings. Target shared capacity once and stop submissions when audit
  storage fails. Saved auto-resume policy/revision in the external credential
  store overrides defaults; invalid/unreadable records fail closed.
- **SQL:** use Fabric-returned transactional connection metadata and pin IDs,
  not display names or the companion `SQLEndpoint`. Runtime needs Fabric item
  Read plus SQL schema DML. SQL SIDs use client IDs; Fabric roles use object IDs.
  Failed inventory listing must not be interpreted as deletion.
- **Usage:** `app.ReportRequests` stores attempts and `app.ReportRenders`
  completed initial renders; `app.Audit` remains operational audit. Preserve
  stable request context and atomic completion linkage. Unconfirmed is not failed.
  Counts zero-fill; missing averages remain gaps. Platform APIs must not expose
  user/report detail merely because the caller also has platform authority.

## Dependencies and generated assets

Commit the root and both workspace manifests plus the root `package-lock.json`.
Update the owning manifest and lockfile together. npm owns transitive dependencies;
do not copy/delete them manually. Never commit `node_modules` or `dist`.

| Scope | Packages |
| --- | --- |
| Backend identity/auth | `@azure/identity`, `@azure/keyvault-secrets`, `@azure/msal-node` |
| Backend HTTP/validation/SQL | `express`, `express-session`, `helmet`, `zod`, `mssql` |
| Backend Fabric data-agent transport | `@modelcontextprotocol/sdk` |
| Frontend | `react`, `react-dom`, `powerbi-client` |
| Tooling/testing | `typescript`, `tsx`, `vite`, `powerbi-models`, relevant `@types/*` |

Use manifests/lockfile for exact versions and `npm ls --depth=0` for installed
direct dependencies. Linux deployment packages are restored separately from local
Windows development dependencies; see operations.

Regenerate `docs\architecture.drawio`, `docs\architecture.svg`, and
`docs\architecture-deployment.svg` from `scripts\Export-Architecture.mjs`:

```powershell
node .\scripts\Export-Architecture.mjs
```

Keep diagrams accurate about current versus deferred components and retain icon
attribution. Do not manually change generated views independently.

## Keep knowledge durable

Use one canonical home per topic: README for setup, architecture for decisions/
contracts/scope, administration for human workflows, this guide for development,
operations for release/recovery. Update affected documents with the change.
Validate local links and distinguish implemented behavior from proposals.
Do not maintain duplicate session handoffs or historical success/test journals.

Configuration, secret files, deployment artifacts and cloud logs stay outside
the checkout, including ignored paths. Never include real tokens, credentials,
private keys, configuration exports or sensitive usage data in examples.
Review staged content before publication; no repository license or automated
secret-scanning pipeline is configured. Use an approved secret scanner before
publishing; absence of a configured pipeline is not a security guarantee.
Documentation work does not authorize deployment, infrastructure changes,
commit or push.
