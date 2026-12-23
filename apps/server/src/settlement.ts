import { x402Client, x402HTTPClient } from "@x402/core/client";
import { x402Facilitator } from "@x402/core/facilitator";
import { HTTPFacilitatorClient, x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
import type { Network } from "@x402/core/types";
import { createEd25519Signer, STELLAR_TESTNET_CAIP2, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { ExactStellarScheme as StellarClientScheme } from "@x402/stellar/exact/client";
import { ExactStellarScheme as StellarFacilitatorScheme } from "@x402/stellar/exact/facilitator";
import { ExactStellarScheme as StellarServerScheme } from "@x402/stellar/exact/server";
import { StrKey } from "@stellar/stellar-sdk";
import { isProduction } from "./config.js";
import { ConfigError, payerKeys } from "./keys.js";
import { SimulatedClientScheme, SimulatedFacilitatorScheme } from "./simulated.js";

/**
 * Settlement wiring.
 *
 * testnet   Real x402 on Stellar testnet: the payer signs Soroban auth entries with the
 *           official @x402/stellar scheme, and a facilitator submits the USDC transfer.
 *           The facilitator is external (LYRA_FACILITATOR_URL) or runs in-process with
 *           its own XLM-funded fee account (LYRA_FACILITATOR_SECRET).
 * simulated Local ledger, no network. Development and tests only; production refuses it.
 */
export type SettlementMode = "testnet" | "simulated";

export const NETWORK: Network = STELLAR_TESTNET_CAIP2;
export const USDC_CONTRACT = USDC_TESTNET_ADDRESS;
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const HORIZON_TESTNET = "https://horizon-testnet.stellar.org";

export function settlementMode(): SettlementMode {
  const explicit = process.env.LYRA_SETTLEMENT?.trim();
  let mode: SettlementMode;
  if (explicit === "testnet" || explicit === "simulated") mode = explicit;
  else if (explicit) throw new ConfigError(`LYRA_SETTLEMENT must be "testnet" or "simulated", not "${explicit}".`);
  else mode = process.env.LYRA_FACILITATOR_URL || process.env.LYRA_FACILITATOR_SECRET ? "testnet" : "simulated";
  if (mode === "simulated" && isProduction()) {
    throw new ConfigError("Simulated settlement is disabled in production. Set LYRA_FACILITATOR_SECRET or LYRA_FACILITATOR_URL.");
  }
  return mode;
}

function rpcConfig() {
  const url = process.env.LYRA_STELLAR_RPC_URL?.trim();
  return url ? { url } : undefined;
}

let local: x402Facilitator | null = null;

/** The in-process facilitator, or null when LYRA settles through an external one. */
export function localFacilitator(): x402Facilitator | null {
  if (process.env.LYRA_FACILITATOR_URL) return null;
  if (local) return local;
  const facilitator = new x402Facilitator();
  if (settlementMode() === "simulated") {
    facilitator.register(NETWORK, new SimulatedFacilitatorScheme());
  } else {
    const secret = process.env.LYRA_FACILITATOR_SECRET?.trim() ?? "";
    if (!StrKey.isValidEd25519SecretSeed(secret)) {
      throw new ConfigError("LYRA_FACILITATOR_SECRET must be the Stellar secret seed of an XLM-funded fee account.");
    }
    const signer = createEd25519Signer(secret, NETWORK);
    facilitator.register(NETWORK, new StellarFacilitatorScheme([signer], { rpcConfig: rpcConfig() }));
  }
  local = facilitator;
  return facilitator;
}

function facilitatorClient(): FacilitatorClient {
  const url = process.env.LYRA_FACILITATOR_URL?.trim();
  if (url) {
    const key = process.env.LYRA_FACILITATOR_API_KEY?.trim();
    return new HTTPFacilitatorClient({
      url,
      createAuthHeaders: key
        ? async () => {
            const headers = { Authorization: `Bearer ${key}` };
            return { verify: headers, settle: headers, supported: headers };
          }
        : undefined,
    });
  }
  const facilitator = localFacilitator()!;
  return {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () => facilitator.getSupported() as Awaited<ReturnType<FacilitatorClient["getSupported"]>>,
  };
}

let server: Promise<x402ResourceServer> | null = null;

/** The x402 resource server that builds requirements and verifies/settles through the facilitator. */
export function resourceServer(): Promise<x402ResourceServer> {
  if (!server) {
    server = (async () => {
      const instance = new x402ResourceServer(facilitatorClient()).register(NETWORK, new StellarServerScheme());
      await instance.initialize();
      return instance;
    })();
    // A failed start (facilitator unreachable) should be retried on the next request.
    server.catch(() => {
      server = null;
    });
  }
  return server;
}

let payer: x402HTTPClient | null = null;

/** The agent account's x402 client. LYRA's spending policy runs before it is asked to sign. */
export function payerClient(): x402HTTPClient {
  if (payer) return payer;
  const { secret } = payerKeys();
  const scheme =
    settlementMode() === "testnet"
      ? new StellarClientScheme(createEd25519Signer(secret, NETWORK), rpcConfig())
      : new SimulatedClientScheme(secret);
  payer = new x402HTTPClient(
    x402Client.fromConfig({
      schemes: [{ network: NETWORK, client: scheme }],
      // Hard rail under LYRA's own policy: pay only in testnet USDC, at most 1 USDC per payment.
      spendControls: {
        maxAmountPerPayment: false,
        allowedAssets: [{ network: NETWORK, asset: USDC_CONTRACT, maxAmountPerPayment: "10000000" }],
      },
    }),
  );
  return payer;
}

export function explorerUrl(transaction: string): string | null {
  return transaction ? `https://stellar.expert/explorer/testnet/tx/${transaction}` : null;
}

let balanceCache: { account: string; atomic: string | null; at: number } | null = null;

/**
 * The account's testnet USDC balance from Horizon, in atomic units, cached for 10 s.
 * Null when the account does not exist or has no USDC trustline.
 */
export async function onChainUsdcBalance(account: string): Promise<string | null> {
  if (balanceCache && balanceCache.account === account && Date.now() - balanceCache.at < 10_000) {
    return balanceCache.atomic;
  }
  const response = await fetch(`${HORIZON_TESTNET}/accounts/${account}`, { headers: { accept: "application/json" } });
  let atomic: string | null = null;
  if (response.ok) {
    const body = (await response.json()) as { balances?: Array<{ asset_code?: string; asset_issuer?: string; balance: string }> };
    const line = body.balances?.find((item) => item.asset_code === "USDC" && item.asset_issuer === USDC_ISSUER);
    if (line) {
      const [whole, frac = ""] = line.balance.split(".");
      atomic = (BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0").slice(0, 7))).toString();
    }
  } else if (response.status !== 404) {
    throw new Error(`Horizon answered ${response.status} for the account balance.`);
  }
  balanceCache = { account, atomic, at: Date.now() };
  return atomic;
}

export function forgetBalance() {
  balanceCache = null;
}

/** For tests: drop cached clients so a changed environment takes effect. */
export function resetSettlement() {
  local = null;
  server = null;
  payer = null;
  balanceCache = null;
}
