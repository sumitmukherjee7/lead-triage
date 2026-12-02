import "server-only";
import { getDomain } from "tldts";
import { safeRequest, SafeFetchError } from "./safeFetch";

export interface WebsiteCheck {
  domain: string;
  live: boolean;
  status_code: number | null;
  title: string | null;
  final_url: string | null;
  redirects: string[];
  /** Why we think the domain is parked / for sale (counts as not live). */
  parked: string | null;
  attempts: { url: string; outcome: string; ms: number }[];
  error: string | null;
  /** true when we could not reach any server (DNS/connection/timeout). */
  unreachable: boolean;
  duration_ms: number;
}

/** Domain marketplaces and parking services: landing here means "for sale", not a company site. */
const PARKING_HOSTS = new Set([
  "hugedomains.com", "dan.com", "sedo.com", "sedoparking.com", "afternic.com", "buydomains.com", "undeveloped.com",
  "domainmarket.com", "brandbucket.com", "atom.com", "squadhelp.com", "bodis.com", "parkingcrew.net", "above.com",
  "domainnamesales.com", "efty.com", "uniregistry.com", "epik.com", "perfectdomain.com", "domainlore.com",
  "parklogic.com", "smartname.com", "voodoo.com", "skenzo.com", "domainsponsor.com",
]);

const PARKED_TEXT =
  /\b(this domain (name )?(is|may be) for sale|domain (name )?is for sale|buy this domain|make an offer on this domain|this domain is parked|domain parking|parked free|is available for purchase|the domain [\w.-]+ is for sale|inquire about this domain)\b/i;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", middot: "·", rsquo: "’", lsquo: "‘", hellip: "…" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function extractTitle(html: string): string | null {
  const raw =
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ??
    html.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']*)["']/i)?.[1] ??
    html.match(/<meta[^>]+content=["']([^"']*)["'][^>]*property=["']og:title["']/i)?.[1];
  if (!raw) return null;
  const title = decodeEntities(raw).replace(/\s+/g, " ").trim();
  return title ? title.slice(0, 200) : null;
}

export function detectParked(domain: string, finalUrl: string | null, title: string | null, body: string): string | null {
  if (finalUrl) {
    const finalHost = new URL(finalUrl).hostname;
    const finalReg = getDomain(finalHost) ?? finalHost;
    if (PARKING_HOSTS.has(finalReg) && finalReg !== getDomain(domain)) {
      return `redirects to the domain marketplace ${finalReg} (domain appears to be for sale)`;
    }
  }
  const hay = `${title ?? ""} ${body.slice(0, 60_000)}`;
  const m = hay.match(PARKED_TEXT);
  return m ? `page says "${m[0]}" (parked / for-sale domain)` : null;
}

/**
 * Live HTTP check of the company domain: https://domain, then
 * https://www.domain, then http://domain, each under the SSRF-safe client.
 * "Live" means a final 2xx after redirects on something that is not a parked
 * or for-sale page; 4xx/5xx (incl. bot walls) are recorded but not counted.
 */
export async function checkWebsite(domain: string, perAttemptMs = 5_000, totalBudgetMs = 8_000): Promise<WebsiteCheck> {
  const started = Date.now();
  const candidates = [`https://${domain}/`];
  if (!domain.startsWith("www.")) candidates.push(`https://www.${domain}/`);
  candidates.push(`http://${domain}/`);

  const attempts: WebsiteCheck["attempts"] = [];
  let lastError: SafeFetchError | null = null;

  for (const url of candidates) {
    const remaining = totalBudgetMs - (Date.now() - started);
    if (remaining < 750) break;
    const t0 = Date.now();
    try {
      const res = await safeRequest(url, {
        timeoutMs: Math.min(perAttemptMs, remaining),
        maxBodyBytes: 256 * 1024,
        stopWhen: (text) => /<\/title>/i.test(text) && text.length > 0,
      });
      const title = extractTitle(res.body);
      const parked = detectParked(domain, res.finalUrl, title, res.body);
      const ok2xx = res.status >= 200 && res.status < 300;
      attempts.push({ url, outcome: `HTTP ${res.status}${res.redirects.length ? ` after ${res.redirects.length} redirect(s)` : ""}`, ms: Date.now() - t0 });
      let error: string | null = null;
      if (parked) error = parked;
      else if (!ok2xx) error = `responded HTTP ${res.status}${res.status === 403 || res.status === 429 ? " (possibly bot protection)" : ""}`;
      return {
        domain,
        live: ok2xx && !parked,
        status_code: res.status,
        title,
        final_url: res.finalUrl,
        redirects: res.redirects,
        parked,
        attempts,
        error,
        unreachable: false,
        duration_ms: Date.now() - started,
      };
    } catch (err) {
      const e = err instanceof SafeFetchError ? err : new SafeFetchError("CONNECTION", (err as Error).message);
      attempts.push({ url, outcome: `${e.code}: ${e.message}`, ms: Date.now() - t0 });
      lastError = e;
      // A blocked/invalid host or a non-existent domain will not improve with www./http:// variants.
      if (e.code === "BLOCKED_HOST" || e.code === "INVALID_URL") break;
      if (e.code === "DNS" && url.startsWith("https://www.")) break;
    }
  }

  return {
    domain,
    live: false,
    status_code: null,
    title: null,
    final_url: null,
    redirects: [],
    parked: null,
    attempts,
    error: lastError ? `${lastError.code === "BLOCKED_HOST" ? "blocked (unsafe target)" : "unreachable"}: ${lastError.message}` : "no attempt within the time budget",
    unreachable: true,
    duration_ms: Date.now() - started,
  };
}
