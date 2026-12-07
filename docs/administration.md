# Platform and tenant administration

The **platform admin runs the hosting environment and onboards tenants**.
The **tenant admin runs the user and content experience inside one tenant**.
These are application roles, not Entra directory roles or automatic Fabric/Azure
permissions. This guide explains tenant provisioning, administrator appointments,
and day-to-day user, permission and content workflows.

[Setup and deployment](../README.md#setup) |
[Architecture and authorization](../ARCHITECTURE.md#tenant-isolation-and-authorization) |
[Application updates and operating recovery](operations.md)

## Who owns what?

| Responsibility | Platform admin | Tenant admin |
| --- | --- | --- |
| Create a tenant or adopt an existing workspace | Yes | No |
| Create/select customer capacity and assign workspaces | Yes | No |
| Resize, pause, resume or delete customer capacity | Yes, subject to safeguards | No |
| Pause/resume all assigned customer capacities | Yes, with explicit scope confirmation and per-capacity results | No |
| Provision the tenant embedding identity and workspace access | Yes, through the backend setup flow | No |
| Appoint/replace primary admin or revoke any admin | Yes | No |
| Appoint additional tenant administrators | Yes | Yes, already registered own-tenant users only |
| Register ordinary users and set their application permissions | Not through platform status alone | Yes, for their own tenant |
| Synchronize, review and publish tenant content | Not through platform status alone | Yes, for their own tenant |
| Add the fixed bundled sample report/model | Optional during new-tenant creation | Yes, later in their ready tenant |
| Manage folders, report labels and inherited access | Not through platform status alone | Yes, for their own tenant |
| View/edit/create/copy reports | Requires explicit tenant membership and item/model permissions | Requires item/model permissions, not just the admin role |
| Change global Fabric settings, directory policy or Azure quota | Not granted by this application role | Not granted by this application role |

A platform-only administrator can have no tenant membership. A person holding
both roles uses separate **Platform admin** and **Tenant admin** views and still
belongs to at most one application tenant. Platform status never provides a
portal shortcut into another tenant's reports.

The dedicated management workspace/F2 hosts application SQL, not customer reports.
It is protected from adoption, customer assignment and in-app capacity mutation.
The optional automatic-resume policy is a narrow, explicitly enabled exception.
Customer workspaces remain separate even when they share customer capacity.

## Platform administration screens

| Screen | Purpose |
| --- | --- |
| **Fleet Management** | Default overview of all tenants, configuration status, associated capacities and compute states; quick pause/resume, bulk controls, automatic-resume policy, and expandable resource inventory |
| **Tenant Details** | Edit one tenant's name/capacity/primary admin; manage administrators; see workspace, service-principal and application IDs; review or explicitly refresh configuration checks |
| **Add Tenant** | Guided new-tenant provisioning with initial admin, capacity/billing choice and optional sample; existing-workspace adoption is an expandable alternative |

Open details from a tenant name or **Open details** in the fleet. Platform
navigation returns to the fleet or starts Add Tenant without mixing lifecycle
forms into the overview. Tenant details use a bookmarkable
`#platform/tenants/<tenant-id>` URL; normal browser back/forward works.
Creating/adopting a tenant opens its details, where setup progress remains
available. Leaving that screen does not cancel an accepted setup operation.
These views do not expose tenant content or change platform authorization.

### Repair failed tenant configuration checks

In **Tenant Details**, select **Check configuration** to inspect saved settings.
Failed or unknown findings provide targeted controls:

| Finding | Available repair |
| --- | --- |
| Capacity assignment/state | Resume a verified paused/suspended customer capacity; select another active capacity or prepare a new replacement in the existing setup form |
| Runtime access | Restore the configured service principal's workspace Admin role, adding missing membership or updating an existing role |
| Missing/inaccessible workspace or identity | Review the guided setup and its saved progress/retry controls; reconcile unknown resource-creation outcomes before continuing |

Resume requires confirmation of billing and shared impact, resolves the tenant's
current capacity server-side, and is available independently of automatic resume.
Management, unverified and out-of-scope resources cannot be resumed here.
The browser observes an accepted resume until compute is Active, then refreshes
readiness; a timeout or failure requires inspection, not automatic resubmission.
All workspaces sharing the capacity are affected, including unregistered ones.

Replacement controls only prepare/focus the setup form. Review its values and
select **Save and verify settings** to submit. New compute requires explicit
billing approval; the old capacity is not deleted. Unsaved name/admin fields
survive repair and readiness refreshes. Running setup blocks repair writes, and
ambiguous setup outcomes retain their manual-recovery safeguards.

Access repair requires confirmation of the saved workspace and principal, uses
the signed-in operator's delegated permissions, and rechecks actual runtime access.
An already-correct Admin role is not rewritten. Permissions may take time to
propagate. A generic 403 does **not** prove missing workspace access: expired
credentials, embedding-group restrictions, Fabric tenant settings, or insufficient
operator permissions still require the appropriate external administrator.
These controls do not recreate identities, rotate secrets, change global Fabric
policy, or grant human users application content permissions.

## Platform admin: provision a new tenant

### Decisions the administrator makes

In **Platform admin > Add Tenant**, supply:

1. **Tenant / workspace name:** the tenant-facing name used for the tenant and its workspace.
2. **Primary administrator:** an existing user's exact Entra sign-in UPN in the
   configured directory, not an email alias. The backend resolves the immutable
   directory object ID and checks membership before starting resource creation.
3. **Capacity:** choose an active existing customer capacity, including one
   already shared with other tenants, or select a new size and explicitly
   acknowledge its billing.
4. **Sample data (optional, defaults to None):** choose the single Store Sales
   report/model or the **Full demo package**, never both. The full package
   imports/publishes six Microsoft reports and models, adds 15 fictional
   application users, a secured navigation hierarchy and grants, and 3,000
   synthetic requests over 90 days with linked render timings aligned to those
   real reports. Fictional users cannot sign in and have no administrative roles.
   History appears in usage insights but is not genuine activity, Fabric capacity
   consumption or billing. Full-demo capacity must be active and verifiable in
   the configured Azure resource group. No arbitrary PBIX upload is exposed.

Select **Provision tenant**. The platform admin does not manually assemble the
service principal, secret and workspace; the backend performs those steps.
The application role does not grant missing upstream permissions: the operator
still needs the relevant delegated workspace/assignment rights, and deployment's
provisioning identity needs its configured Graph/ARM/credential-store grants.
Required Fabric service-principal/embedding settings must already be enabled.

### What the backend creates, in order

Identity preparation precedes capacity/workspace creation in the current flow.

| Step | Backend action | Result |
| --- | --- | --- |
| 1. Register the setup request | Validate platform authority, administrator identity/membership and capacity choice; transactionally create the pending tenant, navigation root and idempotent SQL operation | A manageable pending tenant and durable progress record, not a ready report experience |
| 2. Prepare the tenant identity | Create/reuse an Entra app registration and service principal, store its generated credential in Key Vault in production, and add configured embedding-group membership | A dedicated non-human identity for this tenant; credentials never reach the browser |
| 3. Prepare capacity | Reuse the selected active customer capacity, or create a billable capacity in the configured region/resource group and wait for ARM/Fabric availability | An eligible customer compute destination; management F2 is excluded |
| 4. Create the workspace | Create the Fabric/Power BI workspace and persist its exclusive tenant mapping | One assigned workspace for this application tenant |
| 5. Grant runtime access | Give the configured tenant service principal workspace **Admin** access | The backend can perform supported embedding/authoring operations as that tenant identity |
| 6. Assign compute | Assign the workspace to the chosen capacity and wait for observed assignment | The workspace uses that compute; other tenants' assignments are not removed |
| 7. Appoint the tenant admin | Register/attach the selected human identity, set its tenant-admin flag and primary-admin metadata, and grant the new tenant's initial permission defaults | A person responsible for administering the tenant in this application |
| 8. Verify runtime readiness | Verify the workspace/name/capacity and access with the actual tenant embedding principal | Runtime access established before optional sample import |
| 9. Install selected samples, if any | Single sample: import `samples\Store Sales.pbix`. Full package: seed fictional users/history, import the six checksum-verified `samples\demo` PBIXs with the tenant principal, then transactionally bind history, grants and navigation to the real reports/models | Only selected sample artifacts are published; full-package progress names each import, and saved import journals prevent duplicate uploads |
| 10. Configure analytics, if enabled | Bind the existing principal to this tenant, add analytics-reader group membership and confirm Contributor in the isolated agent workspace | Analytics access grants; real endpoint isolation verification is still required |

The human tenant administrator and the tenant service principal are **different
identities**. Step 5 grants the service principal a Fabric workspace role; step 7
grants the human an application role. Appointing the human does not automatically
make them a Fabric workspace Admin, Azure capacity admin or Entra administrator.
An empty ready tenant is valid when **None** is selected. With the single sample,
the new tenant's initial admin can view/edit it through their full root defaults.
The full package has an inheritance-breaking demo folder: the initial admin
receives an explicit **View** grant there and can manage its permissions.
Other real users still need membership and grants; seeding does not give
platform-only admins tenant content access. The setup form's sample choices
apply only when creating a tenant; existing tenants use the separate action below.

Samples are preflighted before any tenant/resource creation. Full imports can
take several minutes; reopen **Tenant Details** to observe progress or explicitly
retry unfinished steps as the original operator. Retries reuse manifests and
saved import IDs; unknown upload outcomes require workspace/journal reconciliation,
not another upload. A completed full package is recognized by **Add sample
report**, so it does not add another Store Sales copy. Later administrator edits
are not republished or overwritten when final setup checkpointing is retried.
Partial workspace imports and synthetic metadata are preserved on failure;
removal needs explicit ownership review, not a setup rollback.

### Install the full demo package into an existing tenant

Open **Platform admin > Tenant Details > Demo sample package**. For a ready
tenant with an existing workspace and embedding identity, select the confirmation
checkbox and **Install full demo package**. The server verifies the confirmed
workspace and current active customer capacity; no new workspace, principal,
capacity, administrator appointment or analytics setup is performed.
Unsaved configuration edits are not submitted by this action.

The package adds its six reports/models, 15 fictional users, navigation/grants
and synthetic history beside existing non-demo data. It does not merge an
existing ordinary Store Sales report into the demo package or rewrite that
report's real usage. Current tenant administrators receive View on the demo
folder; the platform operator receives no tenant membership or content grants.
Package ownership conflicts or manually changed demo records require review
instead of automatic adoption, overwriting or reseeding.

The existing progress panel shows the installation and per-report progress.
**View demo package progress** reopens its saved operation. Only the original
operator, still a platform administrator, can retry unfinished work; retries
recheck the pinned workspace/capacity. Existing reports remain available and a
failed demo installation does not change tenant readiness.
An installed package is clearly identified and cannot be installed twice,
including packages installed during initial provisioning or by the operator CLI.
Concurrent setup/sample work must finish first. No capacity is resumed by this
action, and publication does not grant platform-only report access.

### Keep demonstration usage current

For a tenant with the full demo package or the operator-seeded metadata demo,
open **Platform admin > Tenant Details > Refresh synthetic demo usage**.
The panel shows the last observed synthetic-usage day and today's UTC date.
Confirm the synthetic-data notice, then choose **Extend demo usage through today**.
Tenants without seeded synthetic history, including those with only the single
Store Sales sample, do not have this action.

The action starts the day after the last synthetic day, not the last real user's
visit. It copies the demo's historical weekday/weekend activity pattern onto
new dates, using existing fictional users and their currently permitted demo
reports. Requests, failures, unconfirmed attempts, render durations and linked
renders remain synthetic. Unused demo reports and inactive users remain unused.
Today is partial; no timestamps later than the confirmed action time are added.
Already-observed days are not filled again, including a partial current day.
Early in the UTC day, there may be no eligible activity to add yet.

The result reports added requests, linked renders and UTC days. Refresh the
relevant Insights view to see the new history in rolling **last X days** windows.
Tenant Insights and metadata chat use mirrored data and can lag behind the
transactional database. These counts include fabricated activity; they are not
evidence of actual report use, Fabric consumption or billing.

This is a platform-admin-only, confirmed metadata write. It does not import or
republish reports, change users/permissions, rewrite real or existing usage,
or resume customer capacity. Management SQL must be available; the application's
separately approved foreground management-capacity recovery policy still applies.
Concurrent runs serialize, insert history and audit in one transaction, and a
repeat run is a no-op once history reaches today. On a timeout, refresh the
displayed latest date before retrying; do not assume the write failed.

Missing/changed demo identities, report bindings, protected workspaces or an
active setup operation prevent extension rather than recreating resources.
After extending history, the original metadata seed/preview/remove and sample
conversion commands stop for operator review to avoid orphaning that added
history. Install the real sample package before extending a metadata-only demo
when conversion is desired. Cleanup requires separate ownership review and
approval; there is no undo button for appended usage. No automatic refresh
schedule is installed.

### Appointing and changing tenant administrators

Platform administrators use Tenant Details for these appointments:

- The initial admin is selected during guided creation. For a **new tenant**,
  this user receives all seven current root permission flags, in addition to
  tenant-admin status. Publication, inheritance breaks and model security still
  apply; this is not an authorization bypass.
- **Additional tenant administrators** accepts an exact UPN or manual
  object-ID/display-name pair. It can promote an existing member of that tenant
  or attach an unassigned platform-only admin, but rejects a user already bound
  to another tenant. New additional admins receive no automatic report grants;
  existing permissions are preserved.
- Replacing the **primary** admin in tenant settings requires confirmation.
  The former primary loses only tenant-admin status; their membership/content
  permissions and other administrators remain unchanged. The new primary does
  not automatically inherit the old primary's report grants or receive the
  new-tenant initial full-permission grant.
- Revoking an administrator role likewise preserves membership and content
  permissions. It is not complete offboarding or removal of report access.

The same user cannot be assigned across multiple application tenants. Creating a
second tenant is not an implicit user-transfer operation. Additional-admin manual
ID entry is available when directory lookup is unavailable; guided new-tenant
creation itself requires the administrator UPN.

An existing tenant administrator can also open **Tenant users** and select
**Appoint administrator** for a user already registered in that same tenant.
Confirmation grants tenant administration, not report/model permissions, platform
status or a primary-admin replacement. Primary replacement and revocation remain
platform operations. The backend reloads the actor's current role and tenant
on each request and rechecks the appointment inside its transaction.
Changing human administrators does not change the tenant service principal,
its group memberships or the SQL RLS policy.

### Existing tenants, failures and handoff

**Tenant Details** settings reuse the workspace and service principal; renaming or
changing capacity does not recreate content or reset ACLs. Existing-workspace
adoption is a separate, explicit path requiring verifiable operator workspace
Admin access. Adoption does not automatically grant application membership,
publish existing reports, or repair all missing runtime/capacity configuration.

The progress display records each step. Failures preserve resources/checkpoints;
use **Retry unfinished steps** as the original operator. After an interrupted
process, allow up to 90 seconds for its worker lease to expire. Unknown app/
workspace creation outcomes require manual reconciliation, not blind recreation.
Failed/new capacity can continue billing; there is no automatic cloud rollback.

Initial sample seeding is available on **Add Tenant**, not the existing-tenant
configuration form or adoption. Existing Tenant Details has the separate
**Install full demo package** action; a tenant admin can also add the single
sample later from their own console. Saved import IDs are reused after import polling or
metadata failures. If upload acceptance is unknown without a saved import ID, or
Power BI marks the import failed, reconcile that tenant's workspace/import
history manually; automatic duplicate upload, overwrite and cleanup are blocked.

At handoff, the tenant admin should know the tenant/workspace identity, that they
have been assigned the application role, and whether content still needs loading.
**Tenant ready does not imply customer content has been loaded or user grants
have been assigned.** The selected bundled sample is imported and published
before setup completes; otherwise content onboarding remains a tenant-admin task.

### Operate customer capacities

Open **Platform admin > Fleet Management**. The page
automatically loads customer ARM resources and verifies tenant associations
against current workspace assignments. Each tenant row shows its capacity,
configuration status and pause/resume actions; shared capacity rows identify the
other tenants affected. Tenants without a workspace or verified managed capacity
are still listed. Provision new capacity through Add Tenant, or assign a
different capacity in Tenant Details. The expandable resource inventory contains
resize/delete controls, including unassigned resources. Resizing changes compute,
not workspace ownership, content or grants.

| Control | Effect |
| --- | --- |
| **Pause** | Suspend that resource's compute; reports in every assigned workspace become unavailable |
| **Resume** | Start paused/suspended compute and restart billing |
| **Resize** | Change the resource's F SKU after confirmation of availability/billing impact |
| **Pause all tenant capacities / Resume all tenant capacities** | Submit confirmed requests to each distinct assigned customer capacity in the configured Azure subscription/resource group |
| **Delete** | Delete the resource only after registered tenant workspaces have been moved; unmanaged consumers still need manual review |

Bulk operations never target management compute or unassigned capacities.
Tenants using known capacities outside the configured resource group are shown
as excluded. If any registered workspace or Fabric-to-ARM mapping cannot be
verified, bulk actions are disabled until access/mapping issues are resolved.
Individual ARM controls remain available when tenant discovery is unavailable;
review all workspace consumers before using them.
The operator needs Power BI discovery rights; the provisioning identity needs
ARM capacity-management rights. Application platform status does not grant either.

Confirm the displayed distinct capacity names and affected tenant list. Shared
capacity is changed once, even when several tenants use it. The backend
revalidates assignments before each request, skips resources already in the
requested state, and continues after individual failures. Transitional, failed
or unsupported resource states block changes. There is no atomic rollback:
some capacities may change while others fail. An unavailable SQL audit store
stops further requests rather than allowing unaudited changes.

The results distinguish **accepted/waiting**, **succeeded**, **skipped**,
**failed** and **unconfirmed**. The browser polls Azure every five seconds for
up to 15 minutes; accepted does not mean completed. Closing the page stops
observation, not already submitted Azure work. Bulk submission runs in the
current backend request, not a durable queue; process interruption or an
unavailable response can leave a partially submitted batch. Refresh capacity
states and inspect Azure before explicitly retrying; writes are never
automatically replayed.

All assigned workspaces are affected, including consumers not registered in
this portal. Pausing is not a persistent billing prohibition: enabled
`AutoResumeCapacities` can wake a tenant capacity on later authorized report
access. Storage/other charges can continue while compute is paused.
The dedicated management capacity remains protected from these controls.

### Configure automatic capacity resume

**Platform admin > Fleet Management > Automatic capacity resume** displays
the effective **Enabled/Disabled** status and whether it comes from deployment
configuration or a saved platform policy. A disabled setting displays an opt-in
prompt; select **Enable automatic resume** and confirm the billing implications.
**Disable automatic resume** prevents future automatic starts, but does not pause
compute or cancel already submitted resumes. Only platform admins can change
this global application policy; it is not a native Fabric capacity property.

The policy covers both management database recovery on relevant foreground
connection/read failures and tenant report recovery after authorization and
assignment revalidation. Reachable anonymous sign-in/session requests can restart
management F2 billing. It does not grant content access, wake every tenant, run a
schedule, or permit health/background requests to wake compute.

Changes take effect in the current process after confirmed persistence, without
restarting the web app. They are stored under `capacity-auto-resume-policy` in the
application's existing Key Vault, or its external development credential file,
and override the initial `AutoResumeCapacities` configuration. The runtime reads
the policy before SQL access and refreshes it on foreground requests at most
once per minute; **Refresh setting** forces a read. Missing policy uses the
deployment default. Unreadable, invalid, disabled or expired policy records fail
closed: automatic resume is disabled, and the UI reports the verification issue.
The existing runtime reader/provisioning writer identities enforce store access;
no App Service settings-write permission is added.

Policy changes require application sign-in, platform authority, CSRF protection,
current revision confirmation, and audit intent/completion. If the setting was
disabled and management compute is already paused, this SQL-backed console may
be unreachable. An Azure operator must resume management compute, or enable the
deployment default when no saved policy overrides it. Do not assume changing
an environment flag overrides an explicitly saved disabled policy. Unknown save
outcomes require a refresh before a deliberate retry, not automatic replay.

## Tenant admin: run the tenant experience

### Report usage history

The backend records completed **initial renders** for each existing report
open/reload, including viewing, editing and copy sessions, in the management SQL
table `app.ReportRenders`. Each row identifies the tenant, application user and
directory identity, registered report and Power BI report/workspace IDs, name
snapshots, mode, UTC request timestamp and total elapsed milliseconds.
Elapsed time includes token generation and capacity startup, ending at the first
SDK `rendered` event. Token refreshes, subsequent page/filter renders and the
unsaved new-report editor's `loaded` event are not additional report views.

Client request/completion times are distinguishable from server request receipt
and database ingestion times. These client-reported metrics are useful for
diagnostics, not billing or proof that a human actually read the report.
Failed delivery, abandoned loads or expired sessions can omit records; tracking
warnings do not prevent consuming the report. Retention/export policy must be
chosen before using identity history at production scale.

Open **Platform admin > Insights** for total tenants/users/hosted reports,
per-tenant bar charts and daily render line charts. Select a tenant in a bar
chart or the daily-view selector to focus its daily usage. Platform insights never expose
individual user or report usage details.

Open **Tenant admin > Insights** for your tenant's user/report totals and daily
completed renders. Choose a report for renders by UTC day/hour and daily average
total render duration as line charts. Choose a user for a most-used-report bar
chart and paginated request-history table. All other insights use charts rather
than tables. Point to a line chart or use its keyboard-accessible slider to inspect
exact values. Days without duration measurements appear as gaps, not zeros.
Usage visibility does not grant report access. Dual-role users
must use Tenant Admin for their own tenant's details; platform authority alone
cannot access them.

These are native application pages; they do not start tenant capacity or embed
reports. Platform aggregates read transactional management SQL. Tenant details
use your tenant's service principal on the SQL analytics endpoint, where database
RLS restricts rows. Mirrored inventory and telemetry can lag recent changes.
Analytics must be configured and available; failures never fall back to shared
transactional queries. The management database must also remain available for
sign-in and authorization. The default is the last week (7 days). **Time range** also offers
rolling month (30 days), quarter (90 days), year (365 days), or **Custom range**.
Presets end today in UTC and update immediately; use **Apply / refresh** to apply
custom dates or refresh a preset. Custom ranges accept up to 366 inclusive UTC
days. User/report counts reflect current metadata, including unpublished
nondeleted reports. The platform's total users also includes platform-only users.
These are usage metrics, not Fabric CU consumption or Azure billing.

Use **Metadata chat** at the bottom right of Tenant Insights to open the
right-side chat panel after an operator has
[configured the Fabric Data Agent](tenant-data-agent.md).
Ask about report usage, users, timestamped effective report access or performance.
It does not query report business data or follow the chart date filter: put dates
in the question. Examples fill the draft but never submit automatically.
AI answers can be incorrect; access snapshots do not verify live cloud availability.
For relative questions the backend supplies UTC rolling-week/7-day and 30-day
bounds; explicit dates take precedence. Check the returned window as well as
counts. Failed-request answers count status `Failed`, not unconfirmed attempts;
raw exception messages/stack traces are not exposed to the agent.
Use **New chat / clear history** to delete your current server-side conversation.
Chats expire after eight hours; subsequent activity purges expired records.
Closing the panel with its close button, Escape or the backdrop keeps the draft
and conversation, including pending answers. Leaving Insights starts a new chat.
Do not enter secrets. Failed requests are not
automatically replayed. Platform administration alone grants no **tenant** chat access.

The same drawer is available in **Platform admin > Insights** after separate
[platform agent setup](platform-data-agent.md). Ask about tenant fleet metadata,
tenant-level usage/failures or aggregate render performance. A dedicated service
principal queries aggregate-only views; platform administrators do not need
personal Fabric agent access. No user/report identities, memberships, report
business data, live capacity status or administrative actions are available.
Dates use daily UTC buckets (today can be partial), up to 366 inclusive dates;
last week means seven inclusive dates, unlike tenant chat's exact rolling window.
The returned label is **Aggregate metadata snapshot**. Put dates in the question;
the chart filter is independent. Clearing, eight-hour expiry, draft preservation
and uncertain-request behavior match tenant chat, with isolated histories.

Migration 5 adds `app.ReportRequests`. Initial requests for known reports are
recorded before embed authorization, including failed requests. The request
history distinguishes completed renders, backend embed failures and unconfirmed
attempts. Unconfirmed does not prove a load failed: it can mean still loading,
abandoned, client-failed or undelivered completion telemetry. Token renewals and
in-session Save As authorizations are not new initial requests.
Tracking cannot capture requests that never reach the authenticated server,
unknown/foreign reports, or storage failures. Earlier history includes only
completed renders; failed/abandoned loads cannot be reconstructed retroactively.
Selectors include historical users/reports and display at most 500 entries;
historical names may differ from current names. The user bar chart displays up to
500 most-used reports. History is 50 rows per page, up to 1,001 pages per selected
range; narrow the range for very high-volume users.

### Add users

Open **Tenant admin > Tenant users** and register an existing directory user by
exact Entra UPN, or use the manual object-ID/display-name alternative.
Choose the user's root/default permissions as part of registration.

This adds an **application membership**, not a new Entra account, guest invitation
or Fabric workspace user. The user must already exist in the configured directory
and cannot be registered into a second tenant. Membership alone does not grant
report access beyond the explicitly assigned defaults.
Tenant admins may appoint registered own-tenant users as additional admins.
They cannot change platform-admin flags, replace the primary admin or revoke admins.

### Grant user permissions

Set tenant-wide root defaults in **Tenant users**. Use **Folder and report access**
for grants on a specific folder/report, and choose whether a navigation node
inherits ancestor/default grants. All choices stay within the current tenant.

| User task | Required application access |
| --- | --- |
| View a report | `ViewReport` on that published report, with supported model dependencies |
| Edit an existing report | `ViewReport` + `EditReport` on the report, plus `UseSemanticModelForAuthoring` on its published model |
| Create a report | Root `CreateReport` plus `UseSemanticModelForAuthoring` on the selected published model |
| Save As / copy | Source view/edit/copy permissions, root `CreateReport`, and authoring permission on the published model |
| Rename a report's navigation label as an end user | Effective `ManageNavigation` on that report; its Fabric artifact name is unchanged |

For selective access, start with no broad root permissions, then grant
`ViewReport` on the intended folder/report. Granting zero bits on a child does
**not** deny an inherited grant; use an inheritance break to stop ancestor/root
permissions. Parent/folder changes can therefore change access.

There are no configurable role bundles or explicit-deny rules yet. Permissions
control the action as well as visibility: hiding a navigation link alone is not
security. Changes are checked on future token issuance/renewal; already issued
Power BI embed tokens may remain usable until expiry.

### Add and publish content

For a demo, select **Tenant admin > Content and publication > Add sample report**.
The tenant must have a ready assigned workspace. This imports and automatically
publishes the bundled Store Sales report/model, creates their SQL metadata and
navigation entries, and displays progress with a retry option for the original
administrator. No infrastructure, administrator roles or user grants are changed;
users, including tenant admins, still need normal report/model permissions.

The action recognizes samples included during initial setup or added previously.
It does not upload duplicates, overwrite an existing report or automatically
republish a sample later unpublished by an admin. Use **Publish** in the content
table to republish it deliberately. If interrupted, the original still-authorized
admin can use **Retry sample report** after lease expiry; the saved import ID is
reused. Unknown/failed imports require manual reconciliation. Failed sample
addition leaves the tenant's other reports available. Failures in initial
platform setup must still be resumed by its original platform operator.
If setup failed before the sample step, but a later setup request completed
successfully, **Add sample report** becomes available again. The earlier failure
remains in platform history; it does not count as an imported sample. This
exception never bypasses an attempted import or an unknown/recovery-required
outcome.
The superseded initial request cannot be resumed; use the current tenant
settings and sample controls rather than replaying its older setup choices.

There are two distinct publication steps: placing artifacts in Fabric, and
approving their availability in this application.

1. **Load the assigned workspace.** Publish/deploy reports and semantic models
   using supported external Power BI/Fabric tooling. The publishing identity
   needs its own Fabric permissions and any applicable license; the application's
   tenant-admin role does not grant those external rights.
2. **Discover the artifacts.** Choose **Synchronize workspace**. The backend
   inventories only this tenant's assigned workspace, records reports/models and
   dependencies, and creates the application navigation/security records.
   The in-process five-minute reconciler also discovers out-of-band changes.
3. **Review and approve.** Newly discovered content is **Unreviewed/unpublished**.
   In **Content and publication**, approve the intended reports and the models
   needed for authoring. Unsupported model security/dependencies block approval
   or embedding; there is no unfiltered fallback.
4. **Organize and grant access.** In **Tenant navigation**, add folders, move/
   order items and change display labels. Use separate user/access controls to
   grant the intended operations. Publication does not grant a user permission.
5. **Verify as the intended user.** Sign in with an ordinary tenant account and
   check the expected reports/actions. Admin status or infrastructure readiness
   is not a substitute for this check.

Authorized users can also create reports or copies inside the embedded
experience. Confirmed saves trigger inventory reconciliation; new reports/copies
still need review/publication before ordinary catalog access. The destination
remains the user's assigned tenant workspace.

**Current limit:** apart from the fixed bundled sample in setup/tenant administration,
the portal has no general-purpose PBIX upload or semantic-model deployment
screen. `ManageContent` is a defined permission bit, not an implemented upload
feature. Future upload must be tenant-scoped and available to users with that
effective permission, not only tenant admins. Data-source credentials, gateways,
effective-identity RLS, and chained/composite models remain outside the supported
initial content workflow.

The hierarchy is shared by the tenant, not customized per user. Tenant admins
manage their own users/content/navigation and may appoint additional registered
own-tenant administrators. Capacity lifecycle, tenant creation, service-principal
setup, primary-admin replacement and administrator revocation remain platform responsibilities.
Application ACLs do not revoke any direct Fabric access a person holds separately.
