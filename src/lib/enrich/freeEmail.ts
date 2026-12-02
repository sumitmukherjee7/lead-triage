import { getDomain } from "tldts";

/**
 * Consumer / ISP mailbox providers. An address here proves nothing about the
 * sender's company, so it can never satisfy the "verified business email"
 * condition. Curated rather than a 4,000-entry dependency so it stays auditable.
 */
const FREE_EMAIL_DOMAINS = new Set([
  // Global webmail
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "passport.com",
  "yahoo.com", "ymail.com", "rocketmail.com", "aol.com", "aim.com", "icloud.com", "me.com", "mac.com",
  "proton.me", "protonmail.com", "protonmail.ch", "pm.me", "tutanota.com", "tutanota.de", "tuta.io", "tutamail.com",
  "zoho.com", "zohomail.com", "zohomail.in", "yandex.com", "yandex.ru", "ya.ru", "mail.ru", "inbox.ru", "list.ru", "bk.ru",
  "gmx.com", "gmx.net", "gmx.de", "gmx.at", "gmx.ch", "web.de", "mail.com", "email.com", "usa.com", "hushmail.com",
  "mailfence.com", "fastmail.com", "fastmail.fm", "hey.com", "duck.com", "inbox.com", "lycos.com", "rambler.ru",
  // Regional variants
  "yahoo.co.in", "yahoo.in", "yahoo.co.uk", "yahoo.fr", "yahoo.de", "yahoo.es", "yahoo.it", "yahoo.ca", "yahoo.com.au",
  "yahoo.co.jp", "yahoo.com.br", "yahoo.com.mx", "yahoo.com.sg", "yahoo.com.ph", "yahoo.co.id",
  "hotmail.co.uk", "hotmail.fr", "hotmail.de", "hotmail.it", "hotmail.es", "hotmail.co.in",
  "live.in", "live.co.uk", "live.fr", "outlook.in", "outlook.co.uk", "outlook.fr", "outlook.de",
  // India
  "rediffmail.com", "rediff.com", "indiatimes.com", "sify.com",
  // China / Korea
  "qq.com", "163.com", "126.com", "yeah.net", "sina.com", "sina.cn", "sohu.com", "aliyun.com", "naver.com", "daum.net", "hanmail.net",
  // Europe / LatAm ISPs and portals
  "libero.it", "virgilio.it", "tiscali.it", "alice.it", "laposte.net", "orange.fr", "wanadoo.fr", "free.fr", "sfr.fr",
  "t-online.de", "freenet.de", "seznam.cz", "wp.pl", "o2.pl", "interia.pl", "onet.pl", "bol.com.br", "uol.com.br", "terra.com.br",
  // North America / UK / AU ISPs
  "comcast.net", "verizon.net", "att.net", "sbcglobal.net", "bellsouth.net", "charter.net", "cox.net", "earthlink.net",
  "optonline.net", "shaw.ca", "rogers.com", "sympatico.ca", "btinternet.com", "sky.com", "virginmedia.com", "ntlworld.com",
  "bigpond.com", "optusnet.com.au", "xtra.co.nz",
]);

/** Throwaway inboxes: a strong signal the sender does not want to be contacted back. */
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "mailinator.com", "guerrillamail.com", "guerrillamail.info", "guerrillamail.net", "sharklasers.com", "grr.la",
  "10minutemail.com", "10minutemail.net", "temp-mail.org", "tempmail.com", "tempmail.net", "tempmailo.com", "tmpmail.org",
  "throwawaymail.com", "yopmail.com", "yopmail.fr", "trashmail.com", "getnada.com", "dispostable.com", "maildrop.cc",
  "mailnesia.com", "fakeinbox.com", "mintemail.com", "spamgourmet.com", "emailondeck.com", "mohmal.com", "burnermail.io",
  "tempr.email", "discard.email", "mailcatch.com", "moakt.com", "1secmail.com", "1secmail.org", "1secmail.net", "mail.tm",
]);

function candidates(domain: string): string[] {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  const registrable = getDomain(d);
  return registrable && registrable !== d ? [d, registrable] : [d];
}

export function isFreeEmailDomain(domain: string | null | undefined): boolean {
  return !!domain && candidates(domain).some((d) => FREE_EMAIL_DOMAINS.has(d));
}

export function isDisposableEmailDomain(domain: string | null | undefined): boolean {
  return !!domain && candidates(domain).some((d) => DISPOSABLE_EMAIL_DOMAINS.has(d));
}
