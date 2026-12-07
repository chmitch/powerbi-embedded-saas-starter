import * as powerbi from "powerbi-client";
import { bootstrapExistingReport, createReportPreloader, powerBIHostname } from "./embedding";

const enabled = (import.meta as ImportMeta & { env: { VITE_POWERBI_WARMUP?: string } }).env.VITE_POWERBI_WARMUP !== "false";
let client: powerbi.service.Service | undefined;

export function powerBIService() {
  return client ??= new powerbi.service.Service(powerbi.factories.hpmFactory, powerbi.factories.wpmpFactory, powerbi.factories.routerFactory);
}

const preloader = createReportPreloader(() => {
  const frame = powerBIService().preload({ type: "report", embedUrl: `${powerBIHostname}/reportEmbed` });
  frame.setAttribute("title", "Power BI asset preload");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  return frame;
});

export function schedulePowerBIWarmup() { if (enabled) preloader.schedule(); }
export function resetPowerBIWarmup() { preloader.reset(); }

export function preparePowerBIReport(container: HTMLElement, embedUrl?: string | null) {
  preloader.beginEmbedding();
  return enabled && bootstrapExistingReport(powerBIService(), container, embedUrl);
}
