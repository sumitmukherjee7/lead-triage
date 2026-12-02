// Browser-side helpers for calling our own API.

import { useEffect, useState } from "react";
import useSWR from "swr";

export class ApiError extends Error {
  constructor(public status: number, message: string, public body: unknown) {
    super(message);
  }
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { Accept: "application/json", ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (body as { error?: { message?: string } } | null)?.error?.message ?? `Request failed (HTTP ${res.status})`;
    throw new ApiError(res.status, message, body);
  }
  return body as T;
}

export const swrFetcher = <T,>(url: string) => fetchJson<T>(url);

export function postJson<T>(url: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
  return fetchJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "—";
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 10) return "just now";
  if (diff < 60) return `${Math.floor(diff)}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function clockTime(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleTimeString(undefined, { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

/** SWR key matcher for everything under /api/leads (list views and open lead details). */
export const isLeadsKey = (key: unknown) => typeof key === "string" && key.startsWith("/api/leads");

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Current time that re-renders the caller every `intervalMs` (keeps render functions pure). */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

/**
 * SWR with polling that follows the data: every `fastMs` while `active(data)`
 * holds, otherwise `idleMs` (0 = off). The interval is handed to SWR as a
 * number derived from the data, so it restarts when the data changes (also
 * after a local mutate) but unrelated re-renders do not reset SWR's timer.
 */
export function usePolledSWR<T>(key: string | null, active: (d: T) => boolean, fastMs: number, idleMs = 0) {
  const [fast, setFast] = useState(false);
  const swr = useSWR<T>(key, swrFetcher, { refreshInterval: fast ? fastMs : idleMs });
  const shouldPoll = swr.data !== undefined && active(swr.data);
  if (shouldPoll !== fast) setFast(shouldPoll); // derived state, adjusted during render
  return swr;
}
