"use client";

import { useEffect, useState } from "react";
import useSWR from "swr";
import { swrFetcher, timeAgo } from "@/lib/client";
import type { LeadStatus, LeadSummary } from "@/lib/types";
import { ConfidenceMeter, ErrorNote, IntentChip, Spinner, StatusBadge, UrgencyLabel, WebhookBadge, cx } from "@/components/ui";

type Filter = "ALL" | LeadStatus;

const TABS: { key: Filter; label: string }[] = [
  { key: "ALL", label: "All" },
  { key: "AUTO_QUALIFIED", label: "Auto-qualified" },
  { key: "NEEDS_REVIEW", label: "Needs review" },
  { key: "APPROVED", label: "Approved" },
  { key: "REJECTED", label: "Rejected" },
  { key: "PROCESSING", label: "Processing" },
];

const PAGE_SIZE = 100;

interface LeadsResponse {
  leads: LeadSummary[];
  counts: Record<string, number>;
}

/** Poll fast while something is in flight; stable identity so SWR does not reset its timer on re-render. */
const listRefreshInterval = (d?: LeadsResponse) => (d?.leads.some((l) => l.status === "PROCESSING" || l.webhook_status === "PENDING") ? 2000 : 8000);

export function LeadsTable({ selectedId, onOpen }: { selectedId: string | null; onOpen: (id: string) => void }) {
  const [filter, setFilter] = useState<Filter>("ALL");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const viewParams = new URLSearchParams();
  if (filter !== "ALL") viewParams.set("status", filter);
  if (search) viewParams.set("q", search);
  const viewQs = viewParams.toString();
  const exportHref = `/api/leads/export${viewQs ? `?${viewQs}` : ""}`;
  const listParams = new URLSearchParams(viewParams);
  listParams.set("limit", String(PAGE_SIZE));

  const { data, error, isLoading } = useSWR<LeadsResponse>(`/api/leads?${listParams}`, swrFetcher, {
    keepPreviousData: true,
    refreshInterval: listRefreshInterval,
  });
  const counts = data?.counts ?? {};
  const leads = data?.leads ?? [];

  return (
    <section className="rounded-xl bg-white shadow-sm ring-1 ring-zinc-200">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 px-4 py-3">
        <nav className="-mb-px flex flex-wrap gap-1" aria-label="Filter leads by status">
          {TABS.filter((t) => t.key !== "PROCESSING" || (counts.PROCESSING ?? 0) > 0 || filter === "PROCESSING").map((t) => (
            <button
              key={t.key}
              onClick={() => setFilter(t.key)}
              aria-pressed={filter === t.key}
              className={cx(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors",
                filter === t.key ? "bg-zinc-900 text-white" : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900",
              )}
            >
              {t.label}
              <span
                className={cx(
                  "rounded-full px-1.5 text-xs tabular-nums",
                  filter === t.key ? "bg-white/20 text-white" : t.key === "NEEDS_REVIEW" && counts[t.key] ? "bg-amber-100 text-amber-800" : "bg-zinc-100 text-zinc-500",
                )}
              >
                {counts[t.key] ?? 0}
              </span>
            </button>
          ))}
        </nav>
        <div className="flex items-center gap-2">
          <div className="relative">
            <svg className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-zinc-400" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
              <path fillRule="evenodd" d="M9 3.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM2 9a7 7 0 1 1 12.45 4.39l3.08 3.08a.75.75 0 1 1-1.06 1.06l-3.08-3.08A7 7 0 0 1 2 9Z" clipRule="evenodd" />
            </svg>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search name, email, company, text…"
              aria-label="Search leads"
              className="w-64 rounded-md border-0 py-1.5 pr-2 pl-8 text-sm ring-1 ring-inset ring-zinc-300 placeholder:text-zinc-400 focus:ring-2 focus:ring-zinc-900"
            />
          </div>
          <a
            href={exportHref}
            className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-1.5 text-sm font-medium text-zinc-800 shadow-sm ring-1 ring-inset ring-zinc-300 hover:bg-zinc-50"
            title="Download the current view (status filter + search) as CSV"
          >
            Export CSV
          </a>
        </div>
      </div>

      {error && !data ? (
        <div className="p-4">
          <ErrorNote>Could not load leads: {(error as Error).message}</ErrorNote>
        </div>
      ) : isLoading && !data ? (
        <div className="flex items-center gap-2 p-6 text-sm text-zinc-500">
          <Spinner /> Loading leads…
        </div>
      ) : leads.length === 0 ? (
        <div className="px-6 py-12 text-center text-sm text-zinc-500">
          {search || filter !== "ALL" ? "No leads match this view." : "No leads yet. Process one above, run the sample CSV, or POST to /api/ingest."}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50/60 text-xs font-medium uppercase tracking-wide text-zinc-500">
              <tr>
                <th className="px-4 py-2.5">Received</th>
                <th className="px-3 py-2.5">Contact</th>
                <th className="px-3 py-2.5">Company</th>
                <th className="px-3 py-2.5">Intent</th>
                <th className="px-3 py-2.5">Confidence</th>
                <th className="px-3 py-2.5">Status</th>
                <th className="px-3 py-2.5">Webhook</th>
                <th className="hidden px-4 py-2.5 xl:table-cell">Why</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {leads.map((l) => (
                <tr
                  key={l.id}
                  tabIndex={0}
                  onClick={() => onOpen(l.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpen(l.id);
                    }
                  }}
                  className={cx(
                    "cursor-pointer outline-none transition-colors hover:bg-zinc-50 focus-visible:bg-zinc-100",
                    selectedId === l.id && "bg-sky-50 hover:bg-sky-50",
                  )}
                >
                  <td className="px-4 py-3 align-top whitespace-nowrap">
                    <div className="text-zinc-900" title={new Date(l.created_at).toLocaleString()}>
                      {timeAgo(l.created_at)}
                    </div>
                    <div className="text-xs text-zinc-400">
                      {l.source} · {l.channel === "webhook" ? "api" : l.channel}
                    </div>
                  </td>
                  <td className="max-w-56 px-3 py-3 align-top">
                    <div className={cx("truncate", l.contact_name ? "text-zinc-900" : "italic text-zinc-400")}>{l.contact_name ?? "Unknown"}</div>
                    <div className="truncate text-xs text-zinc-500">{l.email ?? "no email"}</div>
                  </td>
                  <td className="max-w-48 px-3 py-3 align-top">
                    <div className={cx("truncate", l.company_name ? "text-zinc-900" : "italic text-zinc-400")}>{l.company_name ?? "—"}</div>
                    <div className="truncate text-xs text-zinc-500">{l.company_domain ?? ""}</div>
                  </td>
                  <td className="px-3 py-3 align-top whitespace-nowrap">
                    <IntentChip intent={l.intent} />
                    <div className="mt-1">
                      <UrgencyLabel urgency={l.urgency} />
                    </div>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <ConfidenceMeter value={l.confidence_score} />
                  </td>
                  <td className="px-3 py-3 align-top whitespace-nowrap">
                    <StatusBadge status={l.status} />
                    {l.duplicate_count > 0 && (
                      <div className="mt-1 text-xs text-zinc-400" title="Identical submissions received after this one">
                        +{l.duplicate_count} duplicate{l.duplicate_count > 1 ? "s" : ""}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3 align-top">
                    <WebhookBadge status={l.webhook_status} />
                  </td>
                  <td className="hidden max-w-sm px-4 py-3 align-top xl:table-cell">
                    <p className="line-clamp-2 text-xs text-zinc-600" title={l.routing_reason ?? undefined}>
                      {l.routing_reason ?? (l.status === "PROCESSING" ? "Pipeline running…" : "—")}
                    </p>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {leads.length === PAGE_SIZE && (
            <p className="border-t border-zinc-100 px-4 py-2 text-xs text-zinc-400">
              Showing the latest {PAGE_SIZE}. Narrow with search or a status tab; Export CSV includes up to 5,000 rows.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
