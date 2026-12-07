import type { models, service } from "powerbi-client";

export const powerBIHostname = "https://app.powerbi.com";

export function reportEmbedSettings(): models.ISettings {
  return { bars: { actionBar: { visible: false } }, useCustomSaveAsDialog: true };
}

export function supportsReportBootstrap(embedUrl?: string | null) {
  if (!embedUrl) return false;
  try {
    const url = new URL(embedUrl);
    return url.origin === powerBIHostname && url.pathname.toLowerCase() === "/reportembed";
  } catch { return false; }
}

export function bootstrapExistingReport(
  client: Pick<service.Service, "bootstrap" | "reset">, container: HTMLElement, embedUrl?: string | null,
) {
  if (!supportsReportBootstrap(embedUrl)) return false;
  try {
    client.bootstrap(container, { type: "report", hostname: powerBIHostname, settings: reportEmbedSettings() });
    return true;
  } catch {
    client.reset(container);
    return false;
  }
}

export function createReportPreloader(preload: () => Pick<HTMLIFrameElement, "addEventListener" | "removeEventListener" | "remove">) {
  let attempted = false;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let frame: ReturnType<typeof preload> | undefined;
  let finished: (() => void) | undefined;
  function cleanup() {
    clearTimeout(expiry); expiry = undefined;
    if (finished) {
      frame?.removeEventListener("preloaded", finished);
      frame?.removeEventListener("error", finished);
    }
    frame?.remove(); frame = undefined;
    finished = undefined;
  }
  function cancel() { clearTimeout(scheduled); scheduled = undefined; cleanup(); }
  return {
    schedule() {
      if (attempted || scheduled !== undefined) return;
      scheduled = setTimeout(() => {
        scheduled = undefined; attempted = true;
        try {
          const current = preload();
          frame = current;
          finished = () => { if (frame === current) cleanup(); };
          frame.addEventListener("preloaded", finished);
          frame.addEventListener("error", finished);
          expiry = setTimeout(finished, 15_000);
        } catch { cleanup(); }
      }, 200);
    },
    beginEmbedding() { attempted = true; cancel(); },
    reset() { cancel(); attempted = false; },
  };
}

export function reportEmbedPermissions(
  { creating, editable, copyable }: { creating: boolean; editable: boolean; copyable: boolean },
  sdk: typeof models.Permissions,
): models.Permissions {
  // The SDK validates named enum values, not arbitrary combinations of its bits.
  return creating || copyable ? sdk.All : editable ? sdk.ReadWrite : sdk.Read;
}

export function embedErrorMessage(error: unknown, fallback: string): string {
  const messages = (Array.isArray(error) ? error : [error]).flatMap(value => {
    const message = typeof value === "string" ? value :
      value && typeof value === "object" && "message" in value ? value.message : undefined;
    return typeof message === "string" && message.trim() ? [message.trim().slice(0, 500)] : [];
  }).slice(0, 3);
  return messages.length ? messages.join(" ") : fallback;
}

interface ReportEvents {
  on: (event: "loaded" | "rendered", handler: () => void) => void;
  off: (event: "loaded" | "rendered", handler: () => void) => void;
}

export function bindReportLifecycle(report: ReportEvents, options: {
  creating: boolean; onRendering: () => void; onReady: () => void; onRendered?: () => void;
}) {
  let active = true;
  let started = false;
  let ready = false;
  const loaded = () => {
    if (!active || started) return;
    started = true;
    if (options.creating) {
      ready = true; options.onReady();
    } else {
      options.onRendering();
    }
  };
  const rendered = () => {
    if (!active || !started || ready || options.creating) return;
    options.onRendered?.();
    ready = true; options.onReady();
  };
  report.on("loaded", loaded);
  report.on("rendered", rendered);
  return () => {
    active = false;
    report.off("loaded", loaded);
    report.off("rendered", rendered);
  };
}
