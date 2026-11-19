/**
 * Key-encryption-key (KEK) providers for envelope encryption.
 *
 * Each value is encrypted with its own random data key (DEK), and the DEK is
 * then wrapped by a KEK. Only the provider ever sees KEK material. Today that
 * is `LocalKeyProvider` (keys from env/secret store). An Azure Key Vault
 * provider implements the same interface (wrapKey/unwrapKey map to Key Vault
 * wrapKey/unwrapKey), so switching later needs no data migration.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

export interface KeyEncryptionProvider {
  readonly activeKeyId: string;
  wrapKey(dek: Buffer): Promise<{ keyId: string; wrapped: Buffer }>;
  unwrapKey(keyId: string, wrapped: Buffer): Promise<Buffer>;
}

const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Parses "k1:<base64 32 bytes>,k2:<base64 32 bytes>" into a key map.
 * Throws on malformed input so a bad secret fails at startup.
 */
export function parseKeyring(raw: string): Map<string, Buffer> {
  const keys = new Map<string, Buffer>();
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const idx = part.indexOf(":");
    if (idx <= 0) throw new Error("Keyring entries must look like <id>:<base64key>");
    const id = part.slice(0, idx);
    const key = Buffer.from(part.slice(idx + 1), "base64");
    if (!KEY_ID.test(id)) throw new Error(`Invalid key id "${id}"`);
    if (key.length !== 32) throw new Error(`Key "${id}" must decode to 32 bytes`);
    if (keys.has(id)) throw new Error(`Duplicate key id "${id}"`);
    keys.set(id, key);
  }
  if (keys.size === 0) throw new Error("Keyring is empty");
  return keys;
}

/** AES-256-GCM key wrapping with locally held KEKs. Wrapped = iv(12) | tag(16) | ct(32). */
export class LocalKeyProvider implements KeyEncryptionProvider {
  constructor(
    private readonly keys: Map<string, Buffer>,
    readonly activeKeyId: string,
  ) {
    if (!keys.has(activeKeyId)) {
      throw new Error(`Active key "${activeKeyId}" is not in the keyring`);
    }
  }

  async wrapKey(dek: Buffer) {
    const kek = this.keys.get(this.activeKeyId)!;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", kek, iv);
    cipher.setAAD(Buffer.from(`kek:${this.activeKeyId}`));
    const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
    return {
      keyId: this.activeKeyId,
      wrapped: Buffer.concat([iv, cipher.getAuthTag(), ct]),
    };
  }

  async unwrapKey(keyId: string, wrapped: Buffer) {
    const kek = this.keys.get(keyId);
    if (!kek) throw new Error(`Unknown key id "${keyId}"`);
    if (wrapped.length !== 12 + 16 + 32) throw new Error("Malformed wrapped key");
    const decipher = createDecipheriv("aes-256-gcm", kek, wrapped.subarray(0, 12));
    decipher.setAAD(Buffer.from(`kek:${keyId}`));
    decipher.setAuthTag(wrapped.subarray(12, 28));
    return Buffer.concat([decipher.update(wrapped.subarray(28)), decipher.final()]);
  }
}
