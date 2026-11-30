import { it } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FirstRunAnalyticsNotice } from "../../web/src/first-run.js";

it("highlights deployment-specific database-only sharing instructions without implying workspace access or automatic verification", () => {
  const managementWorkspaceId = "11111111-1111-4111-8111-111111111111";
  const html = renderToStaticMarkup(createElement(FirstRunAnalyticsNotice, {
    setup: { managementWorkspaceId, readerGroupName: "demo-analytics-readers" },
  }));
  assert.match(html, /aria-labelledby="first-run-analytics-title"/);
  assert.ok(html.includes(`href="https://app.fabric.microsoft.com/groups/${managementWorkspaceId}/list"`));
  assert.match(html, /<code>demo-analytics-readers<\/code>/);
  assert.match(html, /SQL database item/);
  assert.match(html, /not its SQL analytics endpoint/);
  assert.match(html, /Read only/);
  assert.match(html, /Leave every additional permission checkbox unchecked/);
  assert.match(html, /Do not grant management-workspace membership, ReadData, ReadAll, or Write/);
  assert.match(html, /does not grant or verify this permission/);
  assert.match(html, /up to two hours/);
});

it("does not show the sharing notice when analytics is disabled or bootstrap is complete", () => {
  assert.equal(renderToStaticMarkup(createElement(FirstRunAnalyticsNotice, { setup: null })), "");
});
