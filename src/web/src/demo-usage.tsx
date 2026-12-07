import { useEffect, useState } from "react";
import { api } from "./api";

interface Status { available: boolean; workspaceId: string | null; latestDay: string | null; today: string }
interface Result { changed: boolean; from: string | null; through: string; days: number; requests: number; renders: number }

export function DemoUsageExtension({ tenantId, version, disabled }: { tenantId: string; version: number; disabled: boolean }) {
  const [status, setStatus] = useState<Status>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Result>();
  const [revision, setRevision] = useState(0);
  const route = `/api/admin/tenants/${tenantId}/demo/usage`;
  useEffect(() => {
    let active = true;
    setStatus(undefined); setConfirmed(false);
    void api<Status>(route).then(value => { if (active) setStatus(value); })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [route, version, revision]);
  if (!status?.available) return error ? <p className="error" role="alert">Demo usage: {error}</p> : null;
  const current = Boolean(status.latestDay && status.latestDay >= status.today);
  return <div className="technical">
    <h3>Refresh synthetic demo usage</h3>
    <p>Last synthetic usage day: <strong>{status.latestDay ?? "No history"}</strong> (UTC).
      Add activity from the following day through <strong>{status.today}</strong>, using the demo's
      weekday/weekend pattern. Today may be partial; no future events are generated.</p>
    <p>Only existing fictional demo users and demo reports are used. Real usage, existing history,
      content and permissions are preserved. No reports are imported and no customer capacity is resumed.
      This is demonstration data, not actual report views, capacity consumption or billing.</p>
    {current ? <p className="notice">Synthetic usage is already current through today. Nothing will be duplicated.</p> :
      <label className="warning"><input type="checkbox" checked={confirmed} disabled={disabled || busy || !status.latestDay}
        onChange={event => setConfirmed(event.target.checked)} />I authorize adding synthetic demo history through the displayed UTC date.</label>}
    <button type="button" disabled={disabled || busy || current || !confirmed || !status.latestDay || !status.workspaceId}
      onClick={() => {
        setBusy(true); setError(""); setResult(undefined);
        void api<Result>(route, "POST", { confirmWorkspaceId: status.workspaceId, confirmThroughDate: status.today, confirmDemoData: true })
          .then(value => { setResult(value); setRevision(value => value + 1); })
          .catch(e => { setError(`${e.message} Refresh before another attempt; the previous result may have committed.`); setRevision(value => value + 1); })
          .finally(() => { setBusy(false); setConfirmed(false); });
      }}>{busy ? "Adding synthetic usage..." : "Extend demo usage through today"}</button>
    {result && <p role="status">{result.changed ?
      `Added ${result.requests.toLocaleString()} synthetic requests and ${result.renders.toLocaleString()} linked renders across ${result.days} UTC days.` :
      "No additional synthetic usage was needed or eligible yet today."}</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}
