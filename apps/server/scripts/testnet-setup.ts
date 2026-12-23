/**
 * Prepare Stellar testnet accounts for real x402 settlement.
 *
 *   npm run testnet:setup -w @lyra/server
 *
 * Creates (or reuses, from apps/server/.env) three accounts:
 *   payer        the agent account: XLM + USDC trustline; fund it with testnet USDC
 *   payTo        receives payments: XLM + USDC trustline
 *   facilitator  pays settlement fees: XLM only
 *
 * Funds each with Friendbot, submits the trustline transactions, and appends any
 * missing keys to apps/server/.env (gitignored). Existing values are never overwritten.
 * Testnet only: it refuses to talk to any other network.
 */
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

const HORIZON = "https://horizon-testnet.stellar.org";
const FRIENDBOT = "https://friendbot.stellar.org";
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env");
const horizon = new Horizon.Server(HORIZON);

function readEnv(): Record<string, string> {
  if (!existsSync(envFile)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match && match[2]) out[match[1]] = match[2];
  }
  return out;
}

async function exists(account: string): Promise<boolean> {
  try {
    await horizon.loadAccount(account);
    return true;
  } catch {
    return false;
  }
}

async function fund(keypair: Keypair, label: string) {
  if (await exists(keypair.publicKey())) {
    console.log(`  ${label}: already funded`);
    return;
  }
  const response = await fetch(`${FRIENDBOT}?addr=${keypair.publicKey()}`);
  if (!response.ok) throw new Error(`Friendbot refused ${label}: ${response.status} ${await response.text()}`);
  console.log(`  ${label}: funded with testnet XLM`);
}

async function trust(keypair: Keypair, label: string) {
  const account = await horizon.loadAccount(keypair.publicKey());
  const has = account.balances.some(
    (line) => "asset_code" in line && line.asset_code === USDC.code && line.asset_issuer === USDC.issuer,
  );
  if (has) {
    console.log(`  ${label}: USDC trustline present`);
    return;
  }
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: USDC }))
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  const result = await horizon.submitTransaction(tx);
  console.log(`  ${label}: USDC trustline added (${result.hash})`);
}

const env = readEnv();
const payer = env.LYRA_PAYER_SECRET ? Keypair.fromSecret(env.LYRA_PAYER_SECRET) : Keypair.random();
const facilitator = env.LYRA_FACILITATOR_SECRET ? Keypair.fromSecret(env.LYRA_FACILITATOR_SECRET) : Keypair.random();
const payToSecret = env.LYRA_PAYTO_SECRET ? Keypair.fromSecret(env.LYRA_PAYTO_SECRET) : null;
const payTo = payToSecret ?? (env.LYRA_PAYTO_ADDRESS ? null : Keypair.random());

console.log("Funding accounts on Stellar testnet");
await fund(payer, "payer");
await fund(facilitator, "facilitator");
if (payTo) await fund(payTo, "payTo");

console.log("USDC trustlines");
await trust(payer, "payer");
if (payTo) await trust(payTo, "payTo");
else console.log("  payTo: using LYRA_PAYTO_ADDRESS from .env; make sure it has a USDC trustline");

const additions: Record<string, string> = {
  LYRA_SETTLEMENT: "testnet",
  LYRA_PAYER_SECRET: payer.secret(),
  LYRA_FACILITATOR_SECRET: facilitator.secret(),
  ...(payTo ? { LYRA_PAYTO_ADDRESS: payTo.publicKey(), LYRA_PAYTO_SECRET: payTo.secret() } : {}),
};
const missing = Object.entries(additions).filter(([key]) => !env[key]);
if (missing.length) {
  appendFileSync(envFile, `\n# Added by testnet:setup ${new Date().toISOString()}\n${missing.map(([k, v]) => `${k}=${v}`).join("\n")}\n`, {
    mode: 0o600,
  });
  console.log(`Wrote ${missing.map(([k]) => k).join(", ")} to ${envFile}`);
}

console.log(`
Next: fund the payer with testnet USDC.
  1. Open https://faucet.circle.com/ and choose Stellar Testnet.
  2. Paste the payer address: ${payer.publicKey()}
  3. Then run: npm run testnet:e2e -w @lyra/server
`);
