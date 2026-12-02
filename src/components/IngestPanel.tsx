"use client";

import { useState } from "react";
import { ApiDocs } from "@/components/ApiDocs";
import { BulkUpload } from "@/components/BulkUpload";
import { SingleLeadForm } from "@/components/SingleLeadForm";
import { cx } from "@/components/ui";

type Tab = "single" | "bulk" | "api";

const TABS: { key: Tab; label: string }[] = [
  { key: "single", label: "Single lead" },
  { key: "bulk", label: "Bulk CSV" },
  { key: "api", label: "API" },
];

export function IngestPanel({ onOpenLead }: { onOpenLead: (id: string) => void }) {
  const [tab, setTab] = useState<Tab>("single");
  return (
    <section className="rounded-xl bg-white shadow-sm ring-1 ring-zinc-200">
      <div className="flex items-center gap-1 border-b border-zinc-200 px-3" role="tablist" aria-label="Ingest">
        {TABS.map((t) => (
          <button
            key={t.key}
            role="tab"
            aria-selected={tab === t.key}
            onClick={() => setTab(t.key)}
            className={cx("relative px-3 py-3 text-sm font-medium transition-colors", tab === t.key ? "text-zinc-900" : "text-zinc-500 hover:text-zinc-800")}
          >
            {t.label}
            {tab === t.key && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-zinc-900" />}
          </button>
        ))}
      </div>
      {/* Panels stay mounted so a running batch or a typed lead survives tab switches. */}
      <div className="p-5">
        <div role="tabpanel" hidden={tab !== "single"}>
          <SingleLeadForm onOpenLead={onOpenLead} />
        </div>
        <div role="tabpanel" hidden={tab !== "bulk"}>
          <BulkUpload onOpenLead={onOpenLead} />
        </div>
        <div role="tabpanel" hidden={tab !== "api"}>
          <ApiDocs />
        </div>
      </div>
    </section>
  );
}
