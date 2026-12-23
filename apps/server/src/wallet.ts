import { payerPublicKey } from "./keys.js";
import { onChainUsdcBalance, settlementMode } from "./settlement.js";
import { store } from "./store.js";

/**
 * What the agent account can spend: on-chain testnet USDC, or the simulated ledger.
 * Null means none (no account or no trustline). Undefined means Horizon could not be
 * reached; the facilitator still checks funds on-chain before anything settles.
 */
export async function spendableBalance(): Promise<string | null | undefined> {
  if (settlementMode() !== "testnet") return (await (await store()).account()).simulatedBalanceAtomic;
  try {
    return await onChainUsdcBalance(payerPublicKey());
  } catch (error) {
    console.warn(`Could not read the USDC balance from Horizon: ${error instanceof Error ? error.message : error}`);
    return undefined;
  }
}
