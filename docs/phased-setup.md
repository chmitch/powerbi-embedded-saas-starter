# Phased Azure setup with both metadata chats

`scripts\Setup.ps1` coordinates a **new environment**. It is not a routine
redeployment tool and must not be pointed at an existing application's configuration
unless that file already contains this setup's checkpoint. Nothing is committed,
customer tenants are not seeded, and no customer capacity is purchased or resumed.

## Completion and validation boundary

This is the validated new-environment path for deploying the application with
both metadata chats. Live Azure/Fabric validation covered the permissions pause,
resuming interrupted steps, both published Preview agents, SQL isolation with
two actual tenant principals, and platform/tenant count answers compared with
principal-scoped SQL. Temporary tenant fixtures and their dedicated capacity
were removed after those checks.

Setup is complete only when all of these gates pass:

| Gate | Required proof |
| --- | --- |
| Database sharing and identities | Actual logical-database/endpoint ACLs, protected platform identity/workspace, and principal-scoped SQL grants/denials |
| Published agents | Preview runtime, logical SQLDatabase binding, approved available views/columns and reviewed guidance for both agents |
| Live answers | Platform and every existing tenant's verification counts match SQL; source snapshot and tenant bindings remain current |
| Serving application | Actual main-process environment contains both approved agent IDs, and readiness succeeds |
| Durable completion | `Deployment.ChatSetup.Phase` is `Complete`, `Steps.Complete` is saved and `PendingJob` is absent |

Use `-Phase Status` with the original configuration to check the saved phase.
Public `/health/live` and `/health/ready` must return HTTP 200 JSON with `live`
and `ready` respectively. Cloud settings alone, an SSH-shell environment or
successful Fabric publication do not prove serving-process uptake.

A fresh deployment with no tenants verifies the platform's empty inventory;
it cannot claim tenant-principal execution. The separate two-tenant validation
does not cause setup to seed tenants automatically. Runtime isolation checks
still apply on each tenant question.

These checks establish deployment and backend commissioning, not interactive
administrator sign-in, browser chat UX, report embedding or measured SDK warmup
performance. Authorized-browser preload/bootstrap validation remains outstanding;
see [embedding warmup](development.md#power-bi-embedding-warmup).

## Prerequisites and approval

Use the [normal Azure deployment prerequisites](../README.md#prerequisites):
PowerShell 7, Node 22/npm, an authenticated workforce Azure CLI account, approved
Azure/Entra/Fabric permissions and available management capacity quota.
The Azure-console helper additionally uses **Azure CLI's own Python interpreter**
with its `azure.cli` and `paramiko` modules. Windows packaged Azure CLI is detected
automatically; otherwise supply `-AzurePythonPath`. Nothing is installed globally
by setup. Core application deployment still has no Python runtime dependency.

The permission audit uses Fabric's **Preview Admin List Item Access Details API**.
Resume requires an already-authorized Fabric administrator account in the same
directory/subscription, in addition to the deployment/source-authoring rights.
Setup never grants a global administrator role to satisfy this requirement.
The person doing the database sharing only needs workspace Admin or Member.
This distinction is spelled out in the paused dialogue.

Fabric service-principal/embedding and required AI/cross-geo tenant settings,
licensing and consent remain administrator prerequisites. When service-principal
access is group-scoped, supply the existing `ServicePrincipalGroupId`; setup adds
the dedicated platform principal to that allowlist, **not** to the tenant SQL
reader group. Later tenant onboarding adds tenant principals to the appropriate
groups automatically.

## Start and pause

```powershell
az login --tenant '<directory-id>'
az account set --subscription '<subscription-id>'
$setup = @{
    NamePrefix = 'demoweb'
    ConfigurationPath = Join-Path $env:LOCALAPPDATA 'PBIEmbeddedAOD\demoweb-pbiembedded\configuration.json'
    PublishAgents = $true
    NonInteractive = $true
}
# Add ServicePrincipalGroupId when required by existing Fabric tenant settings.

.\scripts\Setup.ps1 @setup -Phase Prepare -WhatIf
# Only after approving resource costs, grants and both agent publications:
.\scripts\Setup.ps1 @setup -Phase Prepare -GrantGraphPermissions -GrantAdminConsent -Confirm:$false
```

Prepare builds/tests/deploys the baseline application with chat disabled,
initializes tenant analytics resources, creates the separate platform application,
principal, single-member group and protected workspace, and installs non-secret
resource pins. Both workspaces reuse the management capacity.
It then saves `Deployment.ChatSetup.Phase = AwaitPermissions` outside the checkout.

`-NonInteractive` prints the complete permission instructions and returns
**paused, not complete**. Without it, setup asks for `VERIFY`; Enter or any other
response leaves setup paused. Closing the terminal is safe.

The dialogue includes:

- Exact environment, directory/subscription, database/workspace names and IDs,
  direct links, and both reader-group names and object IDs.
- Who can perform the sharing, how to identify the **logical SQL Database**
  rather than its analytics endpoint, and **Share > Grant** instructions.
- Every additional checkbox to leave **unchecked**: SQL database data, analytics
  endpoint data, Spark/OneLake and semantic-model Build.
- An explicit **Read only** confirmation in **Manage permissions**.
  No management-workspace roles, broad SQL roles, or tenant membership in the
  platform group.
- Permission propagation expectations, other administrator prerequisites, and
  the exact quoted resume command.

Read supplies connection permission only. SQL grants/denials and tenant RLS
remain the data-access boundary. The logical database share also covers its SQL
analytics endpoint; resume audits both items independently.

## Resume and finish

From the repository root, with the same configuration:

```powershell
.\scripts\Setup.ps1 -Phase Status -ConfigurationPath $setup.ConfigurationPath
.\scripts\Setup.ps1 -Phase Resume -ConfigurationPath $setup.ConfigurationPath -Confirm:$false
```

Resume does **not** trust `VERIFY` or the saved checkpoint as proof of access.
It checks both actual item ACLs for exactly Read and no additional permissions,
rechecks the protected platform identity/workspace, installs maintained SQL
security, and initializes the platform credential directly inside Azure Key Vault.
No production secret reaches the local deployer.

An owned, loopback-only, ARM-authenticated Azure CLI tunnel runs fixed commands
in the application container. It is bounded and cleaned up by the helper.
Real platform and existing tenant principals must pass SQL isolation/denial
checks. Mirroring or permission lag keeps setup incomplete; it does not cause
automatic grants, capacity resume or a Standard-runtime fallback.

With explicit `-PublishAgents` approval, setup sets Preview through the documented
saved-definition workflow, preserving other definition parts, then invokes the
maintained source/guidance/publication scripts for both agents. It compares live
aggregate count answers with principal-scoped SQL before enabling the two
application settings. Finally it verifies that the serving process loaded both
agent IDs and that readiness passes.

Without publication approval, resume stops at `ReadyToPublish` with both chat
pins still disabled. Authorize publication explicitly with:

```powershell
.\scripts\Setup.ps1 -Phase Resume -ConfigurationPath $setup.ConfigurationPath -PublishAgents -Confirm:$false
```

A clean environment has no tenant principals to test. Setup reports that
limitation rather than creating fake users, tenant data or customer resources.
Tenant onboarding creates the first principal/group membership/RLS mapping;
the runtime still verifies real tenant isolation before each chat question.
Normal new-tenant onboarding requires no further database sharing or shared-agent
publication. Credential rotation and later policy/schema changes remain lifecycle
operations, not part of this initial setup.

## Recovery

The external checkpoint records completed phases and explicit publication approval.
Prepare also pins the original location, capacity SKU, App Service SKU and
service-principal allowlist choice. Rerun Prepare with those same options;
changing them is rejected rather than relocating, resizing or changing the allowlist.
A per-configuration lock prevents concurrent setup coordinators.
Status reports the actual active phase and its start time: SQL security,
credential initialization, principal verification, tenant/platform publication,
live answers, enablement or serving-process verification. A failed sharing audit
returns to `AwaitPermissions` and prints the full instructions again.

Authenticated setup requests reuse short-lived tokens only in memory, partitioned
by Azure CLI profile, cloud, account identity, directory, subscription and audience.
Tokens refresh within five minutes of expiry; an unreadable/unknown profile
disables caching, and HTTP 401 invalidates cached credentials without replaying
a mutation. Tokens are never saved in checkpoints.
Cloud chat settings are written only when their actual values differ from the
approved pins. Resuming final verification therefore does not restart the app
again merely by reapplying identical settings. Serving-process pin/readiness
checks get one bounded read-only recheck after 30 seconds; no settings or
questions are replayed by that recheck.

Agent discovery reports request/object counts and elapsed time. All three full
source-selection passes remain; case-sensitive indexing reduces repeated CPU
work without omitting objects, columns, selection or publication checks.
Fabric long-running operations also report their action, status, poll count and
elapsed time on status changes and every sixth poll. These heartbeats are saved
in the pending journal so Status can show the last confirmed check. No completion
percentage or ETA is invented, and logging does not resubmit an operation.
Completed resource creates are reused only through pinned IDs. Unpinned matching
names and uncertain outcomes require inspection, not adoption or duplicate creates.

`PendingChatSetupOperation`, the two existing agent-operation journals and
`ChatSetup.PendingJob` must be retained. For a resource create, inspect the
recorded service/path/operation ID and save its confirmed ID before clearing the
journal. For a pending credential-initialization job, inspect Azure-side
application/Key Vault state without exporting the credential. For an uncertain
answer job, inspect the outcome before explicitly clearing the pending job and
submitting new verification questions. Setup never automatically replays those
writes/questions. Read-only `Verify`/`Enabled` checks can safely be retried.
Azure job failures retain a fixed check stage and safe error code in
`LastJobFailure`, also displayed by Status. Invalid answer JSON, invalid count
shape, SQL count mismatches and snapshot changes have distinct codes.
Verification accepts a complete JSON count, optionally fenced, followed only by
the observed Fabric `File(s) ...csv were generated as a result of the query.`
notice. It does not extract numbers from prose or accept unknown trailing text.
The count must still exactly match principal-scoped SQL.

Before each verification question, setup records a pending diagnostic under
`/home/data/chat-setup-diagnostics` in the App Service container, outside the
served application directory. The directory is owner-only (0700) and records
are owner-only (0600). Replies are captured there with credential values
redacted; raw exception messages are not captured. Normal job output and
checkpoints contain only safe codes and diagnostic IDs, not reply bodies.
Only an authorized Azure console operator can retrieve a record:

```powershell
& '<Azure CLI Python path>' .\scripts\Invoke-ChatSetupJob.py `
  --configuration '<configuration path>' --job Diagnostic --diagnostic-id '<saved diagnostic ID>'
```

Retrieval submits no question and changes no checkpoint. Treat retrieved replies
as restricted diagnostic data, not public logs. Named JSON records older than
seven days are removed when a subsequent verification question starts.
Azure checks read the management capacity state first. A paused capacity reports
`ManagementCapacityPaused` without resuming compute or submitting a question.
Azure tunnel startup failures report a distinct safe code and
`remoteJobStarted: false`, rather than suggesting an agent answer failed.
`Verify` performs one bounded recheck after 30 seconds for a confirmed `ELOGIN`
or `PlatformSnapshotPending` response. Persistent failures remain journaled;
credential initialization, questions and other failures are never automatically
replayed, and no permissions are changed to make verification pass.

If the snapshot or tenant bindings change after a completed answer check, setup
stops rather than using stale proof. Review the change and deliberately remove
the completed `Answers` step before authorizing fresh verification. Preserve the
previous result as diagnostic evidence; do not clear an uncertain pending answer
job merely to force a new submission.

Once `Complete` is saved, running the entry point again reports completion without
redeploying infrastructure, republishing agents or submitting more questions.
Use the [application-only runbook](operations.md#application-only-zip-update) for
later code releases.
