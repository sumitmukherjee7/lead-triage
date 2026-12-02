import "server-only";
import dns from "node:dns";

export interface MxCheck {
  domain: string;
  valid: boolean;
  mx: string[];
  null_mx: boolean;
  /** true when the lookup itself failed (timeout/servfail), as opposed to a definitive "no". */
  lookup_failed: boolean;
  error: string | null;
  via: "dns" | "doh" | null;
  duration_ms: number;
}

interface MxRecord {
  priority: number;
  exchange: string;
}

class DnsFailure extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new DnsFailure("ETIMEOUT", `${label} timed out after ${ms} ms`)), ms)),
  ]);
}

async function resolveMxSystem(domain: string, timeoutMs: number): Promise<MxRecord[]> {
  const resolver = new dns.promises.Resolver({ timeout: Math.min(2_000, timeoutMs), tries: 2 });
  return withTimeout(resolver.resolveMx(domain), timeoutMs, "DNS MX lookup");
}

/** DNS-over-HTTPS fallback (Cloudflare, then Google) for when UDP DNS fails or times out. */
async function resolveMxDoh(domain: string, timeoutMs: number): Promise<MxRecord[]> {
  const endpoints = [
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`,
    `https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=MX`,
  ];
  let lastErr: unknown;
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new DnsFailure("EDOH", `DoH HTTP ${res.status}`);
      const body = (await res.json()) as { Status: number; Answer?: { type: number; data: string }[] };
      if (body.Status === 3) throw new DnsFailure("ENOTFOUND", "NXDOMAIN");
      if (body.Status !== 0) throw new DnsFailure("ESERVFAIL", `DNS status ${body.Status}`);
      const answers = (body.Answer ?? []).filter((a) => a.type === 15);
      if (answers.length === 0) throw new DnsFailure("ENODATA", "no MX records");
      return answers.map((a) => {
        const [prio, ...rest] = a.data.trim().split(/\s+/);
        return { priority: Number(prio), exchange: rest.join(" ").replace(/\.$/, "") };
      });
    } catch (err) {
      if (err instanceof DnsFailure && (err.code === "ENOTFOUND" || err.code === "ENODATA")) throw err;
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new DnsFailure("EDOH", "DoH lookup failed");
}

function definitive(code: string): string | null {
  if (code === "ENOTFOUND") return "domain does not exist (NXDOMAIN)";
  if (code === "ENODATA") return "domain has no MX records, so it cannot receive email";
  return null;
}

/**
 * Live MX verification for an email domain. Definitive answers (NXDOMAIN, no
 * MX, null MX) are reported as such; transient failures retry over DoH and,
 * if that also fails, are flagged `lookup_failed` so routing knows the check
 * was inconclusive rather than negative.
 */
export async function checkMx(domain: string, timeoutMs = 4_000): Promise<MxCheck> {
  const started = Date.now();
  const done = (partial: Omit<MxCheck, "domain" | "duration_ms">): MxCheck => ({
    domain,
    duration_ms: Date.now() - started,
    ...partial,
  });
  const fromRecords = (records: MxRecord[], via: "dns" | "doh"): MxCheck => {
    const sorted = [...records].sort((a, b) => a.priority - b.priority);
    const isNull = sorted.length === 1 && (sorted[0].exchange === "" || sorted[0].exchange === ".");
    return done({
      valid: !isNull,
      mx: sorted.map((r) => `${r.priority} ${r.exchange || "."}`),
      null_mx: isNull,
      lookup_failed: false,
      error: isNull ? "domain publishes a null MX record (RFC 7505): it accepts no email" : null,
      via,
    });
  };

  let systemError: string;
  try {
    return fromRecords(await resolveMxSystem(domain, timeoutMs), "dns");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    const reason = definitive(code);
    if (reason) return done({ valid: false, mx: [], null_mx: false, lookup_failed: false, error: reason, via: "dns" });
    systemError = `${code || "error"}: ${(err as Error).message}`;
  }

  try {
    return fromRecords(await resolveMxDoh(domain, 3_000), "doh");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    const reason = definitive(code);
    if (reason) return done({ valid: false, mx: [], null_mx: false, lookup_failed: false, error: reason, via: "doh" });
    return done({
      valid: false,
      mx: [],
      null_mx: false,
      lookup_failed: true,
      error: `MX lookup failed (${systemError}; DNS-over-HTTPS fallback: ${(err as Error).message})`,
      via: null,
    });
  }
}
