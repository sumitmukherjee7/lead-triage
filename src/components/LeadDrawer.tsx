"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useSWRConfig } from "swr";
import { clockTime, fetchJson, formatDuration, isLeadsKey, postJson, timeAgo, useNow, usePolledSWR } from "@/lib/client";
import { INTENTS, URGENCIES, type Extracted, type LeadDetail, type LeadEvent, type WebhookDelivery } from "@/lib/types";
import {
  Button,
  Check,
  Chip,
  ConfidenceMeter,
  CopyButton,
  EnrichmentChips,
  ErrorNote,
  Field,
  IntentChip,
  JsonBlock,
  Section,
  Spinner,
  StatusBadge,
  WebhookBadge,
  cx,
} from "@/components/ui";

const STUCK_AFTER_MS = 150_000;

interface ExtractionMeta {
  ok?: boolean;
  model?: string | null;
  attempts?: { model: string; outcome: string; latency_ms: number; status?: number; detail?: string }[];
  repairs?: string[];
  error?: string | null;
  truncated_input?: boolean;
  skipped?: string;
  raw_output?: string | null;
}

interface EnrichmentMeta {
  email_domain?: string | null;
  mx?: { domain: string; valid: boolean; mx: string[]; null_mx: boolean; error: string | null; via: string | null; duration_ms: number } | null;
  website?: { domain: string; live: boolean; status_code: number | null; final_url: string | null; redirects: string[]; parked: string | null; error: string | null; duration_ms: number } | null;
  skipped?: string[];
  disposable_email?: boolean;
}

/** Poll while the pipeline or a webhook delivery is still in flight. */
const inFlight = (d: LeadDetail) => d.status === "PROCESSING" || d.webhook_status === "PENDING";

export function LeadDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { mutate: mutateAll } = useSWRConfig();
  const key = `/api/leads/${encodeURIComponent(id)}`;
  const { data: lead, error, mutate } = usePolledSWR<LeadDetail>(key, inFlight, 1500);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement)) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const refresh = async (next?: LeadDetail) => {
    if (next) await mutate(next, { revalidate: false });
    else await mutate();
    void mutateAll((k) => isLeadsKey(k) && k !== key);
  };

  return (
    <aside
      role="dialog"
      aria-label="Lead details"
      className="animate-slide-in fixed inset-y-0 right-0 z-40 flex w-full max-w-2xl flex-col border-l border-zinc-200 bg-white shadow-2xl"
    >
      <header className="flex items-start gap-3 border-b border-zinc-200 px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {lead ? <StatusBadge status={lead.status} size="md" /> : null}
            <h2 className="truncate text-base font-semibold text-zinc-900">
              {lead?.extracted?.contact_name ?? lead?.extracted?.company_name ?? lead?.extracted?.email ?? "Lead"}
            </h2>
          </div>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-zinc-500">
            <span className="font-mono">{id}</span>
            {lead && (
              <>
                <span>·</span>
                <span title={new Date(lead.created_at).toLocaleString()}>received {timeAgo(lead.created_at)}</span>
                <span>·</span>
                <span>
                  {lead.source} via {lead.channel === "webhook" ? "API" : lead.channel === "csv" ? "CSV" : "dashboard"}
                </span>
                {lead.external_id && (
                  <>
                    <span>·</span>
                    <span>
                      external id <span className="font-mono">{lead.external_id}</span>
                    </span>
                  </>
                )}
              </>
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <CopyButton text={typeof window !== "undefined" ? `${window.location.origin}/?lead=${id}` : id} label="Copy link" />
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
            ✕
          </Button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto">
        {error && !lead ? (
          <div className="p-5">
            <ErrorNote>{(error as Error).message}</ErrorNote>
          </div>
        ) : !lead ? (
          <div className="flex items-center gap-2 p-5 text-sm text-zinc-500">
            <Spinner /> Loading lead…
          </div>
        ) : (
          <LeadBody lead={lead} onChanged={refresh} />
        )}
      </div>
    </aside>
  );
}

function LeadBody({ lead, onChanged }: { lead: LeadDetail; onChanged: (next?: LeadDetail) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const e = lead.extracted;
  const xm = (lead.extraction_meta ?? {}) as ExtractionMeta;
  const em = (lead.enrichment_meta ?? {}) as EnrichmentMeta;
  const now = useNow(5000);
  const stuck = lead.status === "PROCESSING" && now - new Date(lead.updated_at).getTime() > STUCK_AFTER_MS;

  return (
    <>
      <div className="px-5 py-4">
        {lead.status === "PROCESSING" ? (
          <p className="flex items-center gap-2 text-sm text-zinc-700">
            <Spinner /> The pipeline is running. This view refreshes on its own.
          </p>
        ) : (
          <p className="text-sm leading-relaxed text-zinc-800">{lead.routing_reason}</p>
        )}
        {lead.routing && (
          <ul className="mt-3 space-y-1.5">
            {lead.routing.checks.map((c) => (
              <li key={c.name} className="flex items-start gap-2 text-sm">
                <Check ok={c.passed} />
                <span>
                  <span className="font-medium text-zinc-900">{c.name.replace(/_/g, " ")}</span>
                  <span className="text-zinc-500">: {c.detail}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {lead.routing && <p className="mt-2 font-mono text-[11px] text-zinc-400">rule {lead.routing.rule}</p>}
      </div>

      <Actions lead={lead} stuck={stuck} editing={editing} onEdit={() => setEditing(true)} onChanged={onChanged} />

      <Section
        title="Extracted"
        aside={
          xm.model ? (
            <span className="text-xs text-zinc-400">
              by <span className="font-mono">{xm.model}</span>
            </span>
          ) : xm.ok === false ? (
            <Chip tone="amber">{xm.skipped ? "LLM skipped" : "LLM failed: fallback values"}</Chip>
          ) : null
        }
      >
        {!e ? (
          <p className="text-sm text-zinc-400">Not extracted yet.</p>
        ) : editing ? (
          <EditForm lead={lead} extracted={e} onCancel={() => setEditing(false)} onSaved={async (next) => {
            setEditing(false);
            await onChanged(next);
          }} />
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
              <Field label="Contact" value={e.contact_name} />
              <Field label="Email" value={e.email} />
              <Field label="Company" value={e.company_name} />
              <Field label="Domain" value={e.company_domain} />
              <Field label="Intent" value={<IntentChip intent={e.intent} />} />
              <Field label="Urgency" value={e.urgency} />
              <Field label="Budget" value={e.budget} />
              <Field label="Confidence" value={<ConfidenceMeter value={e.confidence_score} />} />
            </dl>
            <p className="mt-3 text-sm text-zinc-700">{e.summary}</p>
            {e.missing_fields.length > 0 && (
              <p className="mt-2 flex flex-wrap items-center gap-1 text-xs text-zinc-500">
                Missing:
                {e.missing_fields.map((f) => (
                  <Chip key={f}>{f}</Chip>
                ))}
              </p>
            )}
          </>
        )}
      </Section>

      <Section title="Live verification">
        {lead.enrichment ? (
          <div className="space-y-2.5">
            <EnrichmentChips enrichment={lead.enrichment} email={e?.email ?? null} domain={e?.company_domain ?? null} />
            <ul className="space-y-1 text-xs text-zinc-600">
              {em.mx && (
                <li>
                  <span className="font-medium text-zinc-800">MX {em.mx.domain}:</span>{" "}
                  {em.mx.valid ? `${em.mx.mx.slice(0, 3).join(", ")}${em.mx.mx.length > 3 ? ", …" : ""}` : em.mx.error}
                  <span className="text-zinc-400">
                    {" "}
                    ({em.mx.via ?? "lookup"}, {formatDuration(em.mx.duration_ms)})
                  </span>
                </li>
              )}
              {em.website && (
                <li>
                  <span className="font-medium text-zinc-800">Website {em.website.domain}:</span>{" "}
                  {em.website.live ? `${em.website.final_url} → HTTP ${em.website.status_code}` : em.website.error}
                  {em.website.parked && <span className="text-rose-700"> (parked: {em.website.parked})</span>}
                  <span className="text-zinc-400"> ({formatDuration(em.website.duration_ms)})</span>
                </li>
              )}
              {em.skipped?.map((s) => (
                <li key={s} className="text-zinc-400">
                  {s}
                </li>
              ))}
            </ul>
            {lead.enrichment.enrichment_errors.length > 0 && (
              <ul className="space-y-0.5 text-xs text-rose-700">
                {lead.enrichment.enrichment_errors.map((x) => (
                  <li key={x}>• {x}</li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <p className="text-sm text-zinc-400">Not run yet.</p>
        )}
      </Section>

      <Section title="Raw input" aside={<span className="text-xs text-zinc-400">{lead.raw_text.length.toLocaleString()} chars</span>}>
        <pre className="max-h-64 overflow-auto rounded-md bg-zinc-50 p-3 font-sans text-sm leading-relaxed break-words whitespace-pre-wrap text-zinc-800 ring-1 ring-inset ring-zinc-200">
          {lead.raw_text}
        </pre>
        {lead.duplicate_count > 0 && (
          <p className="mt-2 text-xs text-zinc-500">
            The same text arrived {lead.duplicate_count} more time{lead.duplicate_count > 1 ? "s" : ""} (last {timeAgo(lead.last_duplicate_at)}); those
            submissions returned this lead instead of creating new ones.
          </p>
        )}
      </Section>

      <Section title="Execution trace" aside={<TotalTime events={lead.events} />}>
        <Timeline events={lead.events} />
      </Section>

      {xm.attempts && xm.attempts.length > 0 && (
        <Section title="LLM calls">
          <table className="w-full text-left text-xs">
            <thead className="text-zinc-400">
              <tr>
                <th className="py-1 pr-2 font-medium">Model</th>
                <th className="py-1 pr-2 font-medium">Outcome</th>
                <th className="py-1 font-medium">Latency</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {xm.attempts.map((a, i) => (
                <tr key={i}>
                  <td className="py-1.5 pr-2 font-mono text-zinc-700">{a.model}</td>
                  <td className={cx("py-1.5 pr-2", a.outcome === "ok" ? "text-emerald-700" : "text-rose-700")}>
                    {a.outcome}
                    {a.status ? ` (HTTP ${a.status})` : ""}
                    {a.detail ? <span className="block text-zinc-500">{a.detail}</span> : null}
                  </td>
                  <td className="py-1.5 tabular-nums text-zinc-500">{formatDuration(a.latency_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {xm.repairs && xm.repairs.length > 0 && <p className="mt-2 text-xs text-amber-700">Repairs: {xm.repairs.join("; ")}</p>}
          {xm.truncated_input && <p className="mt-1 text-xs text-zinc-500">Long input: the model saw the first 6,000 and last 2,000 characters.</p>}
          {xm.raw_output && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-zinc-500 hover:text-zinc-800">Raw model output</summary>
              <pre className="mt-1 max-h-60 overflow-auto rounded-md bg-zinc-950 p-3 font-mono text-[12px] whitespace-pre-wrap text-zinc-100">{xm.raw_output}</pre>
            </details>
          )}
        </Section>
      )}

      <Deliveries lead={lead} onChanged={onChanged} />

      <Section title="API response">
        <details>
          <summary className="cursor-pointer text-xs text-zinc-500 hover:text-zinc-800">Show the JSON returned by POST /api/ingest for this lead</summary>
          <div className="mt-2">
            <JsonBlock
              value={{
                lead_id: lead.id,
                status: lead.status,
                extracted: lead.extracted,
                enrichment: lead.enrichment,
                routing_reason: lead.routing_reason,
              }}
            />
          </div>
        </details>
      </Section>
    </>
  );
}

function Actions({
  lead,
  stuck,
  editing,
  onEdit,
  onChanged,
}: {
  lead: LeadDetail;
  stuck: boolean;
  editing: boolean;
  onEdit: () => void;
  onChanged: (next?: LeadDetail) => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function run(action: "approve" | "reject" | "rerun") {
    setBusy(action);
    setErr(null);
    try {
      const out = await postJson<LeadDetail | { lead: LeadDetail }>(`/api/leads/${lead.id}/${action}`, action === "rerun" ? {} : { note: note || undefined });
      await onChanged("lead" in out ? out.lead : out);
      setNote("");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  if (lead.status === "NEEDS_REVIEW") {
    return (
      <div className="border-t border-amber-200 bg-amber-50/60 px-5 py-4">
        <h3 className="text-xs font-semibold tracking-wide text-amber-900 uppercase">Your call</h3>
        <p className="mt-1 text-xs text-amber-900/80">
          Fix any fields first if needed (changing the email or domain re-runs the live checks). Approving sends the lead to the webhook.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            placeholder="Optional note for the trace"
            className="min-w-0 flex-1 rounded-md border-0 px-2.5 py-1.5 text-sm ring-1 ring-inset ring-amber-300 placeholder:text-zinc-400 focus:ring-2 focus:ring-amber-600"
          />
          <Button variant="success" loading={busy === "approve"} disabled={!!busy || editing} onClick={() => run("approve")}>
            Approve
          </Button>
          <Button variant="danger" loading={busy === "reject"} disabled={!!busy || editing} onClick={() => run("reject")}>
            Reject
          </Button>
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={onEdit} disabled={editing || !!busy || !lead.extracted}>
            Edit fields
          </Button>
          <Button size="sm" variant="ghost" loading={busy === "rerun"} disabled={!!busy || editing} onClick={() => run("rerun")} title="Run extraction, verification and routing again (e.g. after an LLM outage)">
            Re-run pipeline
          </Button>
        </div>
        {err && (
          <div className="mt-2">
            <ErrorNote>{err}</ErrorNote>
          </div>
        )}
      </div>
    );
  }
  if (stuck) {
    return (
      <div className="border-t border-zinc-100 px-5 py-3">
        <p className="text-sm text-zinc-600">This lead has been processing for over 2.5 minutes; the worker was probably recycled.</p>
        <Button className="mt-2" size="sm" loading={busy === "rerun"} onClick={() => run("rerun")}>
          Re-run pipeline
        </Button>
        {err && <ErrorNote>{err}</ErrorNote>}
      </div>
    );
  }
  if (lead.reviewed_at && (lead.status === "APPROVED" || lead.status === "REJECTED")) {
    return (
      <div className="border-t border-zinc-100 px-5 py-3 text-xs text-zinc-500">
        {lead.status === "APPROVED" ? "Approved" : "Rejected"} by a reviewer {timeAgo(lead.reviewed_at)}.
      </div>
    );
  }
  return null;
}

type EditState = Record<"contact_name" | "email" | "company_name" | "company_domain" | "budget" | "summary" | "intent" | "urgency", string>;

function EditForm({ lead, extracted, onCancel, onSaved }: { lead: LeadDetail; extracted: Extracted; onCancel: () => void; onSaved: (next: LeadDetail) => Promise<void> }) {
  const initial: EditState = {
    contact_name: extracted.contact_name ?? "",
    email: extracted.email ?? "",
    company_name: extracted.company_name ?? "",
    company_domain: extracted.company_domain ?? "",
    budget: extracted.budget ?? "",
    summary: extracted.summary ?? "",
    intent: extracted.intent,
    urgency: extracted.urgency,
  };
  const [form, setForm] = useState<EditState>(initial);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof EditState) => (ev: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: ev.target.value }));

  async function save(ev: FormEvent) {
    ev.preventDefault();
    const patch: Record<string, string | null> = {};
    for (const k of Object.keys(form) as (keyof EditState)[]) {
      if (form[k].trim() === initial[k].trim()) continue;
      patch[k] = k === "intent" || k === "urgency" || k === "summary" ? form[k].trim() : form[k].trim() || null;
    }
    if (Object.keys(patch).length === 0) return onCancel();
    setSaving(true);
    setErr(null);
    try {
      const out = await fetchJson<{ lead: LeadDetail }>(`/api/leads/${lead.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      await onSaved(out.lead);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const input = "mt-1 block w-full rounded-md border-0 px-2.5 py-1.5 text-sm ring-1 ring-inset ring-zinc-300 focus:ring-2 focus:ring-zinc-900";
  const label = "text-[11px] font-medium tracking-wide text-zinc-500 uppercase";
  return (
    <form onSubmit={save} className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        {(["contact_name", "email", "company_name", "company_domain", "budget"] as const).map((k) => (
          <label key={k} className="block">
            <span className={label}>{k.replace(/_/g, " ")}</span>
            <input value={form[k]} onChange={set(k)} className={input} placeholder="null" />
          </label>
        ))}
        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className={label}>Intent</span>
            <select value={form.intent} onChange={set("intent")} className={input}>
              {INTENTS.map((i) => (
                <option key={i}>{i}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className={label}>Urgency</span>
            <select value={form.urgency} onChange={set("urgency")} className={input}>
              {URGENCIES.map((u) => (
                <option key={u}>{u}</option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <label className="block">
        <span className={label}>Summary</span>
        <textarea value={form.summary} onChange={set("summary")} rows={2} maxLength={500} className={input} />
      </label>
      {err && <ErrorNote>{err}</ErrorNote>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="primary" loading={saving}>
          Save changes
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const STEP_LABELS: Record<string, string> = {
  received: "Received",
  screening: "Screening",
  extraction: "LLM extraction",
  validation: "Validation",
  grounding: "Grounding",
  "enrichment.mx": "MX check",
  "enrichment.website": "Website check",
  enrichment: "Enrichment",
  routing: "Routing",
  completed: "Completed",
  duplicate: "Duplicate",
  rerun: "Re-run",
  "review.edit": "Review edit",
  "review.decision": "Review decision",
  webhook: "Webhook",
  pipeline: "Pipeline",
};

function TotalTime({ events }: { events: LeadEvent[] }) {
  const done = [...events].reverse().find((e) => e.step === "completed");
  return done?.duration_ms != null ? <span className="text-xs text-zinc-400">pipeline {formatDuration(done.duration_ms)}</span> : null;
}

function Timeline({ events }: { events: LeadEvent[] }) {
  if (events.length === 0) return <p className="text-sm text-zinc-400">No events yet.</p>;
  const dot = { info: "bg-zinc-300", warn: "bg-amber-500", error: "bg-rose-500" } as const;
  return (
    <ol>
      {events.map((ev, i) => (
        <li key={ev.id} className="flex gap-3">
          <div className="flex flex-col items-center">
            <span className={cx("mt-1.5 h-2 w-2 shrink-0 rounded-full", dot[ev.level])} />
            {i < events.length - 1 && <span className="w-px flex-1 bg-zinc-200" />}
          </div>
          <div className="min-w-0 flex-1 pb-3">
            <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
              <span className="font-mono text-zinc-400">{clockTime(ev.at)}</span>
              <span className="font-semibold text-zinc-800">{STEP_LABELS[ev.step] ?? ev.step}</span>
              {ev.duration_ms != null && <span className="text-zinc-400 tabular-nums">{formatDuration(ev.duration_ms)}</span>}
            </div>
            <p className={cx("mt-0.5 text-sm break-words", ev.level === "error" ? "text-rose-700" : ev.level === "warn" ? "text-amber-800" : "text-zinc-700")}>
              {ev.message}
            </p>
            {ev.data != null && (
              <details className="mt-1">
                <summary className="cursor-pointer text-xs text-zinc-400 hover:text-zinc-700">details</summary>
                <div className="mt-1">
                  <JsonBlock value={ev.data} maxHeight="max-h-60" />
                </div>
              </details>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

function Deliveries({ lead, onChanged }: { lead: LeadDetail; onChanged: (next?: LeadDetail) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const deliverable = lead.status === "AUTO_QUALIFIED" || lead.status === "APPROVED";
  if (!deliverable && lead.deliveries.length === 0) return null;

  async function retry() {
    setBusy(true);
    setErr(null);
    try {
      const out = await postJson<{ lead: LeadDetail }>(`/api/leads/${lead.id}/retry-webhook`);
      await onChanged(out.lead);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section
      title="Webhook deliveries"
      aside={
        <div className="flex items-center gap-2">
          <WebhookBadge status={lead.webhook_status} />
          {deliverable && (
            <Button size="sm" onClick={retry} loading={busy} disabled={lead.webhook_status === "PENDING"}>
              {lead.webhook_status === "DELIVERED" ? "Send again" : "Retry webhook"}
            </Button>
          )}
        </div>
      }
    >
      {err && <ErrorNote>{err}</ErrorNote>}
      {lead.webhook_status === "NOT_CONFIGURED" && (
        <p className="text-sm text-amber-800">No webhook URL is configured. Add one in Settings, then retry.</p>
      )}
      {lead.deliveries.length === 0 ? (
        lead.webhook_status === "PENDING" ? (
          <p className="flex items-center gap-2 text-sm text-zinc-500">
            <Spinner className="h-3.5 w-3.5" /> Sending…
          </p>
        ) : null
      ) : (
        <ul className="divide-y divide-zinc-100">
          {lead.deliveries.map((d) => (
            <DeliveryRow key={d.id} d={d} />
          ))}
        </ul>
      )}
    </Section>
  );
}

function DeliveryRow({ d }: { d: WebhookDelivery }) {
  return (
    <li className="flex items-start gap-2 py-2 text-xs">
      <Check ok={d.success} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap gap-x-2 text-zinc-700">
          <span className="font-medium">{d.success ? `Delivered (HTTP ${d.status_code})` : d.status_code ? `HTTP ${d.status_code}` : "Failed"}</span>
          <span className="text-zinc-400">
            {d.trigger.replace(/_/g, " ")} · attempt {d.attempt} · {formatDuration(d.duration_ms)} · {timeAgo(d.at)}
          </span>
        </div>
        {d.target && <div className="truncate font-mono text-zinc-400">{d.target}</div>}
        {d.error && <div className="text-rose-700">{d.error}</div>}
        {d.response_excerpt && !d.success && <div className="truncate text-zinc-500">{d.response_excerpt}</div>}
      </div>
    </li>
  );
}
