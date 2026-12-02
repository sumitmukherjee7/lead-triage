"use client";

import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import useSWR, { useSWRConfig } from "swr";
import { formatDuration, isLeadsKey, swrFetcher, timeAgo, useNow, usePolledSWR } from "@/lib/client";
import type { BatchRow, BatchRowStatus, BatchSummary, LeadStatus } from "@/lib/types";
import { Button, Chip, ErrorNote, Spinner, StatusBadge, cx } from "@/components/ui";

interface BatchResponse {
  batch: BatchSummary;
  rows: BatchRow[];
  resumed?: boolean;
}

type UploadError = { code: string; message: string };

export function BulkUpload({ onOpenLead }: { onOpenLead: (id: string) => void }) {
  const { mutate } = useSWRConfig();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [error, setError] = useState<UploadError | null>(null);
  const [batchId, setBatchId] = useState<string | null>(null);
  const { data: recent } = useSWR<{ batches: BatchSummary[] }>("/api/batches", swrFetcher);

  async function upload(file: Blob, filename: string) {
    setUploading(filename);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file, filename);
      const res = await fetch("/api/batches", { method: "POST", body: form });
      const body = await res.json().catch(() => null);
      if (res.status === 202 && body?.batch?.id) {
        await mutate(`/api/batches/${body.batch.id}`, body, { revalidate: false });
        setBatchId(body.batch.id);
        void mutate("/api/batches");
      } else {
        setError({ code: body?.error?.code ?? `HTTP_${res.status}`, message: body?.error?.message ?? `Upload failed (HTTP ${res.status}).` });
      }
    } catch (err) {
      setError({ code: "NETWORK_ERROR", message: `Could not reach the server: ${(err as Error).message}` });
    } finally {
      setUploading(null);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function uploadSample() {
    try {
      const res = await fetch("/sample-leads.csv", { cache: "no-store" });
      await upload(await res.blob(), "sample-leads.csv");
    } catch (err) {
      setError({ code: "NETWORK_ERROR", message: (err as Error).message });
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void upload(file, file.name);
  }

  const onCompleted = useCallback(() => {
    void mutate(isLeadsKey);
    void mutate("/api/batches");
  }, [mutate]);

  return (
    <div className="space-y-5">
      <div className="grid gap-4 lg:grid-cols-[1fr_auto]">
        <label
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
          className={cx(
            "flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed px-6 py-7 text-center transition-colors",
            dragOver ? "border-zinc-900 bg-zinc-50" : "border-zinc-300 hover:border-zinc-400 hover:bg-zinc-50",
          )}
        >
          <input
            ref={inputRef}
            type="file"
            accept=".csv,text/csv"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void upload(f, f.name);
            }}
          />
          {uploading ? (
            <span className="flex items-center gap-2 text-sm text-zinc-700">
              <Spinner /> Validating {uploading}…
            </span>
          ) : (
            <>
              <span className="text-sm font-medium text-zinc-900">Drop a CSV here or click to choose a file</span>
              <span className="text-xs text-zinc-500">
                Columns: <code className="font-mono">source, raw_text, external_id</code> · up to 200 rows · 1 MB
              </span>
            </>
          )}
        </label>
        <div className="flex flex-row gap-2 lg:w-52 lg:flex-col lg:justify-center">
          <Button variant="primary" onClick={uploadSample} disabled={!!uploading}>
            Run the sample CSV
          </Button>
          <a
            href="/sample-leads.csv"
            download
            className="inline-flex items-center justify-center rounded-md px-3.5 py-2 text-sm font-medium text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
          >
            Download sample CSV
          </a>
        </div>
      </div>

      {error && (
        <ErrorNote>
          <span className="font-mono text-xs font-semibold">{error.code}</span>
          <span className="block">{error.message}</span>
        </ErrorNote>
      )}

      {batchId && <BatchProgress key={batchId} id={batchId} onOpenLead={onOpenLead} onCompleted={onCompleted} />}

      {recent && recent.batches.length > 0 && (
        <div>
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-500">Recent uploads</h4>
          <ul className="flex flex-wrap gap-2">
            {recent.batches.map((b) => (
              <li key={b.id}>
                <button
                  onClick={() => setBatchId(b.id)}
                  className={cx(
                    "rounded-md px-2.5 py-1.5 text-left text-xs ring-1 ring-inset transition-colors",
                    b.id === batchId ? "bg-zinc-900 text-white ring-zinc-900" : "bg-white text-zinc-700 ring-zinc-200 hover:bg-zinc-50",
                  )}
                >
                  <span className="font-medium">{b.filename ?? "upload.csv"}</span>
                  <span className={b.id === batchId ? "text-zinc-300" : "text-zinc-400"}>
                    {" "}
                    · {b.total_rows} rows · {b.status === "completed" ? timeAgo(b.created_at) : b.status}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const batchRunning = (d: BatchResponse) => d.batch.status !== "completed";

const ROW_STATUS_ORDER: BatchRowStatus[] = ["queued", "processing", "done", "duplicate", "invalid", "failed"];
const OUTCOME_ORDER: LeadStatus[] = ["AUTO_QUALIFIED", "NEEDS_REVIEW", "REJECTED", "APPROVED"];

function BatchProgress({ id, onOpenLead, onCompleted }: { id: string; onOpenLead: (id: string) => void; onCompleted: () => void }) {
  const { mutate } = useSWRConfig();
  const now = useNow(1000);
  const { data, error } = usePolledSWR<BatchResponse>(`/api/batches/${id}`, batchRunning, 1500);

  const status = data?.batch.status;
  const done = data?.batch.counts.done ?? 0;
  useEffect(() => {
    if (status === "completed") onCompleted();
  }, [status, onCompleted]);
  useEffect(() => {
    if (done > 0) void mutate(isLeadsKey);
  }, [done, mutate]);

  if (error && !data) return <ErrorNote>Could not load batch progress: {(error as Error).message}</ErrorNote>;
  if (!data) {
    return (
      <div className="flex items-center gap-2 text-sm text-zinc-500">
        <Spinner /> Loading batch…
      </div>
    );
  }

  const { batch, rows } = data;
  const c = batch.counts;
  const finished = c.done + c.duplicate + c.invalid + c.failed;
  const pct = batch.total_rows ? Math.round((finished / batch.total_rows) * 100) : 100;
  const runtime =
    batch.started_at && (batch.completed_at || status !== "completed")
      ? (batch.completed_at ? new Date(batch.completed_at).getTime() : now) - new Date(batch.started_at).getTime()
      : null;

  return (
    <div className="space-y-3 rounded-lg ring-1 ring-zinc-200">
      <div className="space-y-2.5 px-4 pt-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-sm font-semibold text-zinc-900">{batch.filename ?? "upload.csv"}</span>
          <Chip tone={status === "completed" ? "green" : "blue"}>
            {status === "completed" ? "Completed" : status === "running" ? "Processing" : "Queued"}
          </Chip>
          <span className="text-xs text-zinc-500">
            {finished}/{batch.total_rows} rows{runtime !== null ? ` · ${formatDuration(runtime)}` : ""} · up to 3 rows in parallel, LLM calls rate-limited
          </span>
          <span className="ml-auto font-mono text-xs text-zinc-400">{batch.id}</span>
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-zinc-100" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className={cx("h-full rounded-full transition-all duration-500", status === "completed" ? "bg-emerald-500" : "bg-zinc-900")} style={{ width: `${pct}%` }} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {ROW_STATUS_ORDER.filter((s) => c[s] > 0).map((s) => (
            <Chip key={s} tone={s === "done" ? "green" : s === "invalid" || s === "failed" ? "red" : s === "duplicate" ? "amber" : "zinc"}>
              {c[s]} {s}
            </Chip>
          ))}
          {OUTCOME_ORDER.filter((s) => batch.outcomes[s]).length > 0 && <span className="mx-1 text-zinc-300">|</span>}
          {OUTCOME_ORDER.filter((s) => batch.outcomes[s]).map((s) => (
            <span key={s} className="inline-flex items-center gap-1 text-xs text-zinc-600">
              <StatusBadge status={s} /> {batch.outcomes[s]}
            </span>
          ))}
        </div>
        {batch.warnings.length > 0 && (
          <ul className="space-y-0.5 text-xs text-amber-800">
            {batch.warnings.map((w) => (
              <li key={w}>⚠ {w}</li>
            ))}
          </ul>
        )}
      </div>

      <div className="max-h-96 overflow-auto border-t border-zinc-200">
        <table className="w-full text-left text-sm">
          <thead className="sticky top-0 bg-zinc-50 text-xs font-medium uppercase tracking-wide text-zinc-500">
            <tr>
              <th className="px-4 py-2">Row</th>
              <th className="px-2 py-2">ID</th>
              <th className="px-2 py-2">Source</th>
              <th className="px-2 py-2">Text</th>
              <th className="px-4 py-2">Result</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100">
            {rows.map((r) => (
              <tr
                key={r.row_number}
                onClick={r.lead_id ? () => onOpenLead(r.lead_id!) : undefined}
                className={cx(r.lead_id && "cursor-pointer hover:bg-zinc-50")}
              >
                <td className="px-4 py-2 align-top font-mono text-xs text-zinc-500" title={r.line_number ? `CSV line ${r.line_number}` : undefined}>
                  {r.row_number}
                </td>
                <td className="max-w-28 truncate px-2 py-2 align-top font-mono text-xs text-zinc-600">{r.external_id ?? "—"}</td>
                <td className="px-2 py-2 align-top text-xs text-zinc-600">{r.source ?? "—"}</td>
                <td className="max-w-md px-2 py-2 align-top">
                  <span className={cx("line-clamp-2 text-xs", r.preview ? "text-zinc-700" : "italic text-zinc-400")}>{r.preview || "(empty)"}</span>
                  {r.warnings.length > 0 && <span className="mt-0.5 block text-xs text-amber-700">⚠ {r.warnings.join("; ")}</span>}
                </td>
                <td className="px-4 py-2 align-top">
                  <RowResult row={r} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RowResult({ row }: { row: BatchRow }) {
  switch (row.status) {
    case "queued":
      return row.error ? (
        <span className="text-xs text-amber-700" title={row.error}>
          Requeued: {row.error.length > 90 ? `${row.error.slice(0, 89)}…` : row.error}
        </span>
      ) : (
        <span className="text-xs text-zinc-400">Queued</span>
      );
    case "processing":
      return (
        <span className="inline-flex items-center gap-1.5 text-xs text-zinc-700">
          <Spinner className="h-3 w-3" /> Processing{row.attempts > 1 ? ` (attempt ${row.attempts})` : ""}
        </span>
      );
    case "done":
      return row.lead_status ? <StatusBadge status={row.lead_status} /> : <span className="text-xs text-zinc-500">Done</span>;
    case "duplicate":
      return (
        <span className="text-xs text-amber-800">
          {row.error ?? "Duplicate"}
          {row.lead_status ? (
            <span className="mt-1 block">
              <StatusBadge status={row.lead_status} />
            </span>
          ) : null}
        </span>
      );
    case "invalid":
    case "failed":
      return (
        <span className="text-xs font-medium text-rose-700">
          {row.status === "invalid" ? "Invalid" : "Failed"}
          {row.error ? <span className="block font-normal">{row.error}</span> : null}
        </span>
      );
  }
}
