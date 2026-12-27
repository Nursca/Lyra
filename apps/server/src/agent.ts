import { executableInCategory, getApi, searchApis } from "./catalogue.js";
import { categoryOf, interpret, operationOf, searchQuery, type Intent } from "./intent.js";
import { policyDenial } from "./policy.js";
import { cmpAtomic, formatUsdc } from "./stellar.js";
import { USDC_ISSUER } from "./settlement.js";
import { randomBytes } from "node:crypto";
import type { PaymentPayload, PaymentRequired, SettleResponse } from "@x402/core/types";
import type { AgentEvent, AgentResult, ApiRecord, CandidateView, OperationId, Receipt } from "./types.js";
import { store } from "./store.js";
import { explorerUrl, forgetBalance, payerClient, settlementMode } from "./settlement.js";
import { spendableBalance } from "./wallet.js";
import { payToAddress } from "./keys.js";

const STEP_TITLES = {
  instruction: "Instruction",
  discover: "Discovery",
  evaluate: "Pricing",
  payment: "Payment",
  execute: "Execution",
  result: "Result",
} as const;

/** Run the agent: the LLM planner when a Claude credential is configured, else the rule-based one. */
export async function* runAgent(instruction: string, origin: string): AsyncGenerator<AgentEvent> {
  const { llmPlannerEnabled, runLlmAgent } = await import("./planner.js");
  if (llmPlannerEnabled()) {
    yield* runLlmAgent(instruction, origin);
    return;
  }
  yield* runRulesAgent(instruction, origin);
}

export async function* runRulesAgent(instruction: string, origin: string): AsyncGenerator<AgentEvent> {
  const trimmed = instruction.trim();
  const intent = interpret(trimmed);
  yield {
    type: "step",
    step: "instruction",
    title: STEP_TITLES.instruction,
    detail: { instruction: trimmed, intent },
  };

  if (intent.kind === "unknown") {
    const found = searchApis(trimmed, 6).map((api) => toCandidate(api, api.score, false, ["Shown from search. The instruction did not match an executable operation."]));
    const result: AgentResult = {
      status: "no_match",
      instruction: trimmed,
      answer: "No executable operation matched that instruction. The index below is discovery only.",
      selected: null,
      candidates: found,
      data: null,
      receipt: null,
      protocol: null,
    };
    yield { type: "step", step: "discover", title: STEP_TITLES.discover, detail: { query: trimmed, count: found.length } };
    yield { type: "step", step: "result", title: STEP_TITLES.result, detail: { status: "no_match", answer: result.answer } };
    yield { type: "done", result };
    return;
  }

  const query = searchQuery(intent);
  const ranked = searchApis(query, 80);
  const scores = new Map(ranked.map((api) => [api.slug, api.score]));
  const category = categoryOf(intent);
  const pool = new Map<string, ApiRecord & { score: number }>();
  for (const api of category ? executableInCategory(category) : []) {
    pool.set(api.slug, { ...api, score: scores.get(api.slug) ?? 0 });
  }
  for (const api of ranked.slice(0, 6)) pool.set(api.slug, api);

  yield {
    type: "step",
    step: "discover",
    title: STEP_TITLES.discover,
    detail: {
      query,
      count: pool.size,
      names: [...pool.values()].map((api) => api.name),
    },
  };

  const balance = await spendableBalance();
  const account = await (await store()).account();
  const ledger = {
    policy: account.policy,
    // An unknown balance (Horizon unreachable) does not rule candidates out.
    balanceAtomic: balance === undefined ? "1000000000000" : (balance ?? "0"),
    spentTodayAtomic: account.spentTodayAtomic,
  };

  const operation = operationOf(intent) as OperationId;
  let candidates = [...pool.values()].map((api) =>
    annotate(api, intent.kind === "fx" ? { base: intent.base, quote: intent.quote } : null, operation, api.score, ledger.policy, ledger.balanceAtomic, ledger.spentTodayAtomic),
  );
  const eligible = candidates.filter((candidate) => candidate.eligible);
  eligible.sort((a, b) => cmpAtomic(a.priceAtomic, b.priceAtomic) || b.score - a.score);
  const winner = eligible[0] ?? null;
  candidates = candidates
    .map((candidate) => ({ ...candidate, selected: winner?.slug === candidate.slug }))
    .sort(
      (a, b) =>
        Number(b.selected) - Number(a.selected) ||
        Number(b.eligible) - Number(a.eligible) ||
        Number(a.access === "indexed") - Number(b.access === "indexed") ||
        b.score - a.score,
    );

  yield {
    type: "step",
    step: "evaluate",
    title: STEP_TITLES.evaluate,
    detail: { candidates, selected: winner?.slug ?? null },
  };

  if (!winner) {
    const lead = candidates.find((candidate) => candidate.access !== "indexed") ?? candidates[0];
    const answer = lead
      ? `No API could be called. ${lead.name}: ${lead.reasons[0]}`
      : "Nothing in the catalogue matched.";
    const result: AgentResult = {
      status: candidates.some((candidate) => candidate.access !== "indexed") ? "blocked" : "no_match",
      instruction: trimmed,
      answer,
      selected: null,
      candidates,
      data: null,
      receipt: null,
      protocol: null,
    };
    yield { type: "step", step: "payment", title: STEP_TITLES.payment, detail: { status: "skipped", reason: answer } };
    yield { type: "step", step: "result", title: STEP_TITLES.result, detail: { status: result.status, answer } };
    yield { type: "done", result };
    return;
  }

  const api = getApi(winner.slug);
  const op = api?.operations.find((item) => item.id === operation);
  if (!api || !op) {
    yield { type: "error", error: "Selected API disappeared from the catalogue." };
    return;
  }

  const paid = await executePaid({
    origin,
    api,
    operation,
    params: paramsFor(intent),
  });

  yield { type: "step", step: "payment", title: STEP_TITLES.payment, detail: paid.paymentDetail };

  if (paid.status !== "completed") {
    const result: AgentResult = {
      status: paid.status,
      instruction: trimmed,
      answer: paid.message,
      selected: winner,
      candidates,
      data: null,
      receipt: null,
      protocol: paid.protocol,
    };
    yield { type: "step", step: "execute", title: STEP_TITLES.execute, detail: { status: "skipped" } };
    yield { type: "step", step: "result", title: STEP_TITLES.result, detail: { status: paid.status, answer: paid.message } };
    yield { type: "done", result };
    return;
  }

  yield {
    type: "step",
    step: "execute",
    title: STEP_TITLES.execute,
    detail: { source: (paid.data?.source as string) ?? api.name, slug: api.slug },
  };

  const answer = typeof paid.data?.text === "string" ? paid.data.text : "The call completed.";
  const result: AgentResult = {
    status: "completed",
    instruction: trimmed,
    answer,
    selected: winner,
    candidates,
    data: paid.data,
    receipt: paid.receipt,
    protocol: paid.protocol,
  };
  yield {
    type: "step",
    step: "result",
    title: STEP_TITLES.result,
    detail: { status: "completed", answer, receiptId: paid.receipt?.id ?? null },
  };
  yield { type: "done", result };
}

function paramsFor(intent: Intent): Record<string, string> {
  if (intent.kind === "fx") return { base: intent.base, quote: intent.quote };
  if (intent.kind === "weather") return { place: intent.place };
  if (intent.kind === "holidays") return { country: intent.country };
  return {};
}

export function annotate(
  api: ApiRecord,
  pair: { base: string; quote: string } | null,
  operation: OperationId,
  score: number,
  policy: { paused: boolean; autonomousCategories: string[]; maxPerRequestAtomic: string; confirmationLineAtomic: string; dailyBudgetAtomic: string },
  balanceAtomic: string,
  spentTodayAtomic: string,
): CandidateView {
  const reasons: string[] = [];
  let eligible = true;
  const op = api.operations.find((item) => item.id === operation);
  const priceAtomic = op?.priceAtomic ?? api.priceAtomic;

  if (api.access === "indexed") {
    eligible = false;
    reasons.push("No provider authorization. Execution is disabled.");
  } else if (!op) {
    eligible = false;
    reasons.push("Does not offer this operation.");
  }

  if (eligible && pair) {
    const covers =
      api.currencies === "any" ||
      (api.currencies.includes(pair.base) && api.currencies.includes(pair.quote));
    if (!covers) {
      eligible = false;
      reasons.push(`Does not cover ${pair.base}/${pair.quote}.`);
    }
  }

  if (eligible && policy.paused) {
    eligible = false;
    reasons.push("Spending is paused.");
  }
  if (eligible && !policy.autonomousCategories.includes(api.category)) {
    eligible = false;
    reasons.push("Category is outside the autonomous budget.");
  }
  if (eligible && cmpAtomic(priceAtomic, policy.maxPerRequestAtomic) > 0) {
    eligible = false;
    reasons.push(`Above the per-request cap of ${formatUsdc(policy.maxPerRequestAtomic)} USDC.`);
  }
  if (eligible && cmpAtomic(priceAtomic, policy.confirmationLineAtomic) > 0) {
    eligible = false;
    reasons.push(`Above the confirmation line of ${formatUsdc(policy.confirmationLineAtomic)} USDC.`);
  }
  const remaining = (BigInt(policy.dailyBudgetAtomic) - BigInt(spentTodayAtomic)).toString();
  if (eligible && cmpAtomic(priceAtomic, remaining) > 0) {
    eligible = false;
    reasons.push("Daily budget would be exceeded.");
  }
  if (eligible && cmpAtomic(priceAtomic, balanceAtomic) > 0) {
    eligible = false;
    reasons.push("Demo balance is too low.");
  }
  if (eligible) {
    reasons.push(
      `${api.access === "native" ? "Native x402" : "Authorized adapter"} at ${formatUsdc(priceAtomic)} USDC.`,
    );
  }

  return {
    slug: api.slug,
    name: api.name,
    access: api.access,
    category: api.category,
    priceAtomic,
    priceUsdc: formatUsdc(priceAtomic),
    score,
    latencyMs: api.latencyMs,
    eligible,
    selected: false,
    reasons,
  };
}

function toCandidate(api: ApiRecord, score: number, eligible: boolean, reasons: string[]): CandidateView {
  return {
    slug: api.slug,
    name: api.name,
    access: api.access,
    category: api.category,
    priceAtomic: api.priceAtomic,
    priceUsdc: formatUsdc(api.priceAtomic),
    score,
    latencyMs: api.latencyMs,
    eligible,
    selected: false,
    reasons,
  };
}

export type Paid = {
  status: "completed" | "blocked" | "upstream_error";
  message: string;
  data: Record<string, unknown> | null;
  receipt: AgentResult["receipt"];
  protocol: AgentResult["protocol"];
  paymentDetail: Record<string, unknown>;
};

export async function executePaid(input: {
  origin: string;
  api: ApiRecord;
  operation: OperationId;
  params: Record<string, string>;
}): Promise<Paid> {
  const op = input.api.operations.find((item) => item.id === input.operation);
  if (!op) {
    return refused("That operation is not executable.", null, { status: "skipped" });
  }
  const client = payerClient();
  const url = resourceUrl(input.origin, op.path);
  for (const [key, value] of Object.entries(input.params)) url.searchParams.set(key, value);

  // Don't follow redirects: a redirect here is almost always Deployment Protection sending
  // the request to a login page, and the payment must go to the resource itself.
  const first = await fetch(url, { redirect: "manual" });
  const firstBody = await first.json().catch(() => null);
  if (first.status !== 402) {
    return refused(selfCallProblem(first.status, url), null, { status: "unexpected", http: first.status, url: url.toString() });
  }
  let paymentRequired: PaymentRequired;
  try {
    paymentRequired = client.getPaymentRequiredResponse((name) => first.headers.get(name), firstBody);
  } catch {
    return refused("The 402 response did not carry valid x402 payment requirements.", null, { status: "unexpected", http: 402 });
  }
  const requirements = paymentRequired.accepts.find((item) => item.network === "stellar:testnet" && item.scheme === "exact");
  if (!requirements) {
    return refused("The provider does not accept Stellar testnet USDC.", paymentRequired, { status: "unsupported" });
  }
  const summary = { amountUsdc: formatUsdc(requirements.amount), paymentRequired };

  // The agent only pays LYRA's own resources: any other payee means the origin is wrong.
  if (requirements.payTo !== payToAddress()) {
    const reason = "The resource asked to be paid to an unknown account. Nothing was signed.";
    return refused(reason, paymentRequired, { status: "refused", reason, payTo: requirements.payTo, ...summary });
  }

  // Never pay more than the catalogue lists for this operation.
  if (BigInt(requirements.amount) > BigInt(op.priceAtomic)) {
    const reason = `The provider asked ${formatUsdc(requirements.amount)} USDC; the catalogue lists ${formatUsdc(op.priceAtomic)} USDC.`;
    return refused(reason, paymentRequired, { status: "refused", http: 402, reason, ...summary });
  }

  // The spending policy is the authorization boundary: check it and reserve the
  // amount atomically, before anything is signed.
  const reservation = `pay_${randomBytes(8).toString("hex")}`;
  const balance = await spendableBalance();
  const ledgerStore = await store();
  const denial = await ledgerStore.reserve({
    id: reservation,
    amountAtomic: requirements.amount,
    expiresAt: Math.floor(Date.now() / 1000) + 300,
    check: (state) => policyDenial(state, { amountAtomic: requirements.amount, category: input.api.category }, balance),
  });
  if (denial) {
    return {
      ...refused(denial.invalidMessage, paymentRequired, { status: "refused", http: 402, reason: denial.invalidMessage, ...summary }),
      protocol: { paymentRequired, paymentSignature: null, verify: { isValid: false, ...denial }, settle: null },
    };
  }

  let paymentSignature: PaymentPayload | null = null;
  try {
    paymentSignature = await client.createPaymentPayload(paymentRequired);
    const second = await fetch(url, { headers: client.encodePaymentSignatureHeader(paymentSignature) });
    const body = (await second.json().catch(() => ({}))) as {
      data?: Record<string, unknown>;
      settlement?: SettleResponse;
      error?: string;
      message?: string;
      verify?: { isValid: boolean; invalidReason?: string; invalidMessage?: string };
    };

    if (second.status === 502) {
      return {
        status: "upstream_error",
        message: body.message ?? "The upstream API failed. Nothing was settled.",
        data: null,
        receipt: null,
        protocol: { paymentRequired, paymentSignature, verify: { isValid: true }, settle: null },
        paymentDetail: { status: "verified_not_settled", http: 502, ...summary },
      };
    }

    let settle: SettleResponse | null = null;
    try {
      settle = second.ok ? client.getPaymentSettleResponse((name) => second.headers.get(name)) : null;
    } catch {
      settle = null;
    }
    if (!second.ok || !settle?.success) {
      const reason =
        body.verify?.invalidMessage ?? body.settlement?.errorMessage ?? body.settlement?.errorReason ?? body.message ?? body.error ?? "Payment was not accepted.";
      return {
        status: "blocked",
        message: reason,
        data: null,
        receipt: null,
        protocol: { paymentRequired, paymentSignature, verify: body.verify ?? null, settle: body.settlement ?? settle },
        paymentDetail: { status: "rejected", http: second.status, reason, paymentRequired },
      };
    }

    const mode = settlementMode();
    const receipt: Receipt = {
      id: `rec_${randomBytes(8).toString("hex")}`,
      createdAt: new Date().toISOString(),
      network: requirements.network,
      scheme: requirements.scheme,
      x402Version: paymentRequired.x402Version,
      asset: "USDC",
      assetContract: requirements.asset,
      issuer: USDC_ISSUER,
      amountAtomic: settle.amount ?? requirements.amount,
      amountUsdc: formatUsdc(settle.amount ?? requirements.amount),
      payer: settle.payer ?? "",
      payTo: requirements.payTo,
      resourceUrl: paymentRequired.resource.url,
      serviceName: input.api.name,
      apiSlug: input.api.slug,
      operation: input.operation,
      category: input.api.category,
      settlementMode: mode,
      transaction: settle.transaction,
      explorerUrl: explorerUrl(settle.transaction),
      description: `${input.api.name} · ${op.title}`,
    };
    try {
      await ledgerStore.recordSettlement(receipt);
    } catch (error) {
      // The money already moved on-chain: report success and keep the hash, but say loudly that
      // the receipt was not stored, so the daily spend can be reconciled from the chain.
      console.error(`Settled ${receipt.transaction || receipt.id} but could not record it:`, error);
    }
    forgetBalance();

    return {
      status: "completed",
      message: "Settled.",
      data: body.data ?? null,
      receipt,
      protocol: { paymentRequired, paymentSignature, verify: { isValid: true, payer: settle.payer }, settle },
      paymentDetail: {
        status: "settled",
        challenge: 402,
        settledHttp: 200,
        amountUsdc: receipt.amountUsdc,
        network: requirements.network,
        asset: requirements.asset,
        payTo: requirements.payTo,
        receiptId: receipt.id,
        transaction: receipt.transaction,
        explorerUrl: receipt.explorerUrl,
        settlementMode: mode,
        paymentRequired,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Payment failed.";
    return {
      status: "blocked",
      message: `Payment could not be completed: ${message}`,
      data: null,
      receipt: null,
      protocol: { paymentRequired, paymentSignature, verify: null, settle: null },
      paymentDetail: { status: "failed", reason: message, paymentRequired },
    };
  } finally {
    await ledgerStore.release(reservation).catch((error) => console.error("Could not release reservation", reservation, error));
  }
}

function refused(message: string, paymentRequired: PaymentRequired | null, paymentDetail: Record<string, unknown>): Paid {
  return {
    status: "blocked",
    message,
    data: null,
    receipt: null,
    protocol: paymentRequired ? { paymentRequired, paymentSignature: null, verify: null, settle: null } : null,
    paymentDetail,
  };
}

/** Explain why LYRA's own resource did not answer 402, in terms the operator can act on. */
export function selfCallProblem(status: number, url: URL): string {
  const where = `${url.origin}${url.pathname}`;
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    return `The agent could not reach its own API at ${where} (HTTP ${status}); the address is likely behind Vercel Deployment Protection. Set LYRA_ORIGIN to the public address, e.g. https://your-domain/api.`;
  }
  if (status === 404) {
    return `The agent's own API answered 404 at ${where}. Check LYRA_ORIGIN and the /api routing.`;
  }
  return `The resource at ${where} answered HTTP ${status} instead of 402 Payment Required.`;
}

/**
 * Join LYRA's origin and a resource path. `new URL("/v1/x", "https://host/api")` would
 * drop the base's /api, because a path starting with "/" replaces the whole base path.
 */
export function resourceUrl(origin: string, path: string): URL {
  return new URL(`${origin.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`);
}
