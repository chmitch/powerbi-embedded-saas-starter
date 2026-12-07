import { it } from "node:test";
import assert from "node:assert/strict";
import * as models from "powerbi-models";
import type { service } from "powerbi-client";
import { bindReportLifecycle, bootstrapExistingReport, createReportPreloader, embedErrorMessage, reportEmbedPermissions } from "../../web/src/embedding.js";
import { reportRenderMeasurement } from "../../web/src/report-render.js";

const id = "11111111-1111-4111-8111-111111111111";
const base = { type: "report", id, embedUrl: "https://app.powerbi.com/reportEmbed",
  accessToken: "test-only", tokenType: models.TokenType.Embed,
  settings: { bars: { actionBar: { visible: false } }, useCustomSaveAsDialog: true } };

it("builds viewer, editor, copier and creator permissions accepted by the real SDK validator", () => {
  for (const capabilities of [
    { creating: false, editable: false, copyable: false },
    { creating: false, editable: true, copyable: false },
    { creating: false, editable: true, copyable: true },
    { creating: true, editable: true, copyable: true },
  ]) {
    const permissions = reportEmbedPermissions(capabilities, models.Permissions);
    if (capabilities.creating) {
      assert.equal(models.validateCreateReport({ ...base, type: "create", datasetId: id, permissions,
        viewMode: models.ViewMode.Edit }), undefined);
    } else {
      for (const viewMode of [models.ViewMode.View, ...(capabilities.editable ? [models.ViewMode.Edit] : [])]) {
        assert.equal(models.validateReportLoad({ ...base, permissions, viewMode }), undefined,
          `SDK rejected ${JSON.stringify({ capabilities, viewMode })}`);
      }
    }
    assert.equal(Boolean(permissions & models.Permissions.Copy), capabilities.copyable);
    assert.equal(Boolean(permissions & models.Permissions.ReadWrite), capabilities.editable);
  }
});

it("shows SDK validation arrays and message objects without exposing diagnostic payloads", () => {
  const invalid = models.validateReportLoad({ ...base,
    permissions: models.Permissions.ReadWrite | models.Permissions.Copy });
  assert.equal(embedErrorMessage(invalid, "fallback"), "permissions property is invalid");
  assert.equal(embedErrorMessage({ message: "Report unavailable", details: { accessToken: "private-fixture" },
    detailedMessage: "private-fixture" }, "fallback"), "Report unavailable");
  assert.equal(embedErrorMessage(new Error("Backend authorization failed"), "fallback"), "Backend authorization failed");
  assert.equal(embedErrorMessage({ accessToken: "private-fixture" }, "fallback"), "fallback");
  assert.equal(embedErrorMessage(null, "fallback"), "fallback");
});

function lifecycleFixture(creating = false) {
  const handlers = new Map<string, () => void>();
  const phases: string[] = [];
  let renders = 0;
  const report = {
    on: (event: string, handler: () => void) => { handlers.set(event, handler); },
    off: (event: string, handler: () => void) => { if (handlers.get(event) === handler) handlers.delete(event); },
    render: async () => { renders++; },
  };
  const stop = bindReportLifecycle(report, { creating,
    onRendering: () => { phases.push("rendering"); }, onReady: () => { phases.push("ready"); } });
  return { handlers, phases, stop, renders: () => renders, emit: (name: string) => handlers.get(name)?.() };
}

it("waits for standard embedding to render before enabling interaction, without manually rendering", async () => {
  const report = lifecycleFixture();
  report.emit("rendered");
  assert.deepEqual(report.phases, []);
  report.emit("loaded"); report.emit("loaded");
  await Promise.resolve();
  assert.equal(report.renders(), 0);
  assert.deepEqual(report.phases, ["rendering"]);
  report.emit("rendered"); report.emit("rendered");
  assert.deepEqual(report.phases, ["rendering", "ready"]);
  report.stop();
});

it("enables a new-report editor on loaded without waiting for rendered or manually rendering", async () => {
  const editor = lifecycleFixture(true);
  editor.emit("rendered");
  assert.deepEqual(editor.phases, []);
  editor.emit("loaded");
  editor.emit("loaded"); editor.emit("rendered");
  await Promise.resolve();
  assert.equal(editor.renders(), 0);
  assert.deepEqual(editor.phases, ["ready"]);
  editor.stop();
});

it("detaches lifecycle handlers and ignores queued events after a session closes", () => {
  for (const creating of [false, true]) for (const loaded of [false, true]) {
    const report = lifecycleFixture(creating);
    if (loaded) report.emit("loaded");
    const phases = [...report.phases];
    const staleLoaded = report.handlers.get("loaded")!;
    const staleRendered = report.handlers.get("rendered")!;
    report.stop(); staleLoaded(); staleRendered();
    assert.deepEqual(report.phases, phases);
    assert.equal(report.renders(), 0);
    assert.equal(report.handlers.size, 0);
  }
});

it("measures only the first existing-report render from the original request, including recovery, not load or later renders", () => {
  let time = 100;
  const measurement = reportRenderMeasurement(() => time, () => "2026-11-23T16:00:00.000Z");
  const handlers = new Map<string, () => void>(), completed: unknown[] = [];
  const events = { on: (name: string, handler: () => void) => { handlers.set(name, handler); },
    off: (name: string) => { handlers.delete(name); } };
  const attach = (creating = false) => bindReportLifecycle(events, { creating, onReady: () => {}, onRendering: () => {},
    onRendered: () => { completed.push(measurement.complete("receipt")); } });
  const stop = attach();
  handlers.get("loaded")!(); assert.equal(completed.length, 0);
  const stale = handlers.get("rendered")!; stop();
  time = 180100;
  const recoveryStop = attach();
  stale(); handlers.get("loaded")!(); handlers.get("rendered")!(); handlers.get("rendered")!();
  assert.deepEqual(completed, [{ receipt: "receipt", durationMs: 180000 }]);
  assert.equal(measurement.complete("receipt"), undefined);
  recoveryStop();
  const editorStop = attach(true); handlers.get("loaded")!(); handlers.get("rendered")!();
  assert.equal(completed.length, 1); editorStop();
});

function preloadFixture(fail = false) {
  let attempts = 0;
  const frames: { listeners: Map<string, () => void>; removed: number }[] = [];
  const warmup = createReportPreloader(() => {
    attempts++;
    if (fail) throw new Error("Preload unavailable");
    const frame = {
      listeners: new Map<string, () => void>(), removed: 0,
      addEventListener(name: string, handler: () => void) { this.listeners.set(name, handler); },
      removeEventListener(name: string, handler: () => void) { if (this.listeners.get(name) === handler) this.listeners.delete(name); },
      remove() { this.removed++; },
    };
    frames.push(frame);
    return frame as unknown as HTMLIFrameElement;
  });
  return { warmup, frames, attempts: () => attempts };
}

it("preloads once per session and cleans up its completed frame and listeners", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { warmup, frames, attempts } = preloadFixture();
  warmup.schedule(); warmup.schedule();
  context.mock.timers.tick(200);
  assert.equal(attempts(), 1);
  frames[0]!.listeners.get("preloaded")!();
  assert.equal(frames[0]!.removed, 1);
  assert.equal(frames[0]!.listeners.size, 0);
  warmup.schedule(); context.mock.timers.tick(20_000);
  assert.equal(attempts(), 1);
  warmup.reset(); warmup.schedule(); context.mock.timers.tick(200);
  assert.equal(attempts(), 2);
  warmup.reset();
});

it("opening content cancels scheduled or in-progress preload without delaying embedding", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { warmup, frames, attempts } = preloadFixture();
  warmup.schedule(); warmup.beginEmbedding(); context.mock.timers.tick(200);
  assert.equal(attempts(), 0);
  warmup.schedule(); context.mock.timers.tick(200);
  assert.equal(attempts(), 0);
  warmup.reset(); warmup.schedule(); context.mock.timers.tick(200);
  warmup.beginEmbedding();
  assert.equal(frames[0]!.removed, 1);
  assert.equal(frames[0]!.listeners.size, 0);
});

it("preload failure is nonfatal and a stalled preload has bounded cleanup", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const failed = preloadFixture(true);
  failed.warmup.schedule();
  assert.doesNotThrow(() => context.mock.timers.tick(200));
  failed.warmup.schedule(); context.mock.timers.tick(200);
  assert.equal(failed.attempts(), 1);
  const stalled = preloadFixture();
  stalled.warmup.schedule(); context.mock.timers.tick(200);
  context.mock.timers.tick(15_000);
  assert.equal(stalled.frames[0]!.removed, 1);
  assert.equal(stalled.frames[0]!.listeners.size, 0);
});

it("late preload events cannot remove a new tenant session's frame", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { warmup, frames } = preloadFixture();
  warmup.schedule(); context.mock.timers.tick(200);
  const late = frames[0]!.listeners.get("preloaded")!;
  warmup.reset(); warmup.schedule(); context.mock.timers.tick(200);
  late();
  assert.equal(frames[1]!.removed, 0);
  assert.equal(frames[1]!.listeners.size, 2);
  warmup.reset();
});

function bootstrapFixture(fail = false) {
  const calls: { element: HTMLElement; config: unknown }[] = [];
  const resets: HTMLElement[] = [];
  const client: Pick<service.Service, "bootstrap" | "reset"> = {
    bootstrap(element, config) {
      calls.push({ element, config });
      if (fail) throw new Error("Bootstrap unavailable");
      return {} as ReturnType<service.Service["bootstrap"]>;
    },
    reset(element) { resets.push(element); },
  };
  return { client, calls, resets };
}

it("bootstraps the actual regular-report container without credentials or stale report configuration", () => {
  const { client, calls, resets } = bootstrapFixture();
  const container = {} as HTMLElement;
  assert.equal(bootstrapExistingReport(client, container,
    "https://app.powerbi.com/reportEmbed?reportId=old&config=catalog-value"), true);
  assert.equal(calls[0]!.element, container);
  assert.deepEqual(Object.keys(calls[0]!.config as object).sort(), ["hostname", "settings", "type"]);
  assert.equal(resets.length, 0);
});

it("skips bootstrap for creation, unknown URLs, other clouds and paginated reports", () => {
  const { client, calls, resets } = bootstrapFixture();
  for (const url of [undefined, null, "", "invalid", "http://app.powerbi.com/reportEmbed",
    "https://other.example/reportEmbed", "https://app.powerbi.com/rdlEmbed"]) {
    assert.equal(bootstrapExistingReport(client, {} as HTMLElement, url), false);
  }
  assert.equal(calls.length, 0);
  assert.equal(resets.length, 0);
});

it("resets a failed bootstrap for ordinary embedding without replaying backend authorization", () => {
  const { client, resets } = bootstrapFixture(true);
  const container = {} as HTMLElement;
  assert.equal(bootstrapExistingReport(client, container, base.embedUrl), false);
  assert.deepEqual(resets, [container]);
});
