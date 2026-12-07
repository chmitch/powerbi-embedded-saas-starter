import React, { useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { Icon } from "./icons";

interface Message { role: "user" | "assistant"; text: string; asOf?: string; snapshotLabel?: string }
const examples = [
  "Which reports were used most frequently in the last 30 days?",
  "Which reports have not been used in the last 30 days?",
  "Which users accessed Store Sales in the last week?",
  "What reports can each user currently view?",
  "What is the performance trend for Store Sales?",
];
const platformExamples = [
  "Which tenants have the most completed renders in the last 30 days?",
  "Which tenants have confirmed failed requests in the last week?",
  "How does average render duration compare across tenants?",
  "Which tenants have no completed renders in the last 30 days?",
  "Which weekday is consistently the busiest for renders across the platform?",
];
export function AgentMessage({ role, text, asOf, snapshotLabel = "Permission metadata snapshot" }: Message): React.ReactElement {
  return <article className={`agent-message ${role}`}><strong>{role === "user" ? "You" : "Metadata agent"}</strong><p>{text}</p>
    {asOf && <small>{snapshotLabel}: {new Date(asOf).toISOString()}</small>}</article>;
}
export function TenantAgentChat({ tenantId, version }: { tenantId: string; version: number }) {
  return <MetadataAgentChat tenantId={tenantId} version={version} />;
}
export function PlatformAgentChat({ version }: { version: number }) {
  return <MetadataAgentChat version={version} />;
}
function MetadataAgentChat({ tenantId, version }: { tenantId?: string; version: number }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<{ configured: boolean; message: string }>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [question, setQuestion] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const conversation = useRef(crypto.randomUUID());
  const request = useRef<{ question: string; requestId: string } | null>(null);
  const mounted = useRef(false), scroll = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDialogElement>(null), launcher = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const base = tenantId ? `/api/tenants/${tenantId}/agent` : "/api/admin/agent";
  const platform = !tenantId;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let active = true;
    void api<{ configured: boolean; message: string }>(base).then(value => {
      if (active) { setStatus(value); setError(""); }
    }).catch(e => { if (active) { setStatus(undefined); setError(e.message); } });
    return () => { active = false; };
  }, [base, version]);
  useEffect(() => {
    if (!open) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = overflow; };
  }, [open]);
  useEffect(() => {
    if (open && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, busy, error, open]);
  async function send() {
    const text = question.trim();
    if (!text || busy || !status?.configured) return;
    if (request.current?.question !== text) request.current = { question: text, requestId: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const result = await api<{ answer: string; asOf: string }>(`${base}/messages`, "POST", {
        conversationId: conversation.current, ...request.current,
      });
      if (!mounted.current) return;
      setMessages(previous => [...previous, { role: "user", text }, { role: "assistant", text: result.answer, asOf: result.asOf }]);
      setQuestion(""); request.current = null;
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : "The question could not be answered."); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function clear() {
    setBusy(true); setError("");
    try {
      await api(`${base}/conversations/${conversation.current}`, "DELETE", {});
      if (!mounted.current) return;
      conversation.current = crypto.randomUUID(); request.current = null; setMessages([]); setQuestion("");
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : "The conversation could not be cleared."); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <>
    <button className="primary agent-launcher" ref={launcher} aria-haspopup="dialog" aria-controls={panelId} aria-expanded={open}
      onClick={() => { panel.current?.showModal(); setOpen(true); }}>
      <Icon name="chat" />Metadata chat{busy && <span role="status">Working...</span>}
    </button>
    <dialog className="tenant-agent" ref={panel} id={panelId} aria-labelledby={`${panelId}-title`} aria-busy={busy}
      onClose={() => { if (!panel.current?.open) { setOpen(false); launcher.current?.focus({ preventScroll: true }); } }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)
          event.currentTarget.close();
      }}>
      <div className="agent-header">
        <div className="section-title"><h2 id={`${panelId}-title`}><Icon name="chat" />{platform ? "Platform" : "Tenant"} metadata chat</h2>
          <button type="button" className="icon-button" autoFocus aria-label="Close metadata chat" title="Close metadata chat"
            onClick={() => panel.current?.close()}><Icon name="close" /></button></div>
        <button disabled={busy || !status?.configured} onClick={() => void clear()}><Icon name="plus" />New chat / clear history</button>
      </div>
      <div className="agent-content" ref={scroll}>
        <p>{platform ? "Ask about tenant fleet metadata and aggregate usage, failures and render performance. No user/report details, report business data or administrative actions." :
          "Ask about your tenant's reports, users, permissions and usage. This does not query report business data."}</p>
        <small>AI answers can be incorrect. Verify important answers. Do not enter secrets.</small>
        <details className="agent-about"><summary>Scope, privacy and history</summary>
          <p>{platform ? "Platform administrator permission is required. A separate service principal queries aggregate-only views. Daily UTC aggregates cover up to 366 days; today may be partial. No capacity CU/billing data or live capacity status is available." :
            "Platform administration alone grants no tenant chat access. Permission answers are timestamped metadata snapshots, not proof of live cloud access."}
            Analytics replication can lag. Usage can include synthetic demo history; it is not billing or proof of reading.
            Chat uses dates in your question, not the chart filter.</p>
          <p>Questions and answers are stored server-side. Conversations expire after eight hours and are purged during subsequent chat activity.
            Clear history to delete this chat now. Closing this panel keeps your conversation and draft; leaving Insights starts a new chat.
            Closing does not cancel a pending question. No failed request is replayed automatically.</p>
        </details>
        {status && !status.configured && <p role="status">{status.message}</p>}
        {!status && !error && <p role="status">Checking metadata agent configuration...</p>}
        {status?.configured && <>
          {!messages.length && <div className="agent-examples" aria-label="Example questions">{(platform ? platformExamples : examples).map(text =>
            <button key={text} disabled={busy} onClick={() => { setQuestion(text); request.current = null; }}>{text}</button>)}</div>}
          <div className="agent-messages" role="log" aria-live="polite" aria-label="Metadata chat">
            {messages.map((message, index) => <AgentMessage key={index} {...message} snapshotLabel={platform ? "Aggregate metadata snapshot" : undefined} />)}
            {busy && <p role="status">Waiting for the metadata agent...</p>}
          </div>
        </>}
        {error && <p className="error" role="alert" id={`${panelId}-error`}>{error}</p>}
      </div>
      {status?.configured && <form className="agent-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
        <label htmlFor={`${panelId}-question`}>Your question</label>
        <textarea id={`${panelId}-question`} value={question} maxLength={2000} rows={3} disabled={busy} required
          aria-describedby={error ? `${panelId}-error` : undefined}
          placeholder={platform ? "Ask about platform aggregates..." : "Ask about this tenant's metadata..."} onChange={event => setQuestion(event.target.value)} />
        <div className="section-title"><small>{question.length}/2,000 characters</small>
          <button type="submit" className="primary" disabled={busy || !question.trim()}>Ask agent</button></div>
      </form>}
    </dialog>
  </>;
}
