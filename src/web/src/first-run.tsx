import React from "react";
import type { Session } from "./api";

export function FirstRunAnalyticsNotice({ setup }: { setup: Session["analyticsSetup"] }): React.ReactElement | null {
  if (!setup) return null;
  return <section className="first-run-analytics" aria-labelledby="first-run-analytics-title">
    <span className="badge unknown">Manual setup required</span>
    <h2 id="first-run-analytics-title">Enable Tenant Insights: share the management SQL database</h2>
    <p>An authorized administrator must complete this one-time step in Fabric before tenants can use Insights.</p>
    <ol>
      <li><a href={`https://app.fabric.microsoft.com/groups/${setup.managementWorkspaceId}/list`}
        target="_blank" rel="noreferrer">Open the management workspace in Fabric</a>.</li>
      <li>Select the <strong>SQL database item</strong> (not its SQL analytics endpoint), choose <strong>Share</strong>,
        and add <code>{setup.readerGroupName}</code>.</li>
      <li>Grant <strong>Read only</strong>. Leave every additional permission checkbox unchecked.</li>
    </ol>
    <p><strong>Do not grant management-workspace membership, ReadData, ReadAll, or Write.</strong> SQL grants and
      database RLS restrict analytics access. Sharing can take up to two hours to propagate.</p>
    <p>This is separate from tenant report-workspace access, which tenant provisioning grants automatically.</p>
    <small>The app's Complete setup button does not grant or verify this permission. This reminder disappears
      after initial administration is completed.</small>
  </section>;
}
