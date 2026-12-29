import { AsyncLocalStorage } from "node:async_hooks";
import { parseUsdc } from "./stellar.js";

/**
 * Judge demo allowance. A signed-in wallet that is not the owner may spend a small amount
 * of the agent account's testnet USDC each UTC day, so anyone can see a real payment settle.
 *
 * Every demo payment still passes the owner's spending policy. On top of that it must fit
 * the wallet's daily allowance and LYRA's total demo allowance for the day, it never goes
 * above the confirmation line (a demo wallet cannot approve), and the agent plans with the
 * rule-based planner, so a demo run never spends LLM credits.
 *
 *   LYRA_DEMO_WALLET_DAILY_USDC  per wallet per day, default 0.005; 0 turns the demo off
 *   LYRA_DEMO_TOTAL_DAILY_USDC   all demo wallets together per day, default 0.25
 */
export type DemoLimits = { walletAtomic: string; totalAtomic: string };

export function demoLimits(): DemoLimits | null {
  const wallet = parseUsdc(process.env.LYRA_DEMO_WALLET_DAILY_USDC?.trim() || "0.005");
  const total = parseUsdc(process.env.LYRA_DEMO_TOTAL_DAILY_USDC?.trim() || "0.25");
  if (wallet === null || total === null || BigInt(wallet) <= 0n || BigInt(total) <= 0n) return null;
  return { walletAtomic: wallet, totalAtomic: total };
}

/** Set while a demo wallet's request runs: executePaid charges the allowance. */
export const demoCaller = new AsyncLocalStorage<{ account: string }>();
