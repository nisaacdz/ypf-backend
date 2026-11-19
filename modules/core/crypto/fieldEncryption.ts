/**
 * Field-level envelope encryption for restricted data: bank and MoMo numbers,
 * national IDs, TINs, SSNIT numbers, salaries.
 *
 * Envelope format (single text column, `*_enc`):
 *   enc:v1:<keyId>:<wrappedDEK>:<iv>:<tag>:<ciphertext>      (base64url parts)
 *
 * `context` (e.g. "fin.vendor_payment_methods.account_no") is bound as GCM
 * additional data, so a ciphertext copied into another column won't decrypt.
 *
 * Blind indexes (`*_bidx`) are keyed HMACs of the normalised value. They
 * support equality lookups ("does any employee or vendor share this account
 * number?") without decrypting. They use a separate key from the KEKs.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "crypto";
import type { KeyEncryptionProvider } from "./keyProvider";

const PREFIX = "enc:v1:";
const CONTEXT = /^[a-z0-9_.]{3,120}$/;

function b64u(buf: Buffer): string {
  return buf.toString("base64url");
}
function fromB64u(s: string): Buffer {
  return Buffer.from(s, "base64url");
}
function assertContext(context: string) {
  if (!CONTEXT.test(context)) {
    throw new Error(`Invalid encryption context "${context}" (use table.column style)`);
  }
}

export function isEncrypted(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(PREFIX);
}

export interface ParsedEnvelope {
  keyId: string;
  wrapped: Buffer;
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

export function parseEnvelope(envelope: string): ParsedEnvelope {
  if (!isEncrypted(envelope)) throw new Error("Value is not an encrypted envelope");
  const parts = envelope.slice(PREFIX.length).split(":");
  if (parts.length !== 5) throw new Error("Malformed encrypted envelope");
  const [keyId, wrapped, iv, tag, ciphertext] = parts;
  return {
    keyId,
    wrapped: fromB64u(wrapped),
    iv: fromB64u(iv),
    tag: fromB64u(tag),
    ciphertext: fromB64u(ciphertext),
  };
}

export class FieldEncryptor {
  constructor(
    private readonly provider: KeyEncryptionProvider,
    private readonly blindIndexKey: Buffer,
  ) {
    if (blindIndexKey.length < 32) throw new Error("Blind index key must be ≥ 32 bytes");
  }

  async encrypt(plaintext: string, context: string): Promise<string> {
    assertContext(context);
    const dek = randomBytes(32);
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", dek, iv);
      cipher.setAAD(Buffer.from(context));
      const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const { keyId, wrapped } = await this.provider.wrapKey(dek);
      return PREFIX + [keyId, b64u(wrapped), b64u(iv), b64u(cipher.getAuthTag()), b64u(ct)].join(":");
    } finally {
      dek.fill(0);
    }
  }

  async decrypt(envelope: string, context: string): Promise<string> {
    assertContext(context);
    const e = parseEnvelope(envelope);
    const dek = await this.provider.unwrapKey(e.keyId, e.wrapped);
    try {
      const decipher = createDecipheriv("aes-256-gcm", dek, e.iv);
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(e.tag);
      return Buffer.concat([decipher.update(e.ciphertext), decipher.final()]).toString("utf8");
    } finally {
      dek.fill(0);
    }
  }

  /** True when the envelope was wrapped by a key other than the active one. */
  needsRewrap(envelope: string): boolean {
    return parseEnvelope(envelope).keyId !== this.provider.activeKeyId;
  }

  /**
   * Key rotation: re-wraps the data key under the active KEK. The ciphertext
   * itself is untouched, so no plaintext is ever produced.
   */
  async rewrap(envelope: string): Promise<string> {
    const e = parseEnvelope(envelope);
    if (e.keyId === this.provider.activeKeyId) return envelope;
    const dek = await this.provider.unwrapKey(e.keyId, e.wrapped);
    try {
      const { keyId, wrapped } = await this.provider.wrapKey(dek);
      return PREFIX + [keyId, b64u(wrapped), b64u(e.iv), b64u(e.tag), b64u(e.ciphertext)].join(":");
    } finally {
      dek.fill(0);
    }
  }

  /**
   * Deterministic keyed hash for equality search. Normalises by default
   * (trim, remove spaces and dashes, uppercase). Pass the same context
   * everywhere the value must be comparable, e.g. "payee.account_no" for both
   * employees and vendors.
   */
  blindIndex(value: string, context: string, normalise = defaultNormalise): string {
    assertContext(context);
    return createHmac("sha256", this.blindIndexKey)
      .update(context)
      .update("\u0000")
      .update(normalise(value))
      .digest("hex");
  }
}

export function defaultNormalise(value: string): string {
  return value.trim().replace(/[\s-]+/g, "").toUpperCase();
}
