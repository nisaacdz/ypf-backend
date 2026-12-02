import variables from "@/configs/env";
import { FieldEncryptor } from "./fieldEncryption";
import { LocalKeyProvider, parseKeyring } from "./keyProvider";

let instance: FieldEncryptor | null = null;

/**
 * The process-wide encryptor, built lazily from CORE_KEK_KEYS /
 * CORE_KEK_ACTIVE / CORE_BLIND_INDEX_KEY. Throws a clear error when they're
 * not configured, so restricted data is never stored in plain text.
 */
export function getFieldEncryptor(): FieldEncryptor {
  if (instance) return instance;
  const { kekKeys, kekActive, blindIndexKey } = variables.security.encryption;
  if (!kekKeys || !kekActive || !blindIndexKey) {
    throw new Error(
      "Field encryption is not configured: set CORE_KEK_KEYS, CORE_KEK_ACTIVE and CORE_BLIND_INDEX_KEY",
    );
  }
  const bidx = Buffer.from(blindIndexKey, "base64");
  instance = new FieldEncryptor(new LocalKeyProvider(parseKeyring(kekKeys), kekActive), bidx);
  return instance;
}

/** True when encryption keys are configured (used for startup warnings). */
export function isFieldEncryptionConfigured(): boolean {
  const { kekKeys, kekActive, blindIndexKey } = variables.security.encryption;
  return Boolean(kekKeys && kekActive && blindIndexKey);
}

export { FieldEncryptor, isEncrypted, defaultNormalise } from "./fieldEncryption";
export { LocalKeyProvider, parseKeyring, type KeyEncryptionProvider } from "./keyProvider";
