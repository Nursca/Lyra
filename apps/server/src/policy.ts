import type { Category, LedgerState } from "./types.js";

export type Denial = { invalidReason: string; invalidMessage: string };
import { addAtomic, cmpAtomic, formatUsdc, subAtomic } from "./stellar.js";
import { reservedAtomic } from "./store.js";

/**
 * The agent account's own spending policy, checked by the payer before it signs.
 *
 * `amountAtomic` and `category` must come from LYRA's catalogue, not from the
 * provider's 402 response, so a provider cannot relabel or reprice itself past it.
 * `balanceAtomic` is the spendable balance: on-chain USDC in testnet mode, or the
 * simulated ledger. Amounts already reserved by in-flight payments count against both.
 */
export function policyDenial(
  state: LedgerState,
  payment: { amountAtomic: string; category: Category },
  balanceAtomic: string | null | undefined,
): Denial | null {
  const amount = payment.amountAtomic;
  const held = reservedAtomic(state);
  const category = payment.category;
  const policy = state.policy;

  if (policy.paused) {
    return deny("spending_policy", "Agent spending is paused.");
  }
  if (!policy.autonomousCategories.includes(category)) {
    return deny("spending_policy", `The ${category} category is outside the autonomous budget.`);
  }
  if (cmpAtomic(amount, policy.maxPerRequestAtomic) > 0) {
    return deny(
      "spending_policy",
      `Price ${formatUsdc(amount)} USDC is above the per-request cap of ${formatUsdc(policy.maxPerRequestAtomic)} USDC.`,
    );
  }
  if (cmpAtomic(amount, policy.confirmationLineAtomic) > 0) {
    return deny(
      "spending_policy",
      `Price ${formatUsdc(amount)} USDC is above the autonomous confirmation line of ${formatUsdc(policy.confirmationLineAtomic)} USDC.`,
    );
  }
  const remaining = subAtomic(policy.dailyBudgetAtomic, addAtomic(state.spentTodayAtomic, held));
  if (cmpAtomic(amount, remaining) > 0) {
    return deny(
      "spending_policy",
      `Daily budget remaining is ${formatUsdc(remaining)} USDC.`,
    );
  }
  if (balanceAtomic === null) {
    return deny("insufficient_funds", "The agent account has no testnet USDC (no account or no USDC trustline).");
  }
  // Unknown balance (Horizon unreachable): the facilitator's on-chain check decides.
  const available = balanceAtomic === undefined ? null : subAtomic(balanceAtomic, held);
  if (available !== null && cmpAtomic(amount, available) > 0) {
    return deny("insufficient_funds", `Available balance is ${formatUsdc(available)} USDC.`);
  }
  return null;
}

function deny(invalidReason: string, invalidMessage: string): Denial {
  return { invalidReason, invalidMessage };
}

export function isCategory(value: string): value is Category {
  return ["finance", "weather", "research", "data", "maps", "commerce", "developer"].includes(value);
}
