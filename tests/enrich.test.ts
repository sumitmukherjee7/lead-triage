import { describe, expect, it } from "vitest";
import { assertSafeUrl, isBlockedAddress, safeRequest } from "@/lib/enrich/safeFetch";
import { decodeEntities, detectParked, extractTitle } from "@/lib/enrich/website";
import { isDisposableEmailDomain, isFreeEmailDomain } from "@/lib/enrich/freeEmail";

describe("SSRF guard", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.5.4", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a9fe:a9fe", "not-an-ip",
  ])("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(["8.8.8.8", "1.1.1.1", "216.150.1.193", "2606:4700:4700::1111"])("allows %s", (ip) =>
    expect(isBlockedAddress(ip)).toBe(false),
  );

  it.each([
    ["file:///etc/passwd", /scheme/],
    ["ftp://acme.com/", /scheme/],
    ["http://user:pw@acme.com/", /credentials/],
    ["http://169.254.169.254/latest/meta-data/", /IP-literal/],
    ["http://[::1]:3000/", /IP-literal/],
    ["http://localhost:3000/", /not a public internet domain/],
    ["http://intranet.corp/", /not a public internet domain/],
    ["http://acme.com:22/", /port 22/],
  ])("refuses %s", (url, msg) => {
    expect(() => assertSafeUrl(new URL(url))).toThrow(msg);
  });

  it("refuses public names that resolve to private addresses (DNS-based SSRF)", async () => {
    // localtest.me is a public domain whose DNS answer is 127.0.0.1
    await expect(safeRequest("http://localtest.me/", { timeoutMs: 4000 })).rejects.toMatchObject({ code: "BLOCKED_HOST" });
  });
});

describe("website parsing", () => {
  it("extracts and decodes titles", () => {
    expect(extractTitle("<html><head><title>\n  Acme &amp; Co &#8211; Home </title>")).toBe("Acme & Co – Home");
    expect(extractTitle('<meta property="og:title" content="Only OG">')).toBe("Only OG");
    expect(extractTitle("<p>no title</p>")).toBeNull();
    expect(decodeEntities("&lt;b&gt; &#x41; &unknown;")).toBe("<b> A &unknown;");
  });

  it("detects parked / for-sale domains", () => {
    expect(detectParked("freightpulse.com", "https://www.hugedomains.com/domain_profile.cfm?d=freightpulse.com", "Just a moment...", "")).toMatch(/hugedomains\.com/);
    expect(detectParked("x.com", "https://x.com/", "x.com", "This domain is for sale! Make an offer")).toMatch(/for sale/);
    expect(detectParked("northstar.ai", "https://www.northstar.ai/", "Northstar", "<h1>Robotics</h1>")).toBeNull();
  });
});

describe("free / disposable email providers", () => {
  it("classifies domains", () => {
    expect(isFreeEmailDomain("gmail.com")).toBe(true);
    expect(isFreeEmailDomain("GMAIL.COM")).toBe(true);
    expect(isFreeEmailDomain("rediffmail.com")).toBe(true);
    expect(isFreeEmailDomain("northstar.ai")).toBe(false);
    expect(isFreeEmailDomain(null)).toBe(false);
    expect(isDisposableEmailDomain("mailinator.com")).toBe(true);
  });
});

// Live network checks (real DNS + HTTP). Skip with OFFLINE=1.
describe.skipIf(!!process.env.OFFLINE)("live enrichment", () => {
  it("verifies MX records, null MX and NXDOMAIN", async () => {
    const { checkMx } = await import("@/lib/enrich/dns");
    const northstar = await checkMx("northstar.ai");
    expect(northstar.valid).toBe(true);
    expect(northstar.mx[0]).toMatch(/google\.com/);
    const example = await checkMx("example.com");
    expect(example).toMatchObject({ valid: false, null_mx: true });
    const missing = await checkMx("nonexistent-domain-xyz-12345.com");
    expect(missing).toMatchObject({ valid: false, lookup_failed: false });
    expect(missing.error).toMatch(/NXDOMAIN/);
  });

  it("checks a live site, a for-sale domain and a dead domain", async () => {
    const { checkWebsite } = await import("@/lib/enrich/website");
    const live = await checkWebsite("northstar.ai");
    expect(live).toMatchObject({ live: true, status_code: 200 });
    expect(live.title).toBeTruthy();
    const parked = await checkWebsite("freightpulse.com");
    expect(parked.live).toBe(false);
    expect(parked.parked).toMatch(/hugedomains/);
    const dead = await checkWebsite("nonexistent-domain-xyz-12345.com");
    expect(dead).toMatchObject({ live: false, unreachable: true });
    expect(dead.duration_ms).toBeLessThan(9000);
  });
});
