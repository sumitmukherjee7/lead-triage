"use client";

import { useSyncExternalStore } from "react";
import { CopyButton } from "@/components/ui";

const subscribe = () => () => {};
const useOrigin = () => useSyncExternalStore(subscribe, () => window.location.origin, () => "https://<your-deployment>");

const ERRORS: [string, string, string][] = [
  ["201", "—", "Lead created and processed (full result in the body)"],
  ["200", "—", "Same text was ingested before: the original lead is returned with \"duplicate\": true"],
  ["400", "INVALID_JSON · INVALID_BODY", "Body is not a JSON object"],
  ["400", "MISSING_RAW_TEXT · INVALID_RAW_TEXT · EMPTY_RAW_TEXT", "raw_text absent, not a string, or blank after cleanup"],
  ["400", "RAW_TEXT_TOO_LONG", "raw_text over 20,000 characters"],
  ["409", "DUPLICATE_IN_PROGRESS", "An identical lead is still processing; retry after Retry-After seconds"],
  ["413", "PAYLOAD_TOO_LARGE", "Request body over 64 KB"],
  ["429", "RATE_LIMITED", "Over 60 requests/minute from one IP; honour Retry-After"],
  ["500 / 503", "PIPELINE_ERROR · DATABASE_UNAVAILABLE", "Unexpected failure; nothing half-written is returned"],
];

export function ApiDocs() {
  const origin = useOrigin();
  const curl = `curl -X POST ${origin}/api/ingest \\
  -H "Content-Type: application/json" \\
  -d '{"source": "email", "raw_text": "Hi, I am Aarav from Northstar Robotics (northstar.ai). Need a custom workflow integration by next month, budget $12k. Reach me at aarav@northstar.ai"}'`;

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-zinc-900">
            <span className="mr-2 rounded bg-emerald-100 px-1.5 py-0.5 font-mono text-xs text-emerald-800">POST</span>
            <span className="font-mono">/api/ingest</span>
          </h3>
          <p className="mt-1 text-sm text-zinc-600">
            Open endpoint (no auth) for forms, Zapier, n8n or scripts. Leads sent here show up in the dashboard like any other.
          </p>
        </div>
        <div className="relative">
          <pre className="overflow-x-auto rounded-lg bg-zinc-950 p-3.5 pr-20 font-mono text-[12px] leading-relaxed text-zinc-100">{curl}</pre>
          <div className="absolute top-2 right-2">
            <CopyButton text={curl} />
          </div>
        </div>
        <dl className="space-y-1.5 text-sm">
          <div>
            <dt className="inline font-mono text-zinc-900">source</dt>{" "}
            <dd className="inline text-zinc-600">
              <code>email</code> | <code>form</code> | <code>dm</code> | <code>transcript</code>. Missing or unknown values are stored as{" "}
              <code>unknown</code> with a warning instead of rejecting the lead.
            </dd>
          </div>
          <div>
            <dt className="inline font-mono text-zinc-900">raw_text</dt>{" "}
            <dd className="inline text-zinc-600">required string, up to 20,000 characters.</dd>
          </div>
        </dl>
        <p className="text-sm text-zinc-600">
          The response has <code className="font-mono">lead_id</code>, <code className="font-mono">status</code>,{" "}
          <code className="font-mono">extracted</code>, <code className="font-mono">enrichment</code> and{" "}
          <code className="font-mono">routing_reason</code>, plus <code className="font-mono">duplicate</code> and a{" "}
          <code className="font-mono">trace_url</code> that opens the lead&apos;s execution trace here.
        </p>
      </div>
      <div className="space-y-3">
        <div className="overflow-hidden rounded-lg ring-1 ring-zinc-200">
          <table className="w-full text-left text-xs">
            <thead className="bg-zinc-50 font-medium text-zinc-500">
              <tr>
                <th className="px-3 py-2">HTTP</th>
                <th className="px-3 py-2">error.code</th>
                <th className="px-3 py-2">When</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {ERRORS.map(([status, code, when]) => (
                <tr key={status + code}>
                  <td className="px-3 py-1.5 font-mono text-zinc-900">{status}</td>
                  <td className="px-3 py-1.5 font-mono text-zinc-600">{code}</td>
                  <td className="px-3 py-1.5 text-zinc-600">{when}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-zinc-500">
          Errors always look like <code className="font-mono">{`{"error": {"code": "...", "message": "..."}}`}</code>. Other endpoints:{" "}
          <code className="font-mono">GET /api/leads</code>, <code className="font-mono">GET /api/leads/:id</code>,{" "}
          <code className="font-mono">POST /api/batches</code> (multipart CSV), <code className="font-mono">GET /api/batches/:id</code>,{" "}
          <code className="font-mono">GET /api/health</code>.
        </p>
      </div>
    </div>
  );
}
