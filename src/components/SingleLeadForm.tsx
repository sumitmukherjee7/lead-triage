"use client";

import { useState, type FormEvent } from "react";
import { useSWRConfig } from "swr";
import { isLeadsKey } from "@/lib/client";
import { PRESETS } from "@/lib/samples";
import { SOURCES, type IngestResponse, type KnownSource } from "@/lib/types";
import { Button, Chip, ConfidenceMeter, EnrichmentChips, ErrorNote, Field, IntentChip, JsonBlock, Spinner, StatusBadge, cx } from "@/components/ui";

const MAX_CHARS = 20_000;

type Result = IngestResponse & { warnings?: string[] };
type FormError = { code: string; message: string; leadId?: string };

const SOURCE_LABELS: Record<KnownSource, string> = { email: "Email", form: "Form", dm: "DM", transcript: "Transcript" };

export function SingleLeadForm({ onOpenLead }: { onOpenLead: (id: string) => void }) {
  const { mutate } = useSWRConfig();
  const [source, setSource] = useState<KnownSource>("email");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<FormError | null>(null);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (busy || !text.trim()) return;
    setBusy(true);
    setError(null);
    setResult(null);
    setElapsed(0);
    const started = performance.now();
    const timer = window.setInterval(() => setElapsed((performance.now() - started) / 1000), 100);
    try {
      const res = await fetch("/api/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Ingest-Channel": "ui" },
        body: JSON.stringify({ source, raw_text: text }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.lead_id) {
        setResult(body as Result);
        void mutate(isLeadsKey);
      } else {
        setError({
          code: body?.error?.code ?? `HTTP_${res.status}`,
          message: body?.error?.message ?? `Request failed with HTTP ${res.status}.`,
          leadId: body?.error?.lead_id,
        });
      }
    } catch (err) {
      setError({ code: "NETWORK_ERROR", message: `Could not reach the server: ${(err as Error).message}` });
    } finally {
      window.clearInterval(timer);
      setElapsed((performance.now() - started) / 1000);
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <form onSubmit={submit} className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded-lg bg-zinc-100 p-0.5" role="radiogroup" aria-label="Source">
            {SOURCES.map((s) => (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={source === s}
                onClick={() => setSource(s)}
                className={cx(
                  "rounded-md px-3 py-1 text-sm font-medium transition-colors",
                  source === s ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800",
                )}
              >
                {SOURCE_LABELS[s]}
              </button>
            ))}
          </div>
          <span className={cx("text-xs tabular-nums", text.length > MAX_CHARS ? "font-medium text-rose-600" : "text-zinc-400")}>
            {text.length.toLocaleString()} / {MAX_CHARS.toLocaleString()}
          </span>
        </div>

        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit();
          }}
          rows={8}
          placeholder="Paste a raw email, form submission, DM or call transcript…"
          className="block w-full resize-y rounded-lg border-0 bg-white px-3 py-2.5 text-sm text-zinc-900 shadow-sm ring-1 ring-inset ring-zinc-300 placeholder:text-zinc-400 focus:ring-2 focus:ring-inset focus:ring-zinc-900"
        />

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs font-medium text-zinc-500">Try:</span>
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              title={p.hint}
              onClick={() => {
                setSource(p.source);
                setText(p.text);
                setResult(null);
                setError(null);
              }}
              className="rounded-full bg-zinc-100 px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-200"
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 pt-1">
          <Button type="submit" variant="primary" loading={busy} disabled={!text.trim() || text.length > MAX_CHARS}>
            {busy ? "Processing…" : "Process lead"}
          </Button>
          <span className="text-xs text-zinc-400">
            {busy ? `${elapsed.toFixed(1)} s · extracting, verifying, routing` : "Ctrl/⌘ + Enter"}
          </span>
        </div>
      </form>

      <div className="min-h-48 rounded-lg bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-200">
        {busy ? (
          <PipelineProgress elapsed={elapsed} />
        ) : error ? (
          <div className="space-y-2">
            <ErrorNote>
              <span className="font-mono text-xs font-semibold">{error.code}</span>
              <span className="block">{error.message}</span>
            </ErrorNote>
            {error.leadId && (
              <Button size="sm" onClick={() => onOpenLead(error.leadId!)}>
                Open the lead being processed
              </Button>
            )}
          </div>
        ) : result ? (
          <ResultCard r={result} elapsed={elapsed} onOpen={() => onOpenLead(result.lead_id)} />
        ) : (
          <div className="flex h-full flex-col justify-center gap-2 text-sm text-zinc-500">
            <p className="font-medium text-zinc-700">What happens when you submit</p>
            <ol className="list-decimal space-y-1 pl-5">
              <li>An LLM extracts contact, company, intent, urgency and budget (with failover across providers).</li>
              <li>Every value is checked against the text, so invented emails or domains are dropped.</li>
              <li>The email domain&apos;s MX records and the company website are verified live.</li>
              <li>Deterministic rules route it to Auto-qualified, Needs review or Rejected, with reasons.</li>
            </ol>
          </div>
        )}
      </div>
    </div>
  );
}

function PipelineProgress({ elapsed }: { elapsed: number }) {
  const steps = [
    { label: "Validating input", at: 0 },
    { label: "Extracting fields with the LLM", at: 0.3 },
    { label: "Verifying email domain and website", at: 2.5 },
    { label: "Routing", at: 4.5 },
  ];
  const current = steps.reduce((acc, s, i) => (elapsed >= s.at ? i : acc), 0);
  return (
    <ul className="space-y-2 text-sm">
      {steps.map((s, i) => (
        <li key={s.label} className={cx("flex items-center gap-2", i < current ? "text-zinc-400" : i === current ? "text-zinc-900" : "text-zinc-300")}>
          {i === current ? <Spinner className="h-3.5 w-3.5" /> : <span className="inline-block h-3.5 w-3.5 text-center text-xs">{i < current ? "✓" : "·"}</span>}
          {s.label}
        </li>
      ))}
      <li className="pt-1 text-xs text-zinc-400">
        {elapsed.toFixed(1)} s{elapsed > 12 ? " · a provider is slow or rate-limited; failing over" : ""}
      </li>
    </ul>
  );
}

function ResultCard({ r, elapsed, onOpen }: { r: Result; elapsed: number; onOpen: () => void }) {
  const [showJson, setShowJson] = useState(false);
  const e = r.extracted;
  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={r.status} size="md" />
        {r.duplicate && <Chip tone="amber">Duplicate: original lead returned</Chip>}
        <span className="ml-auto text-xs tabular-nums text-zinc-400">{elapsed.toFixed(1)} s</span>
      </div>
      <p className="text-sm leading-relaxed text-zinc-800">{r.routing_reason}</p>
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
      <p className="text-sm text-zinc-600">{e.summary}</p>
      <EnrichmentChips enrichment={r.enrichment} email={e.email} domain={e.company_domain} />
      {r.warnings?.length ? <p className="text-xs text-amber-700">Input warnings: {r.warnings.join(" ")}</p> : null}
      <div className="flex flex-wrap gap-2 pt-1">
        <Button size="sm" variant="primary" onClick={onOpen}>
          Open execution trace
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setShowJson((v) => !v)}>
          {showJson ? "Hide" : "Show"} API response
        </Button>
      </div>
      {showJson && <JsonBlock value={r} />}
    </div>
  );
}
