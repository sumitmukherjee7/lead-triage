import "server-only";
import type { Enrichment, Extracted } from "@/lib/types";
import { checkMx, type MxCheck } from "./dns";
import { isDisposableEmailDomain, isFreeEmailDomain } from "./freeEmail";
import { checkWebsite, type WebsiteCheck } from "./website";

export interface EnrichmentMeta {
  email_domain: string | null;
  company_domain: string | null;
  mx: MxCheck | null;
  website: WebsiteCheck | null;
  disposable_email: boolean;
  /** A check was attempted but could not complete (timeout/servfail/unreachable). */
  lookup_failed: boolean;
  skipped: string[];
  duration_ms: number;
}

export interface EnrichmentResult {
  enrichment: Enrichment;
  meta: EnrichmentMeta;
}

/**
 * Runs the live lookups in parallel: MX for the email domain, HTTP for the
 * company domain. Never throws — every failure becomes an entry in
 * enrichment_errors so the pipeline always completes.
 */
export async function enrichLead(extracted: Pick<Extracted, "email" | "company_domain">): Promise<EnrichmentResult> {
  const started = Date.now();
  const emailDomain = extracted.email?.split("@")[1]?.toLowerCase() ?? null;
  const companyDomain = extracted.company_domain;
  const skipped: string[] = [];
  if (!emailDomain) skipped.push("MX check skipped: no email address was extracted");
  if (!companyDomain) skipped.push("website check skipped: no company domain was extracted or inferred");

  const [mx, website] = await Promise.all([
    emailDomain ? checkMx(emailDomain).catch((e) => failedMx(emailDomain, e)) : Promise.resolve(null),
    companyDomain ? checkWebsite(companyDomain).catch((e) => failedWebsite(companyDomain, e)) : Promise.resolve(null),
  ]);

  const errors: string[] = [];
  const disposable = isDisposableEmailDomain(emailDomain);
  if (mx && !mx.valid && mx.error) errors.push(`email domain ${emailDomain}: ${mx.error}`);
  if (disposable) errors.push(`email domain ${emailDomain} is a disposable/throwaway inbox provider`);
  if (website && !website.live && website.error) errors.push(`website ${companyDomain}: ${website.error}`);

  return {
    enrichment: {
      domain_valid: !!mx?.valid,
      is_free_email: isFreeEmailDomain(emailDomain),
      website_live: !!website?.live,
      website_status_code: website?.status_code ?? null,
      website_title: website?.title ?? null,
      enrichment_errors: errors,
    },
    meta: {
      email_domain: emailDomain,
      company_domain: companyDomain,
      mx,
      website,
      disposable_email: disposable,
      lookup_failed: !!mx?.lookup_failed || (!!website?.unreachable && !website.error?.startsWith("blocked")),
      skipped,
      duration_ms: Date.now() - started,
    },
  };
}

function failedMx(domain: string, e: unknown): MxCheck {
  return { domain, valid: false, mx: [], null_mx: false, lookup_failed: true, error: `MX lookup crashed: ${(e as Error).message}`, via: null, duration_ms: 0 };
}

function failedWebsite(domain: string, e: unknown): WebsiteCheck {
  return {
    domain, live: false, status_code: null, title: null, final_url: null, redirects: [], parked: null, attempts: [],
    error: `website check crashed: ${(e as Error).message}`, unreachable: true, duration_ms: 0,
  };
}
