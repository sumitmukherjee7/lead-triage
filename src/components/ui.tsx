"use client";

import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { Enrichment, Intent, LeadStatus, Urgency, WebhookStatus } from "@/lib/types";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export const STATUS_META: Record<LeadStatus, { label: string; className: string; dot: string }> = {
  AUTO_QUALIFIED: { label: "Auto-qualified", className: "bg-emerald-50 text-emerald-800 ring-emerald-600/20", dot: "bg-emerald-500" },
  NEEDS_REVIEW: { label: "Needs review", className: "bg-amber-50 text-amber-800 ring-amber-600/25", dot: "bg-amber-500" },
  APPROVED: { label: "Approved", className: "bg-sky-50 text-sky-800 ring-sky-600/20", dot: "bg-sky-500" },
  REJECTED: { label: "Rejected", className: "bg-rose-50 text-rose-800 ring-rose-600/20", dot: "bg-rose-500" },
  PROCESSING: { label: "Processing", className: "bg-zinc-100 text-zinc-700 ring-zinc-500/20", dot: "bg-zinc-400 animate-pulse" },
};

export function StatusBadge({ status, size = "sm" }: { status: LeadStatus; size?: "sm" | "md" }) {
  const m = STATUS_META[status] ?? STATUS_META.PROCESSING;
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 rounded-full font-medium ring-1 ring-inset whitespace-nowrap",
        size === "md" ? "px-2.5 py-1 text-sm" : "px-2 py-0.5 text-xs",
        m.className,
      )}
    >
      <span className={cx("h-1.5 w-1.5 rounded-full", m.dot)} />
      {m.label}
    </span>
  );
}

const WEBHOOK_META: Record<WebhookStatus, { label: string; className: string }> = {
  PENDING: { label: "Sending…", className: "text-zinc-500" },
  DELIVERED: { label: "Delivered", className: "text-emerald-700" },
  FAILED: { label: "Failed", className: "text-rose-700 font-medium" },
  NOT_CONFIGURED: { label: "No URL set", className: "text-amber-700" },
};

export function WebhookBadge({ status }: { status: WebhookStatus | null }) {
  if (!status) return <span className="text-zinc-300">—</span>;
  const m = WEBHOOK_META[status];
  return <span className={cx("text-xs whitespace-nowrap", m.className)}>{m.label}</span>;
}

export function Chip({ children, tone = "zinc", title }: { children: ReactNode; tone?: "zinc" | "green" | "red" | "amber" | "blue"; title?: string }) {
  const tones = {
    zinc: "bg-zinc-100 text-zinc-700",
    green: "bg-emerald-50 text-emerald-700",
    red: "bg-rose-50 text-rose-700",
    amber: "bg-amber-50 text-amber-800",
    blue: "bg-sky-50 text-sky-700",
  };
  return (
    <span title={title} className={cx("inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium", tones[tone])}>
      {children}
    </span>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" | "danger" | "success"; loading?: boolean; size?: "sm" | "md" };

export function Button({ variant = "secondary", loading, size = "md", className, children, disabled, ...rest }: ButtonProps) {
  const variants = {
    primary: "bg-zinc-900 text-white hover:bg-zinc-800 shadow-sm",
    secondary: "bg-white text-zinc-800 ring-1 ring-inset ring-zinc-300 hover:bg-zinc-50 shadow-sm",
    ghost: "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900",
    danger: "bg-white text-rose-700 ring-1 ring-inset ring-rose-300 hover:bg-rose-50 shadow-sm",
    success: "bg-emerald-600 text-white hover:bg-emerald-500 shadow-sm",
  };
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-900",
        size === "sm" ? "px-2.5 py-1 text-xs" : "px-3.5 py-2 text-sm",
        variants[variant],
        className,
      )}
    >
      {loading && <Spinner className="h-3.5 w-3.5" />}
      {children}
    </button>
  );
}

export function Spinner({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={cx("animate-spin", className)} viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M22 12a10 10 0 0 0-10-10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="border-t border-zinc-100 px-5 py-4">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Field({ label, value, mono }: { label: string; value: ReactNode; mono?: boolean }) {
  const empty = value === null || value === undefined || value === "";
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium uppercase tracking-wide text-zinc-400">{label}</dt>
      <dd className={cx("mt-0.5 truncate text-sm", empty ? "text-zinc-300 italic" : "text-zinc-900", mono && "font-mono text-[13px]")} title={typeof value === "string" ? value : undefined}>
        {empty ? "null" : value}
      </dd>
    </div>
  );
}

export function JsonBlock({ value, maxHeight = "max-h-72" }: { value: unknown; maxHeight?: string }) {
  return (
    <pre className={cx("overflow-auto rounded-md bg-zinc-950 p-3 font-mono text-[12px] leading-relaxed text-zinc-100", maxHeight)}>
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard blocked */
        }
      }}
    >
      {copied ? "Copied" : label}
    </Button>
  );
}

export function Check({ ok }: { ok: boolean }) {
  return ok ? (
    <svg viewBox="0 0 20 20" className="h-4 w-4 shrink-0 text-emerald-600" fill="currentColor" aria-label="passed">
      <path fillRule="evenodd" d="M16.7 5.3a1 1 0 0 1 0 1.4l-7.5 7.5a1 1 0 0 1-1.4 0L3.3 9.7a1 1 0 1 1 1.4-1.4l3.8 3.8 6.8-6.8a1 1 0 0 1 1.4 0Z" clipRule="evenodd" />
    </svg>
  ) : (
    <svg viewBox="0 0 20 20" className="h-4 w-4 shrink-0 text-rose-500" fill="currentColor" aria-label="failed">
      <path fillRule="evenodd" d="M5.3 5.3a1 1 0 0 1 1.4 0L10 8.6l3.3-3.3a1 1 0 1 1 1.4 1.4L11.4 10l3.3 3.3a1 1 0 0 1-1.4 1.4L10 11.4l-3.3 3.3a1 1 0 0 1-1.4-1.4L8.6 10 5.3 6.7a1 1 0 0 1 0-1.4Z" clipRule="evenodd" />
    </svg>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return <div className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-inset ring-rose-200">{children}</div>;
}

const INTENT_TONE: Record<Intent, "green" | "blue" | "amber" | "red" | "zinc"> = {
  SALES: "green",
  PARTNERSHIP: "blue",
  SUPPORT: "amber",
  SPAM: "red",
  UNKNOWN: "zinc",
};

export function IntentChip({ intent }: { intent: Intent | null }) {
  if (!intent) return <span className="text-zinc-300">—</span>;
  return <Chip tone={INTENT_TONE[intent]}>{intent.charAt(0) + intent.slice(1).toLowerCase()}</Chip>;
}

export function UrgencyLabel({ urgency }: { urgency: Urgency | null }) {
  if (!urgency) return null;
  const cls = urgency === "HIGH" ? "text-rose-700" : urgency === "MEDIUM" ? "text-amber-700" : "text-zinc-500";
  return <span className={cx("text-xs font-medium", cls)}>{urgency.charAt(0) + urgency.slice(1).toLowerCase()} urgency</span>;
}

export function ConfidenceMeter({ value, threshold = 0.75 }: { value: number | null; threshold?: number }) {
  if (value === null || value === undefined) return <span className="text-zinc-300">—</span>;
  const pct = Math.max(0, Math.min(1, value)) * 100;
  const color = value >= threshold ? "bg-emerald-500" : value >= 0.5 ? "bg-amber-500" : "bg-rose-500";
  return (
    <div className="flex items-center gap-2" title={`Model confidence ${value.toFixed(2)} (auto-qualify needs ≥ ${threshold})`}>
      <div className="h-1.5 w-12 overflow-hidden rounded-full bg-zinc-200">
        <div className={cx("h-full rounded-full", color)} style={{ width: `${pct}%` }} />
      </div>
      <span className="font-mono text-xs tabular-nums text-zinc-700">{value.toFixed(2)}</span>
    </div>
  );
}

/** Compact verdicts for the live enrichment block. */
export function EnrichmentChips({ enrichment, email, domain }: { enrichment: Enrichment | null; email: string | null; domain: string | null }) {
  if (!enrichment) return null;
  const e = enrichment;
  return (
    <div className="flex flex-wrap gap-1.5">
      {email ? (
        <Chip tone={e.domain_valid ? "green" : "red"} title="MX lookup on the email domain">
          {e.domain_valid ? "Email domain accepts mail (MX)" : "Email domain not verified"}
        </Chip>
      ) : (
        <Chip tone="zinc">No email to verify</Chip>
      )}
      {e.is_free_email && <Chip tone="amber">Free / personal email</Chip>}
      {domain ? (
        <Chip tone={e.website_live ? "green" : "red"} title="HTTP check of the company domain">
          {e.website_live ? `Website live (HTTP ${e.website_status_code ?? "?"})` : "Website not live"}
        </Chip>
      ) : (
        <Chip tone="zinc">No company domain</Chip>
      )}
      {e.website_title && (
        <Chip title={e.website_title}>
          “{e.website_title.length > 48 ? `${e.website_title.slice(0, 47)}…` : e.website_title}”
        </Chip>
      )}
    </div>
  );
}
