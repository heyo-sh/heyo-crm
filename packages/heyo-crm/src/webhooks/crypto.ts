import { base64url, fromBase64url } from "../auth/crypto";

/**
 * Webhook secrets at rest.
 *
 * A secret is what signs every delivery, so a database dump must not be
 * enough to forge one. It is encrypted with AES-256-GCM under a key
 * derived from the Worker secret `ENCRYPTION_KEY` (`integration.encryptionKey`),
 * which lives with the deployment and not in D1. Web Crypto only, as the
 * rest of the auth layer: the same code runs in the Worker and in the CLI.
 *
 * The stored form is `v1.<iv>.<ciphertext>`, base64url, so a later scheme
 * can be told apart from this one without re-encrypting what exists. The
 * key is SHA-256 of the configured string: any string long enough to be a
 * secret works, and the derivation is deterministic, so two isolates with
 * the same `ENCRYPTION_KEY` read each other's rows.
 *
 * No counterpart in Heyo CMS, which stores the secret as given.
 */
const scheme = "v1";
const ivLength = 12;

async function aesKey(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptSecret(plaintext: string, encryptionKey: string): Promise<string> {
  const key = await aesKey(encryptionKey);
  const iv = crypto.getRandomValues(new Uint8Array(ivLength));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `${scheme}.${base64url(iv)}.${base64url(new Uint8Array(ciphertext))}`;
}

/**
 * Throws on a wrong key or a tampered row rather than returning garbage:
 * a signature made with garbage would fail at the receiver with no hint
 * of why, and the panel would show a delivered `200` that was never
 * verified. The error is the operator's, not the caller's.
 */
export async function decryptSecret(stored: string, encryptionKey: string): Promise<string> {
  const [version, iv, ciphertext] = stored.split(".");
  if (version !== scheme || !iv || !ciphertext) {
    throw new Error("The stored webhook secret is not in a known format.");
  }
  const key = await aesKey(encryptionKey);
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64url(iv) as BufferSource },
      key,
      fromBase64url(ciphertext) as BufferSource,
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    throw new Error(
      "The webhook secret could not be decrypted; ENCRYPTION_KEY changed since it was stored.",
    );
  }
}
