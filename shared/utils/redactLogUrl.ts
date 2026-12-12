/**
 * Keeps secret link tokens out of access logs. The public Studio pages (/studio-public/drop|sign|partner/:token)
 * carry the token in the path, so the logged URL shows the page but never the token. Every other URL is unchanged.
 */
const SECRET_PATH = /(\/studio-public\/(?:drop|sign|partner)\/)[^/?#]+/i;

export const redactLogUrl = (url: string | undefined): string | undefined => (url ? url.replace(SECRET_PATH, "$1[redacted]") : url);
