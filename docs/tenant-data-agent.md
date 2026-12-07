# Tenant metadata chat

The tenant-admin **Insights** page includes an opt-in Fabric Data Agent chat.
Use **Metadata chat** at the bottom right to open its right-side panel. Close
with the close button, Escape or the backdrop; closing preserves the draft and
conversation on this page and does not cancel a pending question. The panel
fills the viewport on small screens and keeps the message composer visible.
It covers application users, reports, effective permissions, request history and
render performance, **not business data inside reports**. Platform-only users and
ordinary tenant users cannot access it. Dual-role administrators can use only
their own tenant's chat. [Platform aggregate chat](platform-data-agent.md) uses
its own protected workspace, agent, identity and aggregate-only views.

## Architecture

The browser sends a question, conversation UUID and idempotency UUID to the
backend. The backend rechecks current tenant-admin membership, resolves the
existing tenant principal and trusted mapping, checks the SQL analytics boundary,
and authenticates that principal to Fabric. No identity, destination URL, tool,
SQL, arbitrary history or bearer token comes from the browser.

The backend uses the published agent's **MCP streamable HTTP endpoint**:
`https://api.fabric.microsoft.com/v1/mcp/workspaces/{AgentWorkspaceId}/dataagents/{TenantDataAgentId}/agent`.
It performs initialize, tool discovery and one question-tool call. The MCP
authentication scope is `https://api.fabric.microsoft.com/.default`.
There is no separate Azure OpenAI deployment or client-side Fabric SDK.
The retired OpenAI Assistants external client is not used.

The shared agent uses Fabric's **Preview runtime**, explicitly selected for this
solution after operator testing showed better answer quality and performance,
including the busiest-weekday render analysis. This is a runtime-selection
decision, not a guarantee of accuracy/latency or proof of the earlier query's
exact failure cause. Tenant principals, MCP authentication and SQL RLS are
unchanged. Preview updates arrive more frequently and can change behavior.

Each request has a fresh MCP connection. Conversation context comes from bounded
server-owned history, isolated by tenant and individual application user. The
backend never shares a remote thread/session between users or tenants. The agent
runs under the tenant principal; source permissions and SQL RLS, not instructions,
enforce isolation. Keep only the approved metadata source attached to the agent.

## Enable on an existing environment

These are explicit operator steps, **not automatic application startup actions**.
Obtain approval for database/security writes, Fabric agent creation/publication,
configuration changes and application deployment separately.

1. Complete [incremental tenant analytics setup](operations.md#incremental-tenant-analytics-setup).
   Preserve the isolated agent workspace and database-item **Read only** sharing.
   Never add tenant principals to the management workspace or grant broad
   ReadData, ReadAll, Write, database control or analytics-schema alteration.
2. With database-change approval, run the maintained migration procedure against
   the pinned management database. **Migration 7** adds `AgentReportAccess`,
   `AgentConversations` and `AgentMessages`; ordinary startup does not migrate.
   Apply all current migrations, including migration 8, before the current
   endpoint-security setup, which also denies tenant reads of platform tables.
3. Wait for those tables to appear on the **SQL analytics endpoint**. With
   security-change approval, run the maintained `--setup-analytics` procedure.
   It validates the existing predicate/policy, adds the eighth filter predicate
   for `AgentReportAccess`, and exposes `analytics.EffectiveReportAccess`.
   Only the exact known enabled seven-table policy can be extended; changed or
   disabled boundaries still fail closed. Chat tables are SELECT-denied.
4. Verify endpoint isolation with each real tenant principal using the existing
   analytics verification endpoint/runbook. Require a visible own-tenant row,
   no foreign/null-tenant rows, denied operational/chat reads and no ability to
   alter the security boundary. Do not interpret empty results as successful isolation.
5. Use the [maintained agent script](#scripted-agent-staging-and-publication)
   below to create/reuse **one shared agent** in the pinned agent-only workspace,
   configure its staged source and guidance, and explicitly publish it.
   The portal remains an alternative, using the same scope in steps 6 and 7.
   Use the existing management capacity; do not create or resume customer compute.
   Fabric requires supported paid capacity, service-principal API access and
   the applicable AI/cross-geo tenant settings.
6. The management **SQL Database item** is the source; Fabric resolves it to its
   **SQL analytics endpoint**. Select only these views: `analytics.Tenants`, `analytics.Users`,
   `analytics.Reports`, `analytics.Requests`, `analytics.Renders` and
   `analytics.EffectiveReportAccess`. Do not attach application tables, report
   business models, other lakehouses, operational sources or platform sources.
   For scripted setup, use [Create Datasource](https://learn.microsoft.com/en-us/rest/api/fabric/dataagent/staging/create-datasource)
   with `type: "FabricItem"` and an `itemReference` to the pinned SQL Database
   item UUID, **not the SQL analytics endpoint UUID**. Require the returned
   `fabricItemType` to be `SQLDatabase`. Do not hand-author a `data_warehouse`
   source for the endpoint: it is not a Warehouse and resolves as `DatasourceNotFound`.
   Use [List Datasource Elements](https://learn.microsoft.com/en-us/rest/api/fabric/dataagent/staging/list-datasource-elements)
   and [Update Datasource Element](https://learn.microsoft.com/en-us/rest/api/fabric/dataagent/staging/update-datasource-element)
   to select the six actual **Views** under `Schemas > analytics`, including
   their column children. Require every selected view and column to be
   `Available`; leave `app` and other objects unselected. Retain Fabric's
   generated source type, element IDs and metadata rather than reconstructing them.
7. Copy [instructions](../samples/tenant-metadata-agent/instructions.txt) into the
   agent's instructions and use the reviewed [example questions/SQL](../samples/tenant-metadata-agent/examples.json).
   Describe it as a tenant-scoped application metadata and usage agent. Review
   its selected objects, select the **Preview runtime** in the Fabric authoring
   portal, then **publish** it using the portal or
   [Publish Data Agent](https://learn.microsoft.com/en-us/rest/api/fabric/dataagent/items/publish-data-agent)
   (`POST .../staging/publish`). Verify the published source list and selected
   elements, not only the definition files. Copy the data agent item UUID.
8. Add `TenantDataAgentId` to the external configuration's `App` section, and
   `App__TenantDataAgentId` to App Service settings when deploying this feature.
   `AgentWorkspaceId` remains the existing isolated workspace pin; no arbitrary
   endpoint setting is supported. Preserve existing settings, identities and
   startup configuration. Leaving the ID empty keeps chat disabled.
9. After approved application deployment, sign in as an actual tenant admin and
   open **Tenant admin > Insights > Metadata chat**.
   Test both normal questions and explicit requests for another tenant's data.
   A platform-only account must be denied. Compare access answers to application
   authorization and compare usage totals to the native Insights page.
   Validate an actual ranked user/activity answer and a failed-request count
   against tenant-principal SQL results, not just a plausible count of one tenant.
   A refusal, capability disclaimer or suggested query is not a successful data test.

Fabric service-principal data agent support is preview. The Microsoft guidance
currently requires Contributor/Member in the agent workspace; credentials remain
backend-only, but those roles are not query-only. Preserve the existing accepted
principal-reuse tradeoff. An operator must review the published source selection
and revalidate permissions whenever modifying the agent.

Failure analysis covers request rows whose status is `Failed`; raw exception
messages and stack traces are intentionally not exposed through these views.
`Requested` and `Authorized` requests are unconfirmed, not confirmed failures.

## Scripted agent staging and publication

Run from the checkout using PowerShell 7 and an authorized Azure CLI workforce
identity in the pinned directory/subscription. Build and complete analytics
migrations/security first. The external configuration must contain
`Deployment.ManagementDatabaseId` (the logical SQL Database UUID), all six
analytics pins and management workspace/capacity pins. Never substitute
`App.AnalyticsEndpointId` for the database item ID.

```powershell
$configurationPath = '<absolute-external-configuration-path>'
.\scripts\Initialize-TenantAgent.ps1 -ConfigurationPath $configurationPath -WhatIf

# After successful real-principal isolation checks and approval for agent writes:
.\scripts\Initialize-TenantAgent.ps1 -ConfigurationPath $configurationPath -IsolationVerified

# A newly created agent starts on Standard: the script saves its ID and stops.
# Select Preview in the Fabric authoring portal, then rerun the staging command.
# Review staging on Preview, then explicitly approve publication for ALL tenants:
.\scripts\Initialize-TenantAgent.ps1 -ConfigurationPath $configurationPath -IsolationVerified -Publish

# Read-only check of the published configuration; does not modify the agent or local file:
.\scripts\Initialize-TenantAgent.ps1 -ConfigurationPath $configurationPath -VerifyOnly
```

`-IsolationVerified` is an operator attestation, **not an automated SQL security
test or a permission grant**. First run the real-principal verification in the
analytics runbook for every existing tenant. On a new environment, onboard a
test tenant and verify its boundary before publishing/enabling chat; verify each
subsequently onboarded tenant as well. The script does not read tenant credentials.

Without a pin, the script creates `<base>-metadata` and immediately saves
`App.TenantDataAgentId`. It stops on an unpinned name collision rather than
adopting or duplicating the item. Existing pinned agents retain their ID/name.
New Fabric agents default to Standard. The script saves a new agent's ID but
stops before configuring its source if Preview has not been selected. Select
**Preview** in the Fabric authoring portal and rerun against the same pin.
It never silently selects or falls back to Standard.
It attaches the logical database using supported Fabric source APIs, selects
only the six views and 43 columns in
[`source-schema.json`](../samples/tenant-metadata-agent/source-schema.json),
and installs the reviewed instructions and six question/SQL examples.
Unexpected sources, selected objects, columns or examples require explicit
reconciliation; nothing is deleted or silently deselected. All approved elements
must be `Available`. Update the reviewed schema alongside `analyticsViews` in
`analytics-security.ts` if the intended source schema changes.

The default changes **staging only**. `-Publish` promotes the checked staging
configuration and then verifies the published runtime, source, selection and guidance.
The Preview runtime is required both before staged source/guidance writes and
again immediately before publication.
`-VerifyOnly` checks those same published settings against this checkout without
writing configuration, changing grants, running queries or publishing. It does
not prove live query execution, tenant isolation or answer correctness. In
particular, verify the original natural-language questions with retained history,
correct UTC dates and real ranked/count results against tenant-principal SQL.

### Runtime selection and preservation

The [new-environment phased coordinator](phased-setup.md) separately obtains
agent-publication approval, pauses for database Read-only sharing, verifies
actual access, and uses the documented saved-definition workflow to select
Preview before invoking this agent script. Ordinary app deployment still never
changes runtime or implicitly publishes an agent.

[Microsoft's runtime documentation](https://learn.microsoft.com/en-us/fabric/data-science/data-agent-runtime)
explains that Preview updates query-generation tools, orchestration, planning and
routing. Runtime selection does not let the application select an underlying
LLM. The runtime of the published agent is captured **at publication**: changing
staging alone does not change the live runtime.

The script reads `experimental.enableExperimentalFeatures` from Fabric's
staging/published settings and requires the Boolean value `true`. A false,
missing or unexpected value fails verification rather than assuming Preview.
The current public REST update-settings contract documents `aiInstructions`,
not a runtime setter, so the script does **not** send an undocumented runtime
write. Runtime selection remains an explicit portal step (or the documented
Fabric data agent Python SDK workflow); no Python dependency is added here.
Instruction-only PATCH requests leave runtime selection untouched, and the
pre-publication check detects any reset.

If the portal selection does not persist, inspect the saved draft through
[Get Data Agent Definition](https://learn.microsoft.com/en-us/rest/api/fabric/dataagent/items/get-data-agent-definition).
`Files/Config/draft/stage_config.json` must contain
`"experimental": {"enableExperimentalFeatures": true}`. An approved operator
can use the documented
[Update Data Agent Definition](https://learn.microsoft.com/en-us/rest/api/fabric/dataagent/items/update-data-agent-definition)
workflow to update that draft property, preserving every other definition part
and configuration property. This is a separate, journaled operator change, not
an automatic deployment action or an undocumented update-settings PATCH.
Re-read staging settings to verify Preview before staging sources or publishing;
never treat a successful write alone as runtime verification.

After changing the runtime manually, publish deliberately and use `-VerifyOnly`
to check the **published** value. Full `Deploy.ps1` uses that same read-only
gate for a configured agent; an app-only ZIP never changes the Fabric runtime.
Keep Preview selected for later publications. Returning to Standard requires an
explicitly reviewed change to this solution's runtime requirement and validation,
not an automatic deployment fallback.

After runtime changes or notable Preview updates, revalidate real answers as
both tenant principals: ranked activity, confirmed failures, relative UTC
windows, effective access, and **"Which weekday is consistently the busiest for
renders?"**. For weekday analysis, state the UTC window and whether the metric
is total renders or average daily renders, including zero-render dates where
appropriate. Preserve tenant isolation checks regardless of answer improvements.

### Interrupted writes and rollout boundaries

Writes are never automatically retried. The script journals an in-flight write
as `Deployment.PendingTenantAgentOperation` in the external configuration,
including an operation UUID when Fabric returns HTTP 202. It polls only the
canonical Fabric operations API, not an arbitrary returned `Location`.
An interrupted/failed/ambiguous write blocks later authoring and full deployment.
Inspect that same operation and the actual item/source/staging/published state;
with explicit reconciliation approval, recover any created UUID pin and remove
the resolved journal entry before a deliberate retry. Do not clear the journal
just to rerun a create or publish. Serialize these operator scripts per environment.

The script does **not** deploy app code, change App Service settings, resume
capacity, grant database/item/workspace permissions or enable AI tenant settings.
Its saved ID may still refer to staging until explicitly published. Only after
successful publication/verification should the operator set
`App__TenantDataAgentId` in the running app with configuration-change approval.
Full `Deploy.ps1` verifies a configured published agent before provisioning, but
never creates or republishes it implicitly; application-only ZIP updates do not
change its configuration. Agent authoring assets are checkout/operator inputs,
not files the application needs to execute chat at runtime.

## Effective-access freshness

Before submitting a new question, the backend computes a consistent
user-by-report metadata snapshot using the application's actual permission and
embedding rules. It honors inherited grants, inheritance breaks, root defaults,
publication, supported model configuration and model-authoring permissions;
administrator roles grant no implicit report access.

Unchanged snapshots retain a deterministic version so replication can catch up.
The backend requires that exact version and row count through the tenant's
RLS-protected view before invoking the agent. If mirroring is behind, the question
is **not submitted**; retry the same question later. There is no shared-identity
fallback or blind wait-and-replay. The initial implementation limits snapshots
to 50,000 user/report combinations and fails explicitly above that limit.

Each answer includes an application-generated permission snapshot timestamp.
This is not a live check of Power BI availability or model changes made outside
the application. Other inventory/telemetry views can lag independently.

## Conversation behavior and limits

- Questions are at most 2,000 characters; answers at most 20,000 characters.
  Conversations allow 20 attempts and send only the last three successful
  exchanges as bounded context. Responses render as inert text, not executable
  HTML or model-supplied links.
- Conversations are user/tenant/identity/agent/endpoint-bound, expire after eight
  hours and are removed in bounded batches during subsequent chat activity.
  Expiration denies access immediately; it is not a guaranteed physical deletion
  deadline. **New chat / clear history** deletes that user's current chat.
  Closing/reopening the panel retains the current conversation and draft.
  Leaving Insights starts a new conversation; there is no browser-disk history.
- Duplicate successful request IDs return the saved answer during the retained
  conversation. Pending/failed submissions are never automatically replayed.
  One question per user can be pending. After an interrupted worker, stale pending
  requests become failed on subsequent submission after five minutes.
- The backend supplies one current UTC reference and explicit half-open bounds
  for rolling last-week/7-day and last-30-day questions. Explicit user dates take
  precedence; these bounds ground date interpretation, not tenant authorization.
  Answers remain model-generated: verify both dates and actual counts against
  tenant-principal SQL when validating agent changes.
- The MCP request has a two-minute overall deadline and a 90-second tool-call
  limit. Long questions may still run remotely after a connection fails.
  Starting a new question is explicit and can incur additional Fabric AI usage.
- Role revocation and principal/configuration changes are checked before calling
  the agent and before returning an answer. Changed bindings require a new chat.
  Audit records contain request IDs/outcomes, not prompts, answers or credentials.

## API

All routes require authenticated current own-tenant administrator access:

| Route | Purpose |
| --- | --- |
| `GET /api/tenants/:id/agent` | Configuration status and limits |
| `POST /api/tenants/:id/agent/messages` | Strict `{conversationId,requestId,question}` |
| `DELETE /api/tenants/:id/agent/conversations/:conversationId` | Clear own conversation, strict `{}` body |

Mutations require the existing CSRF token. Browser-provided credentials, history,
tenant overrides, source IDs, tool names and endpoints are rejected.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Chat is disabled | Published `TenantDataAgentId` and all analytics pins must be configured in the actual runtime; a locally saved ID does not update App Service settings. |
| Preview-runtime verification fails | Select Preview in the Fabric authoring portal and explicitly publish; check both staging and published settings. A missing runtime field is unverified, not permission to assume Standard or silently change the live agent. |
| Generic agent failure or a claim that queries cannot run | Inspect published source type and actual element states. `DatasourceNotFound` can mean an analytics endpoint was incorrectly registered as a Warehouse; the source must be the logical `SQLDatabase`. Do not broaden permissions or grant the human admin Fabric access as a workaround. |
| Agent reports "query hint is not allowed" | First verify that the published agent is on the required Preview runtime; the operator reported that switching to Preview answered the previously failing busiest-weekday question correctly. For remaining failures, inspect the generated SQL in Fabric execution details. The endpoint still has its own T-SQL restrictions; runtime improvements do not broaden SQL permissions or make unsupported SQL legal. The MCP answer alone does not identify or independently verify a rejected hint. |
| Permission snapshot pending | Wait for the exact snapshot version to mirror, then retry; the question has not been submitted. |
| Incorrect relative dates or plausible but wrong totals | Deploy the backend UTC-context change, start a new chat, and compare explicit UTC bounds and results to tenant-principal SQL. A conceptual SQL answer or correct tenant count alone is not validation. |
| Interrupted or failed submitted request | Start a new chat for a deliberate new submission. Reusing the pending/failed request ID never replays it. |

The right-side drawer changes presentation only. The backend still calls the
same shared agent as the current tenant's service principal; the human tenant
admin needs application authorization, not direct Fabric agent/source access.
The application currently retains question/answer text and status, not Fabric's
generated SQL or internal tool execution trace. A provider failure described in
answer text is therefore not independently diagnosed by the application; obtain
Fabric execution details before claiming a particular SQL construct caused it.

References: [Fabric data agent MCP](https://learn.microsoft.com/en-us/fabric/data-science/data-agent-mcp-server),
[service-principal authentication](https://learn.microsoft.com/en-us/fabric/data-science/data-agent-service-principal).
