import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIRMATION_NEEDED, policyDenial } from "../src/policy.js";
import { defaultPolicy, type AccountState } from "../src/store.js";

const state = (): AccountState => ({
  policy: { ...defaultPolicy(), maxPerRequestAtomic: "500000", confirmationLineAtomic: "200000" },
  spentDate: "2026-12-29",
  spentTodayAtomic: "0",
  reservedAtomic: "0",
  simulatedBalanceAtomic: "0",
});

test("a price above the confirmation line needs the owner's approval, and approval lifts only that check", () => {
  const payment = { amountAtomic: "300000", category: "finance" as const };
  assert.equal(policyDenial(state(), payment, "10000000")?.invalidReason, CONFIRMATION_NEEDED);
  assert.equal(policyDenial(state(), payment, "10000000", { confirmed: true }), null);
  assert.equal(policyDenial(state(), { amountAtomic: "100000", category: "finance" }, "10000000"), null);
  // Approval never lifts the per-request cap, the category list or the balance.
  assert.equal(policyDenial(state(), { amountAtomic: "600000", category: "finance" }, "10000000", { confirmed: true })?.invalidReason, "spending_policy");
  assert.equal(policyDenial(state(), { amountAtomic: "300000", category: "commerce" }, "10000000", { confirmed: true })?.invalidReason, "spending_policy");
  assert.equal(policyDenial(state(), payment, "100", { confirmed: true })?.invalidReason, "insufficient_funds");
});
