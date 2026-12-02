import "server-only";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import type { Readable } from "node:stream";
import { parse as parseHost } from "tldts";

/**
 * SSRF-safe HTTP client used for website enrichment and outbound webhooks.
 * The URL comes from untrusted input (lead text / an open settings form), so:
 *  - only http(s), no credentials in the URL, only allowed ports;
 *  - the host must be a public ICANN domain (IP literals, localhost and
 *    internal TLDs are refused before any network traffic);
 *  - DNS answers are checked against private/reserved ranges and the socket
 *    connects to exactly the address we checked (custom `lookup`), which
 *    defeats DNS-rebinding between "check" and "connect";
 *  - redirects are followed manually and every hop is re-validated;
 *  - a hard deadline covers the whole exchange and the body is size-capped.
 */

const BLOCKED = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) BLOCKED.addSubnet(addr, prefix, "ipv4");
// NOTE: no rule for the IPv4-mapped range ::ffff:0:0/96. net.BlockList checks
// IPv4 addresses against IPv6 rules via their mapped form, so that rule blocks
// *every* IPv4 address (we shipped that bug briefly — see DECISIONS.md). Mapped
// addresses such as ::ffff:127.0.0.1 are already caught by the IPv4 rules above.
for (const [addr, prefix] of [
  ["::", 127], // unspecified + loopback
  ["64:ff9b::", 96], ["64:ff9b:1::", 48], // NAT64 (embeds IPv4)
  ["100::", 64], ["2001:db8::", 32], ["2002::", 16], // discard, documentation, 6to4
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], // ULA, link-local, site-local, multicast
] as const) BLOCKED.addSubnet(addr, prefix, "ipv6");

export function isBlockedAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 0) return true;
  return BLOCKED.check(ip, family === 4 ? "ipv4" : "ipv6");
}

export type SafeFetchErrorCode =
  | "INVALID_URL"
  | "BLOCKED_HOST"
  | "DNS"
  | "TIMEOUT"
  | "TLS"
  | "CONNECTION"
  | "TOO_MANY_REDIRECTS"
  | "PROTOCOL";

export class SafeFetchError extends Error {
  constructor(public code: SafeFetchErrorCode, message: string) {
    super(message);
    this.name = "SafeFetchError";
  }
}

export interface UrlPolicy {
  allowedPorts?: number[];
}

/** Throws SafeFetchError unless the URL is safe to request. */
export function assertSafeUrl(url: URL, policy: UrlPolicy = {}): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SafeFetchError("INVALID_URL", `scheme ${url.protocol} is not allowed (http/https only)`);
  }
  if (url.username || url.password) throw new SafeFetchError("INVALID_URL", "credentials in URLs are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) throw new SafeFetchError("BLOCKED_HOST", `IP-literal hosts are not allowed (${host})`);
  const info = parseHost(host);
  if (!info.isIcann || !info.domain) {
    throw new SafeFetchError("BLOCKED_HOST", `${host} is not a public internet domain`);
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const allowed = policy.allowedPorts ?? [80, 443];
  if (!allowed.includes(port)) throw new SafeFetchError("BLOCKED_HOST", `port ${port} is not allowed`);
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

/** `lookup` hook for http(s).request: resolves, refuses private answers, returns only vetted IPs. */
export function safeLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback): void {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) return callback(err, "", 4);
    const list = addresses as dns.LookupAddress[];
    const bad = list.find((a) => isBlockedAddress(a.address));
    if (bad || list.length === 0) {
      const e = new SafeFetchError(
        "BLOCKED_HOST",
        bad ? `${hostname} resolves to a private/reserved address (${bad.address})` : `${hostname} has no addresses`,
      );
      return callback(e as unknown as NodeJS.ErrnoException, "", 4);
    }
    if (options.all) return callback(null, list);
    const preferred = options.family ? list.find((a) => a.family === options.family) ?? list[0] : list[0];
    callback(null, preferred.address, preferred.family);
  });
}

function classify(err: NodeJS.ErrnoException): SafeFetchError {
  if (err instanceof SafeFetchError) return err;
  const code = err.code ?? "";
  if (code === "EBLOCKED") return new SafeFetchError("BLOCKED_HOST", err.message);
  if (["ENOTFOUND", "EAI_AGAIN", "ENODATA", "EAI_NONAME", "EAI_NODATA"].includes(code)) {
    return new SafeFetchError("DNS", code === "EAI_AGAIN" ? "DNS lookup timed out (EAI_AGAIN)" : "host not found (DNS NXDOMAIN)");
  }
  if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") return new SafeFetchError("TIMEOUT", "connection timed out");
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(code) || /certificate|ssl|tls/i.test(err.message)) {
    return new SafeFetchError("TLS", `TLS error (${code || err.message.slice(0, 80)})`);
  }
  if (code.startsWith("HPE_")) return new SafeFetchError("PROTOCOL", `invalid HTTP response (${code})`);
  return new SafeFetchError("CONNECTION", `${code || "connection error"}: ${err.message.slice(0, 120)}`);
}

export interface SafeRequestOptions extends UrlPolicy {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  /** Deadline for the whole exchange, redirects included. */
  timeoutMs: number;
  maxRedirects?: number;
  maxBodyBytes?: number;
  /** Stop downloading once this returns true for the text received so far (e.g. after </title>). */
  stopWhen?: (textSoFar: string) => boolean;
}

export interface SafeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  finalUrl: string;
  redirects: string[];
  remoteAddress: string | null;
  durationMs: number;
}

const USER_AGENT = "Mozilla/5.0 (compatible; LeadTriageBot/1.0; +https://github.com/) lead-verification";

export async function safeRequest(rawUrl: string, opts: SafeRequestOptions): Promise<SafeResponse> {
  const started = Date.now();
  const deadline = started + opts.timeoutMs;
  const redirects: string[] = [];
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SafeFetchError("INVALID_URL", "not a valid absolute URL");
  }
  let method = opts.method ?? "GET";
  let body = opts.body;

  for (let hop = 0; ; hop++) {
    assertSafeUrl(url, opts);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SafeFetchError("TIMEOUT", `no response within ${opts.timeoutMs} ms`);
    const res = await requestOnce(url, { ...opts, method, body, timeoutMs: remaining, totalTimeoutMs: opts.timeoutMs });
    const location = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.status) && location && method === "GET") {
      if (hop >= (opts.maxRedirects ?? 5)) throw new SafeFetchError("TOO_MANY_REDIRECTS", `more than ${opts.maxRedirects ?? 5} redirects`);
      redirects.push(url.href);
      try {
        url = new URL(location, url);
      } catch {
        throw new SafeFetchError("INVALID_URL", `invalid redirect target '${location.slice(0, 100)}'`);
      }
      if (res.status === 303) {
        method = "GET";
        body = undefined;
      }
      continue;
    }
    return { ...res, finalUrl: url.href, redirects, durationMs: Date.now() - started };
  }
}

function charsetOf(contentType: string | undefined, head: Buffer): string {
  const fromHeader = contentType?.match(/charset=["']?([\w-]+)/i)?.[1];
  const fromMeta = head.toString("latin1").match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1];
  return (fromHeader || fromMeta || "utf-8").toLowerCase();
}

function decode(buf: Buffer, contentType: string | undefined): string {
  try {
    return new TextDecoder(charsetOf(contentType, buf.subarray(0, 2048))).decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

function requestOnce(
  url: URL,
  opts: SafeRequestOptions & { method: string; timeoutMs: number; totalTimeoutMs: number },
): Promise<Omit<SafeResponse, "finalUrl" | "redirects" | "durationMs">> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    let settled = false;
    const fail = (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(classify(err));
    };

    const req = mod.request(
      url,
      {
        method: opts.method,
        agent: false, // fresh socket: guarantees our lookup runs for this host
        lookup: safeLookup as unknown as net.LookupFunction,
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
          "accept-encoding": "gzip, deflate, br",
          ...(opts.body ? { "content-length": String(Buffer.byteLength(opts.body)) } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const maxBytes = opts.maxBodyBytes ?? 512 * 1024;
        const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
        let stream: Readable = res;
        if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(zlib.createGunzip());
        else if (encoding === "deflate") stream = res.pipe(zlib.createInflate());
        else if (encoding === "br") stream = res.pipe(zlib.createBrotliDecompress());

        const chunks: Buffer[] = [];
        let size = 0;
        let tail = "";
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const buf = Buffer.concat(chunks).subarray(0, maxBytes);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: decode(buf, res.headers["content-type"]),
            remoteAddress: res.socket?.remoteAddress ?? null,
          });
          res.destroy();
        };
        stream.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          const text = chunk.toString("latin1");
          const window = tail + text;
          tail = text.slice(-64);
          if (size >= maxBytes || (opts.stopWhen && opts.stopWhen(window))) finish();
        });
        stream.on("end", finish);
        stream.on("error", (err) => (chunks.length ? finish() : fail(err)));
        res.on("error", (err) => (chunks.length ? finish() : fail(err)));
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new SafeFetchError("TIMEOUT", `no response within ${opts.totalTimeoutMs} ms`));
    }, opts.timeoutMs);
    req.on("error", fail);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}
