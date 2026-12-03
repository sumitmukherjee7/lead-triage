# Lead Triage

Turns messy inbound leads (emails, form fills, DMs, call transcripts) into structured, verified records and routes each one to **Auto-qualified**, **Needs review** or **Rejected**, with the reason and a full execution trace.

- **Live app:** https://lead-triage-eight.vercel.app (no login)
- **Ingest API:** `POST https://lead-triage-eight.vercel.app/api/ingest`
- Design notes and trade-offs: [DECISIONS.md](DECISIONS.md)

## Try it

```bash
curl -X POST https://lead-triage-eight.vercel.app/api/ingest \
  -H "Content-Type: application/json" \
  -d '{"source": "email", "raw_text": "Hi, I am Aarav from Northstar Robotics (northstar.ai). Need a custom workflow integration by next month, budget $12k. Reach me at aarav@northstar.ai"}'
```

On Windows PowerShell:

```powershell
Invoke-RestMethod -Method Post -Uri https://lead-triage-eight.vercel.app/api/ingest -ContentType "application/json" -Body '{"source": "email", "raw_text": "Hi, I am Aarav from Northstar Robotics (northstar.ai). Need a custom workflow integration by next month, budget $12k. Reach me at aarav@northstar.ai"}'
```

Response (`201 Created`). The same text sent again, by anyone and through any channel (API, form or CSV), returns the original lead with `200` and `"duplicate": true`; change any word to create a new lead:

```json
{
  "lead_id": "lead_mx77wuvaa79babdf",
  "status": "AUTO_QUALIFIED",
  "extracted": {
    "contact_name": "Aarav",
    "email": "aarav@northstar.ai",
    "company_name": "Northstar Robotics",
    "company_domain": "northstar.ai",
    "intent": "SALES",
    "urgency": "MEDIUM",
    "budget": "$12k",
    "summary": "Aarav from Northstar Robotics wants a custom workflow integration by next month with a $12k budget.",
    "confidence_score": 0.95,
    "missing_fields": []
  },
  "enrichment": {
    "domain_valid": true,
    "is_free_email": false,
    "website_live": true,
    "website_status_code": 200,
    "website_title": "Northstar",
    "enrichment_errors": []
  },
  "routing_reason": "Auto-qualified: SALES intent with confidence 0.95; business email domain northstar.ai has valid MX records and the company website northstar.ai is live (HTTP 200).",
  "duplicate": false,
  "trace_url": "https://lead-triage-eight.vercel.app/?lead=lead_mx77wuvaa79babdf"
}
```

A validation error:

```bash
curl -i -X POST https://lead-triage-eight.vercel.app/api/ingest -H "Content-Type: application/json" -d '{"source": "dm", "raw_text": "   "}'
# HTTP/1.1 400 Bad Request
# {"error":{"code":"EMPTY_RAW_TEXT","message":"raw_text must not be empty or whitespace.","field":"raw_text"}}
```

In the dashboard: click a preset (messy, Gmail, verified, spam, prompt injection), or open **Bulk CSV → Run the sample CSV** to push 12 deliberately messy rows through the batch worker. Click any lead to see its trace; leads in review can be edited, approved (which fires the webhook) or rejected. Set a webhook URL (webhook.site, Discord or Slack) under **Settings**.

## How a lead flows

```mermaid
flowchart LR
  A[UI form / CSV row / POST /api/ingest] --> B[validate + dedupe insert]
  B -->|duplicate| D[return original lead]
  B --> C[screening: gibberish, spam markers, prompt injection]
  C --> E[LLM extraction with failover]
  E --> F[zod validation + grounding]
  F --> G[live MX + website checks]
  G --> H[deterministic routing R1-R6]
  H --> I[(Postgres + trace)]
  H -->|auto-qualified / approved| W[outbound webhook]
```

| Rule | Outcome | When |
| --- | --- | --- |
| R1 | Rejected | No meaningful text (only symbols, digits, emoji) |
| R2 | Needs review | Every LLM provider failed; fields come from regex fallbacks |
| R3 | Rejected | Intent is SPAM |
| R4 | Rejected | Intent UNKNOWN and no actionable request |
| R5 | Auto-qualified | SALES/PARTNERSHIP, confidence ≥ 0.75, a business email (not free/disposable) whose domain accepts mail (or, if the MX lookup was inconclusive, a live company website), no manipulation attempt |
| R6 | Needs review | Everything else; the reason lists every failed check |

Notes on the PDF samples: *Sample 1* (FreightPulse) lands in **Needs review** because, checked live, `freightpulse.com` has no MX records and its website is a for-sale page, so the address would bounce. *Sample 2* (clinic, Gmail) is **Needs review** (free email). The PDF's support row is **Needs review** (SUPPORT never auto-qualifies, no email).

## API

`POST /api/ingest` with JSON `{"source": "email" | "form" | "dm" | "transcript", "raw_text": "..."}`. Missing or unknown `source` is stored as `unknown` with a warning. `raw_text` is required, max 20,000 characters. No auth; CORS is open.

| HTTP | `error.code` | When |
| --- | --- | --- |
| 201 | – | Created and processed |
| 200 | – | Duplicate text: the original lead, `"duplicate": true` |
| 400 | `INVALID_JSON`, `INVALID_BODY` | Body is not a JSON object |
| 400 | `MISSING_RAW_TEXT`, `INVALID_RAW_TEXT`, `EMPTY_RAW_TEXT`, `RAW_TEXT_TOO_LONG` | Bad `raw_text` |
| 405 | `METHOD_NOT_ALLOWED` | Not POST |
| 409 | `DUPLICATE_IN_PROGRESS` | Same text still processing; retry after `Retry-After` |
| 413 | `PAYLOAD_TOO_LARGE` | Body over 64 KB |
| 429 | `RATE_LIMITED` | Over 60 requests/min from one IP |
| 500 / 503 | `PIPELINE_ERROR`, `DATABASE_UNAVAILABLE` | Server-side failure |

Other endpoints: `GET /api/leads?status=&q=`, `GET /api/leads/:id` (full trace), `PATCH /api/leads/:id`, `POST /api/leads/:id/{approve,reject,rerun,retry-webhook}`, `GET /api/leads/export?status=&q=` (CSV), `POST /api/batches` (multipart `file`), `GET /api/batches/:id`, `GET|PUT /api/settings`, `POST /api/settings/test-webhook`, `GET /api/health`.

**CSV upload:** header row with `source,raw_text` and optional `external_id` (any order, case-insensitive), up to 200 rows / 1 MB. Bad rows are marked invalid with their line number; the rest still run. See [public/sample-leads.csv](public/sample-leads.csv).

**Outbound webhook:** auto-qualified leads are POSTed immediately (`"event": "lead.qualified"`), approved leads on approval (`"event": "lead.approved"`): `{"event", "trigger", "delivery_id", "sent_at", "lead": {...}}` with an `Idempotency-Key: <lead_id>:<trigger>` header. Discord and Slack URLs receive a formatted message (mentions disabled). Up to 3 attempts with back-off; every attempt is logged on the lead. **Retry webhook** resends the same event with the same key.

## Run locally

Requires Node 24.

```bash
npm install
cp .env.example .env.local   # add at least one LLM key (GROQ_API_KEY, GEMINI_API_KEY, CEREBRAS_API_KEY or OPENROUTER_API_KEY)
npm run dev                  # http://localhost:3000
```

Without `DATABASE_URL` the app uses an embedded Postgres (PGlite) stored in `./.data`, so no database setup is needed. Without any LLM key the pipeline still runs, but every lead falls back to review.

```bash
npm test            # vitest: unit + pipeline tests (set OFFLINE=1 to skip the live DNS/HTTP tests)
npm run typecheck
npm run lint
```

## Deploy (Vercel + Neon, free tiers)

1. Import the repository in Vercel (framework: Next.js, no build settings to change).
2. Storage → add a Neon Postgres database; this sets `DATABASE_URL`. Tables are created on first request.
3. Add the LLM keys as environment variables (`GROQ_API_KEY`, `GEMINI_API_KEY`, `CEREBRAS_API_KEY`, `OPENROUTER_API_KEY`; any subset) and optionally `LLM_CHAIN` to pin the failover order.
4. Deploy. `GET /api/health` shows the database status and the active model chain (never the keys).

## Project layout

```
src/app/api/            route handlers (ingest, leads, batches, settings, health)
src/components/         dashboard (form, CSV upload, table, lead drawer, settings)
src/lib/pipeline.ts     the shared ingest pipeline and execution trace
src/lib/llm/            provider chain, prompt, parsing/repair, grounding, heuristics, token bucket
src/lib/enrich/         MX lookup (DNS + DoH fallback), SSRF-safe HTTP client, website check
src/lib/routing.ts      deterministic routing rules
src/lib/batch/          CSV parsing and the resumable batch worker
src/lib/webhook.ts      outbound delivery, retries, Discord/Slack formatting
tests/                  vitest suites
```
