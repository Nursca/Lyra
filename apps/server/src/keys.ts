import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-base";
import { isProduction } from "./config.js";
import { dataDir } from "./store.js";

/**
 * Signing keys live outside the ledger.
 *
 * - `LYRA_PAYER_SECRET`: the agent account's Stellar secret seed (S...).
 * - `LYRA_PAYTO_ADDRESS`: the account that receives payments (G...).
 *
 * Production requires both. Local development generates a pair once and keeps
 * it in `<data dir>/dev-keys.json`, which is gitignored and never served.
 */
/** A required setting is missing or malformed. Safe to show its message to clients. */
export class ConfigError extends Error {}

export type PayerKeys = { secret: string; publicKey: string };

type DevKeys = { payerSecret: string; payTo: string };

let cachedDev: DevKeys | null = null;

export function payerKeys(): PayerKeys {
  const secret = process.env.LYRA_PAYER_SECRET?.trim() || (isProduction() ? "" : devKeys().payerSecret);
  if (!secret) throw new ConfigError("LYRA_PAYER_SECRET is not set.");
  if (!StrKey.isValidEd25519SecretSeed(secret)) throw new ConfigError("LYRA_PAYER_SECRET is not a valid Stellar secret seed.");
  return { secret, publicKey: Keypair.fromSecret(secret).publicKey() };
}

export function payerPublicKey(): string {
  return payerKeys().publicKey;
}

export function payToAddress(): string {
  const address = process.env.LYRA_PAYTO_ADDRESS?.trim() || (isProduction() ? "" : devKeys().payTo);
  if (!address) throw new ConfigError("LYRA_PAYTO_ADDRESS is not set.");
  if (!StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) {
    throw new ConfigError("LYRA_PAYTO_ADDRESS is not a valid Stellar account or contract address.");
  }
  return address;
}

/** Called by the store when it finds a secret in an old ledger file. */
export function adoptLegacyDevKeys(keys: DevKeys) {
  if (isProduction()) return;
  const file = devKeysFile();
  try {
    readFileSync(file, "utf8");
    return; // already have dev keys; keep them
  } catch {
    writeDevKeys(file, keys);
    cachedDev = keys;
  }
}

function devKeys(): DevKeys {
  if (cachedDev) return cachedDev;
  const file = devKeysFile();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as DevKeys;
    if (parsed.payerSecret && parsed.payTo) {
      cachedDev = parsed;
      return parsed;
    }
  } catch {
    // fall through and create
  }
  const keys = { payerSecret: Keypair.random().secret(), payTo: Keypair.random().publicKey() };
  writeDevKeys(file, keys);
  cachedDev = keys;
  return keys;
}

function devKeysFile(): string {
  return path.join(dataDir(), "dev-keys.json");
}

function writeDevKeys(file: string, keys: DevKeys) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
}
