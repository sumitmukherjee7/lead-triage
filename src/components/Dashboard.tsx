"use client";

import { useCallback, useState } from "react";
import { useSearchParams } from "next/navigation";
import useSWR from "swr";
import { swrFetcher } from "@/lib/client";
import { IngestPanel } from "@/components/IngestPanel";
import { LeadDrawer } from "@/components/LeadDrawer";
import { LeadsTable } from "@/components/LeadsTable";
import { SettingsDialog, WEBHOOK_KIND_LABEL, type SettingsView } from "@/components/SettingsDialog";
import { cx } from "@/components/ui";

interface Health {
  ok: boolean;
  database: string;
  database_driver: string | null;
  llm_chain: string[];
  commit: string | null;
}

export function Dashboard() {
  // The open lead lives in the URL (?lead=<id>) so trace links from the API and "Copy link" work.
  const selectedId = useSearchParams().get("lead");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { data: health } = useSWR<Health>("/api/health", swrFetcher, { refreshInterval: 60_000 });
  const { data: settings } = useSWR<SettingsView>("/api/settings", swrFetcher);

  const openLead = useCallback((id: string | null) => {
    const params = new URLSearchParams(window.location.search);
    if (id) params.set("lead", id);
    else params.delete("lead");
    const qs = params.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  }, []);
  const closeLead = useCallback(() => openLead(null), [openLead]);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  const webhook = settings?.webhook;
  return (
    <div className="min-h-screen">
      <header className="border-b border-zinc-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-zinc-900 text-white" aria-hidden>
              <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 5h18l-7 8v5l-4 2v-7L3 5Z" />
              </svg>
            </span>
            <div>
              <h1 className="text-[15px] leading-tight font-semibold text-zinc-900">Lead Triage</h1>
              <p className="text-xs text-zinc-500">Messy inbound in, structured, verified and routed leads out</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <HealthPill health={health} />
            <button
              onClick={() => setSettingsOpen(true)}
              className="inline-flex items-center gap-2 rounded-md bg-white px-3 py-1.5 text-sm font-medium text-zinc-800 shadow-sm ring-1 ring-inset ring-zinc-300 hover:bg-zinc-50"
            >
              <span className={cx("h-2 w-2 rounded-full", webhook?.configured ? "bg-emerald-500" : "bg-amber-400")} />
              Webhook: {webhook ? (webhook.configured && webhook.kind ? WEBHOOK_KIND_LABEL[webhook.kind] : "not set") : "…"}
              <span className="text-zinc-300">|</span>
              Settings
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
        <IngestPanel onOpenLead={openLead} />
        <LeadsTable selectedId={selectedId} onOpen={openLead} />
        <p className="pb-2 text-center text-xs text-zinc-400">
          Rules: auto-qualify only SALES/PARTNERSHIP leads with confidence ≥ 0.75, a business email whose domain accepts mail, and no manipulation
          signals. Spam and empty messages are rejected. Everything else goes to a human.
          {health?.commit ? <span className="font-mono"> · build {health.commit}</span> : null}
        </p>
      </main>

      {selectedId && <LeadDrawer key={selectedId} id={selectedId} onClose={closeLead} />}
      {settingsOpen && <SettingsDialog onClose={closeSettings} />}
    </div>
  );
}

function HealthPill({ health }: { health: Health | undefined }) {
  let tone = "bg-zinc-100 text-zinc-600";
  let dot = "bg-zinc-400";
  let label = "Checking…";
  let title = "";
  if (health) {
    title = `Database: ${health.database_driver ?? "?"} (${health.database})\nLLM chain: ${health.llm_chain.join(" → ") || "none"}`;
    if (health.database !== "ok") {
      tone = "bg-rose-50 text-rose-800";
      dot = "bg-rose-500";
      label = "Database unavailable";
    } else if (health.llm_chain.length === 0) {
      tone = "bg-amber-50 text-amber-800";
      dot = "bg-amber-500";
      label = "No LLM key: rule-based fallback only";
    } else {
      tone = "bg-emerald-50 text-emerald-800";
      dot = "bg-emerald-500";
      const providers = new Set(health.llm_chain.map((m) => m.split(":")[0])).size;
      label = `Online · ${providers} LLM provider${providers > 1 ? "s" : ""} in failover`;
    }
  }
  return (
    <span title={title} className={cx("inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", tone)}>
      <span className={cx("h-1.5 w-1.5 rounded-full", dot)} />
      {label}
    </span>
  );
}
