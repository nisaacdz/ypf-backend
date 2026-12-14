/** Scanner reports for the exposure tests: what Semgrep, gitleaks, npm audit and OSV-Scanner really send, trimmed. */
const sarif = (driver: string, results: object[], rules: object[] = []) => ({ version: "2.1.0", runs: [{ tool: { driver: { name: driver, rules } }, results }] });
const at = (file: string, line: number, snippet?: string) => [{ physicalLocation: { artifactLocation: { uri: file }, region: { startLine: line, ...(snippet ? { snippet: { text: snippet } } : {}) } } }];

export const SECRET_VALUE = "AKIAIOSFODNN7EXAMPLE";

export const semgrep = (extra: object[] = []) =>
  sarif(
    "Semgrep OSS",
    [
      { ruleId: "javascript.express.security.audit.xss.direct-response-write", level: "error", message: { text: "Directly writing user input to the response is an XSS risk." }, locations: at("src/api/greet.ts", 14), partialFingerprints: { primaryLocationLineHash: "abc123:1" } },
      { ruleId: "javascript.lang.security.audit.sqli.node-postgres-sqli", level: "warning", message: { text: "String concatenation in a SQL query." }, locations: at("src/db/find.ts", 40), partialFingerprints: { primaryLocationLineHash: "def456:1" } },
      ...extra,
    ],
    [{ id: "javascript.express.security.audit.xss.direct-response-write", shortDescription: { text: "Reflected XSS in a response" }, properties: { tags: ["CWE-79: Improper Neutralization of Input", "security"] } }],
  );

export const gitleaks = () => sarif("gitleaks", [{ ruleId: "aws-access-token", level: "error", message: { text: "aws-access-token has detected secret for file config/prod.env." }, locations: at("config/prod.env", 3, `aws_key = ${SECRET_VALUE}`), partialFingerprints: { commitSha: "9ab31c0f2e", email: "dev@ypf.test" } }]);

export const npmAudit = () => ({
  auditReportVersion: 2,
  vulnerabilities: {
    multer: { name: "multer", severity: "high", isDirect: true, via: [{ source: 1098, name: "multer", title: "Multer vulnerable to denial of service via memory leaks", url: "https://github.com/advisories/GHSA-4pg4-qvpc-4q3h", severity: "high", cwe: ["CWE-401"], range: "<2.0.0" }], nodes: ["node_modules/multer"], fixAvailable: { name: "multer", version: "2.0.2" } },
    vitest: { name: "vitest", severity: "moderate", isDirect: true, via: [{ source: 2000, name: "vitest", title: "Dev server file read", url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", severity: "moderate", cwe: [], range: "<3" }], nodes: ["node_modules/vitest"], fixAvailable: true },
  },
});

export const osv = () => ({
  results: [{ source: { path: "package-lock.json", type: "lockfile" }, packages: [{ package: { name: "multer", version: "1.4.5-lts.1", ecosystem: "npm" }, vulnerabilities: [{ id: "GHSA-4pg4-qvpc-4q3h", aliases: ["CVE-2025-47935"], summary: "Multer denial of service", database_specific: { severity: "HIGH" }, affected: [{ ranges: [{ events: [{ introduced: "0" }, { fixed: "2.0.0" }] }] }] }], groups: [{ ids: ["GHSA-4pg4-qvpc-4q3h", "CVE-2025-47935"], max_severity: "7.5" }] }] }],
});

export const generic = () => ({ tool: "Pen test 2026", findings: [{ title: "Password reset has no rate limit", severity: "high", location: "POST /auth/password-reset", kind: "config", cwe: ["CWE-307"] }, { nonsense: true }] });
