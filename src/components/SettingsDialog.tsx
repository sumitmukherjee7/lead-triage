"use client";

import { useEffect, useState, type FormEvent } from "react";
import useSWR from "swr";
import { fetchJson, formatDuration, postJson, swrFetcher, timeAgo } from "@/lib/client";
import { Button, Check, Chip, ErrorNote } from "@/components/ui";

export interface SettingsView {
  webhook: { configured: boolean; masked_url: string | null; kind: "discord" | "slack" | "generic" | null };
  llm_chain: string[];
  recent_deliveries: { at: string; trigger: string; target: string | null; success: boolean; status_code: number | null; error: string | null }[];
}

interface TestResult {
  delivered: boolean;
  configured: boolean;
  target: string | null;
  attempts: { status_code: number | null; duration_ms: number; error: string | null }[];
  error: string | null;
}

export const WEBHOOK_KIND_LABEL = { discord: "Discord", slack: "Slack", generic: "JSON" } as const;

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const { data, mutate } = useSWR<SettingsView>("/api/settings", swrFetcher);
  const [url, setUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function save(value: string | null) {
    setSaving(true);
    setErr(null);
    setTest(null);
    try {
      const next = await fetchJson<SettingsView>("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ webhook_url: value }),
      });
      await mutate(next, { revalidate: false });
      setUrl("");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function sendTest() {
    setTesting(true);
    setErr(null);
    try {
      setTest(await postJson<TestResult>("/api/settings/test-webhook"));
      void mutate();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setTesting(false);
    }
  }

  const wh = data?.webhook;
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-zinc-900/30 p-4 pt-[8vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby="settings-title" className="w-full max-w-lg rounded-xl bg-white shadow-xl ring-1 ring-zinc-200">
        <header className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5">
          <h2 id="settings-title" className="text-base font-semibold text-zinc-900">
            Settings
          </h2>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
            ✕
          </Button>
        </header>

        <div className="space-y-6 px-5 py-5">
          <section className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-zinc-900">Outbound webhook</h3>
              <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">
                Auto-qualified leads are POSTed here right away; leads you approve are sent on approval. Discord and Slack webhook URLs get a
                formatted chat message, any other URL (e.g. webhook.site) gets the raw JSON. Up to 3 attempts with backoff; every attempt is
                logged on the lead.
              </p>
            </div>
            <div className="flex items-center gap-2 rounded-md bg-zinc-50 px-3 py-2 text-sm ring-1 ring-inset ring-zinc-200">
              {wh?.configured ? (
                <>
                  <Chip tone="green">{wh.kind ? WEBHOOK_KIND_LABEL[wh.kind] : "Set"}</Chip>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-700" title="Secret part of the URL is hidden">
                    {wh.masked_url}
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => save(null)} disabled={saving}>
                    Remove
                  </Button>
                </>
              ) : (
                <span className="text-amber-800">{data ? "No webhook URL configured." : "Loading…"}</span>
              )}
            </div>
            <form
              className="flex gap-2"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                if (url.trim()) void save(url.trim());
              }}
            >
              <input
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://discord.com/api/webhooks/… or https://webhook.site/…"
                aria-label="Webhook URL"
                className="min-w-0 flex-1 rounded-md border-0 px-2.5 py-1.5 text-sm ring-1 ring-inset ring-zinc-300 placeholder:text-zinc-400 focus:ring-2 focus:ring-zinc-900"
              />
              <Button type="submit" variant="primary" loading={saving} disabled={!url.trim()}>
                {wh?.configured ? "Replace" : "Save"}
              </Button>
            </form>
            {err && <ErrorNote>{err}</ErrorNote>}
            <div className="flex items-center gap-3">
              <Button size="sm" onClick={sendTest} loading={testing} disabled={!wh?.configured}>
                Send test event
              </Button>
              {test && (
                <span className="flex items-center gap-1.5 text-xs">
                  <Check ok={test.delivered} />
                  {test.delivered
                    ? `Delivered (HTTP ${test.attempts[0]?.status_code}) in ${formatDuration(test.attempts[0]?.duration_ms)}`
                    : `Failed: ${test.error ?? "unknown error"}`}
                </span>
              )}
            </div>
            {data && data.recent_deliveries.length > 0 && (
              <div>
                <h4 className="mb-1 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">Recent deliveries</h4>
                <ul className="space-y-1">
                  {data.recent_deliveries.map((d, i) => (
                    <li key={i} className="flex items-center gap-2 text-xs text-zinc-600">
                      <Check ok={d.success} />
                      <span className="font-medium">{d.trigger.replace(/_/g, " ")}</span>
                      <span className="text-zinc-400">{d.status_code ? `HTTP ${d.status_code}` : d.error ? d.error.slice(0, 60) : ""}</span>
                      <span className="ml-auto text-zinc-400">{timeAgo(d.at)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="space-y-2 border-t border-zinc-100 pt-5">
            <h3 className="text-sm font-semibold text-zinc-900">LLM failover chain</h3>
            {data && data.llm_chain.length === 0 ? (
              <p className="text-sm text-amber-800">
                No provider key is configured. Every lead falls back to rule-based extraction and is routed to review.
              </p>
            ) : (
              <ol className="space-y-1">
                {data?.llm_chain.map((m, i) => (
                  <li key={m} className="flex items-center gap-2 text-xs">
                    <span className="flex h-5 w-5 items-center justify-center rounded-full bg-zinc-100 font-medium text-zinc-600">{i + 1}</span>
                    <span className="font-mono text-zinc-800">{m}</span>
                  </li>
                ))}
              </ol>
            )}
            <p className="text-xs text-zinc-500">
              Set through environment variables (GROQ_API_KEY, CEREBRAS_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, optional LLM_CHAIN). Keys are
              never sent to the browser.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
