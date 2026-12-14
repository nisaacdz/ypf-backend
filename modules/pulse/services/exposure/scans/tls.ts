/** Built-in check: the certificate and TLS versions of a proven site. Read-only: a handshake, no request. */
import tls from "node:tls";
import { DAY_MS } from "../common";
import { tlsInfo } from "../netsafe";
import type { NormalizedFinding } from "../upsert";

const TOOL = "Pulse TLS check";
const base = (host: string) => ({ tool: TOOL, kind: "surface" as const, locationKey: `https://${host}`, location: `https://${host}` });

/** Can the server still be talked to with TLS 1.0/1.1 (versions that have been retired since 2021)? */
async function offersOldTls(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: false, minVersion: "TLSv1", maxVersion: "TLSv1.1", ciphers: "DEFAULT@SECLEVEL=0", timeout: 5000 }, () => {
      s.end();
      resolve(true);
    });
    s.on("error", () => resolve(false));
    s.on("timeout", () => {
      s.destroy();
      resolve(false);
    });
  });
}

export async function checkTls(host: string, now = new Date()): Promise<NormalizedFinding[]> {
  const out: NormalizedFinding[] = [];
  const info = await tlsInfo(host);
  if (info.validTo) {
    const days = Math.floor((info.validTo.getTime() - now.getTime()) / DAY_MS);
    if (days < 0) {
      out.push({ ...base(host), ruleId: "cert-expired", ruleFamily: "web:tls:expired", toolSeverity: "critical", cwe: ["CWE-298"], title: `The certificate for ${host} has expired`,
        impact: "Browsers show a full-page warning, so people can't reach the site safely and many will give up. Anything using this address from code will fail.",
        fix: "Renew the certificate now (with Let's Encrypt/your host this is normally automatic: check why renewal stopped), then deploy it." });
    } else if (days <= 14) {
      out.push({ ...base(host), ruleId: "cert-expiring", ruleFamily: "web:tls:expiring", toolSeverity: days <= 3 ? "high" : "medium", cwe: ["CWE-298"], title: `The certificate for ${host} expires in ${days} day${days === 1 ? "" : "s"}`,
        impact: "When it expires, browsers will warn everyone away from the site until it is renewed.",
        fix: "Renew the certificate (automatic renewal should have done this by now: check that it is still running)." });
    }
  }
  if (!info.authorized && info.authError && info.authError !== "CERT_HAS_EXPIRED") {
    out.push({ ...base(host), ruleId: "cert-invalid", ruleFamily: "web:tls:untrusted", toolSeverity: "high", cwe: ["CWE-295"], title: `The certificate for ${host} is not trusted (${info.authError})`,
      impact: "Browsers will warn visitors, and apps that check certificates properly will refuse to connect.",
      fix: "Install a certificate from a trusted authority that covers this exact name, including the full chain." });
  }
  if (info.protocol && /TLSv1(\.1)?$/.test(info.protocol)) {
    out.push({ ...base(host), ruleId: "old-tls", ruleFamily: "web:tls:old-version", toolSeverity: "medium", cwe: ["CWE-326"], title: `${host} negotiates an outdated TLS version (${info.protocol})`,
      impact: "Old TLS versions have known weaknesses that can let an attacker on the network read or alter traffic.", fix: "Allow only TLS 1.2 and 1.3 in the web server or CDN settings." });
  } else if (await offersOldTls(host)) {
    out.push({ ...base(host), ruleId: "old-tls", ruleFamily: "web:tls:old-version", toolSeverity: "medium", cwe: ["CWE-326"], title: `${host} still accepts TLS 1.0 or 1.1`,
      impact: "Those versions were retired in 2021 and have known weaknesses. Modern browsers don't use them, but an attacker can try to force one.", fix: "Allow only TLS 1.2 and 1.3 in the web server or CDN settings." });
  }
  return out;
}
