/** Secret links (upload links, sign sheets): only the hash is looked up; the token is kept encrypted so staff can copy the link again. */
import { createHash, randomBytes } from "crypto";
import { getFieldEncryptor } from "@/modules/core/public";

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export async function newToken(prefix: string, context: string): Promise<{ token: string; hash: string; encrypted: string }> {
  const token = `${prefix}-${randomBytes(24).toString("base64url")}`;
  return { token, hash: hashToken(token), encrypted: await getFieldEncryptor().encrypt(token, context) };
}

export const openToken = (encrypted: string, context: string): Promise<string> => getFieldEncryptor().decrypt(encrypted, context);

/** The message for every dead link, so a guess learns nothing. */
export const DEAD_LINK = "This link has expired or been switched off. Ask the YPF media team for a new one.";

export const clampDays = (days: number): number => Math.max(1, Math.min(30, Math.round(days) || 7));
