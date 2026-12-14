/** Built-in check: SPF, DMARC and DKIM for a proven domain, read from DNS. Nothing is sent and no mail server is contacted. */
import dns from "node:dns";
import { withTimeout } from "../netsafe";
import type { NormalizedFinding } from "../upsert";
import type { Severity } from "../common";

const TOOL = "Pulse email check";
const COMMON_SELECTORS = ["default", "google", "selector1", "selector2", "k1", "k2", "s1", "s2", "mail", "dkim", "smtp", "mandrill", "mxvault", "zoho", "brevo", "sendgrid"];

async function txt(name: string): Promise<string[] | null> {
  try {
    return (await withTimeout(dns.promises.resolveTxt(name))).map((r) => r.join(""));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENODATA" || code === "ENOTFOUND") return [];
    throw e;
  }
}
async function hasMx(name: string): Promise<boolean> {
  try {
    return (await withTimeout(dns.promises.resolveMx(name))).length > 0;
  } catch {
    return false;
  }
}

/** True for names that normally carry mail themselves (ypfafrica.org, example.com.gh), not every sub-domain. */
export function looksLikeMailDomain(domain: string): boolean {
  const l = domain.split(".");
  return l.length <= 2 || (l.length === 3 && ["co", "com", "org", "gov", "edu", "ac", "net"].includes(l[1]) && l[2].length === 2);
}

export async function checkEmail(domain: string, tags: string[] = []): Promise<NormalizedFinding[]> {
  const mx = await hasMx(domain);
  const spfRecords = ((await txt(domain)) ?? []).filter((r) => r.toLowerCase().startsWith("v=spf1"));
  const dmarcRecords = ((await txt(`_dmarc.${domain}`)) ?? []).filter((r) => r.toLowerCase().startsWith("v=dmarc1"));
  if (!mx && !spfRecords.length && !dmarcRecords.length && !looksLikeMailDomain(domain)) return [];
  const out: NormalizedFinding[] = [];
  const f = (ruleId: string, family: string, sev: Severity, title: string, location: string, impact: string, fix: string): NormalizedFinding => ({
    tool: TOOL, ruleId, toolSeverity: sev, kind: "email", ruleFamily: `email:${family}`, locationKey: location, location, cwe: ["CWE-290"], title, impact, fix,
  });
  if (!spfRecords.length) {
    out.push(f("spf-missing", "spf-missing", "medium", `No SPF record for ${domain}`, `${domain} TXT`, "Anyone can send email that claims to be from this domain and receivers have no way to tell it is fake.", `Publish a TXT record on ${domain} such as \`v=spf1 include:<your mail provider> -all\`.`));
  } else if (spfRecords.length > 1) {
    out.push(f("spf-multiple", "spf-multiple", "medium", `${domain} has more than one SPF record`, `${domain} TXT`, "Receivers treat several SPF records as an error, so SPF checks fail even for real mail.", "Merge them into a single `v=spf1 …` record."));
  } else if (/(^|\s)[+?]all\b/i.test(spfRecords[0])) {
    out.push(f("spf-open", "spf-open", "high", `SPF for ${domain} allows anyone to send`, `${domain} TXT`, "The record ends with +all or ?all, which tells receivers that any server may send as this domain.", "End the record with `-all` (or `~all` while you finish checking your senders)."));
  }
  if (!dmarcRecords.length) {
    out.push(f("dmarc-missing", "dmarc-missing", "medium", `No DMARC policy for ${domain}`, `_dmarc.${domain} TXT`, "Fake emails pretending to be from this domain (\"new bank details\", \"urgent payment\") are not rejected by receivers.", "Publish `v=DMARC1; p=none; rua=mailto:<mailbox>` first, read the reports for two weeks, then move to quarantine and reject."));
  } else {
    const p = /(?:^|;)\s*p\s*=\s*(\w+)/i.exec(dmarcRecords[0])?.[1]?.toLowerCase();
    const pct = Number(/pct\s*=\s*(\d+)/i.exec(dmarcRecords[0])?.[1] ?? 100);
    if (p === "none") out.push(f("dmarc-none", "dmarc-weak", "medium", `DMARC policy is p=none for ${domain}`, `_dmarc.${domain} TXT`, "The domain is watching for fake mail but not stopping it: spoofed emails are still delivered.", "Check DMARC reports for 2 weeks, then move to `p=quarantine; pct=25`, then 100, then `reject`."));
    else if (pct < 100) out.push(f("dmarc-pct", "dmarc-weak", "low", `DMARC for ${domain} only covers ${pct}% of mail`, `_dmarc.${domain} TXT`, "Part of the fake mail still gets through.", "Raise `pct` to 100 once reports look clean."));
  }
  const custom = tags.filter((t) => t.startsWith("dkim:")).map((t) => t.slice(5));
  let foundDkim = false;
  for (const sel of [...new Set([...custom, ...COMMON_SELECTORS])]) {
    const r = await txt(`${sel}._domainkey.${domain}`);
    if (r?.some((x) => /v=DKIM1|k=rsa|p=/i.test(x))) {
      foundDkim = true;
      break;
    }
  }
  if (!foundDkim && (mx || spfRecords.length)) {
    out.push(f("dkim-missing", "dkim-missing", "low", `No DKIM key found for ${domain}`, `*._domainkey.${domain} TXT`, "Pulse looked at the usual key names and found none, so mail from this domain may not be signed. (If your provider uses another name, add it to the asset as a tag like dkim:myselector and the check will find it.)", "Turn on DKIM signing with your email provider and publish the key they give you."));
  }
  return out;
}
