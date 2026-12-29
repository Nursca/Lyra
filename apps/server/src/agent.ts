import { executableInCategory, getApi, loadCatalogue, searchApis } from "./catalogue.js";
import { categoryOf, interpret, operationOf, searchQuery, type Intent } from "./intent.js";
import { CONFIRMATION_NEEDED, policyDenial } from "./policy.js";
import { demoCaller, demoLimits } from "./demo.js";
import { cmpAtomic, formatUsdc } from "./stellar.js";
import { NETWORK, USDC_CONTRACT, USDC_ISSUER } from "./settlement.js";
import { randomBytes } from "node:crypto";
import type { PaymentPayload, PaymentRequired, SettleResponse } from "@x402/core/types";
import type { AgentEvent, AgentResult, ApiRecord, CandidateView, Confirmation, OperationId, Receipt } from "./types.js";
import { store } from "./store.js";
import { explorerUrl, forgetBalance, payerClient, settlementMode } from "./settlement.js";
import { spendableBalance } from "./wallet.js";
import { payToAddress } from "./keys.js";
import { callUrl } from "./listings.js";
import { endpointGet, EndpointError } from "./net.js";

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
  await loadCatalogue();
  // Demo wallets use the rule-based planner, so a demo run never spends LLM credits.
  if (demoCaller.getStore()) {
    yield* runRulesAgent(instruction, origin);
    return;
  }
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
    const found = searchApis(trimmed, 6).map((api) => toCandidate(api, api.score, false, ["Shown from search. The instruction did not match an operation this planner can fill."]));
    const result: AgentResult = {
      status: "no_match",
      instruction: trimmed,
      answer: "No operation matched that instruction. The rule-based planner only fills LYRA's own operations; listed provider APIs need the LLM planner.",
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
        b.score - a.score,
    );

  yield {
    type: "step",
    step: "evaluate",
    title: STEP_TITLES.evaluate,
    detail: { candidates, selected: winner?.slug ?? null },
  };

  if (!winner) {
    const lead = candidates[0];
    const answer = lead
      ? `No API could be called. ${lead.name}: ${lead.reasons[0]}`
      : "Nothing in the catalogue matched.";
    const result: AgentResult = {
      status: candidates.length ? "blocked" : "no_match",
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
      confirmation: paid.confirmation,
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

  if (!op) {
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
  const needsApproval = cmpAtomic(priceAtomic, policy.confirmationLineAtomic) > 0;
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
      `${api.access === "native" ? "Native x402" : api.access === "external" ? "Provider's own x402 endpoint" : "Authorized adapter"} at ${formatUsdc(priceAtomic)} USDC.`,
    );
    if (needsApproval) reasons.push(`Above the confirmation line of ${formatUsdc(policy.confirmationLineAtomic)} USDC: the agent will ask before paying.`);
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
  status: "completed" | "blocked" | "upstream_error" | "needs_confirmation";
  /** Set with needs_confirmation: what the owner is asked to approve. */
  confirmation?: Confirmation;
  message: string;
  data: Record<string, unknown> | null;
  receipt: AgentResult["receipt"];
  protocol: AgentResult["protocol"];
  paymentDetail: Record<string, unknown>;
};

type Hop = { status: number; header: (name: string) => string | null; json: unknown; text?: string };

type PaidInput = {
  origin: string;
  api: ApiRecord;
  operation: OperationId;
  params: Record<string, string>;
  /** The owner approved a price above the confirmation line. */
  confirmed?: boolean;
};

/**
 * Pay for one call. Inside a demo wallet's request, the catalogue price is first charged to
 * the wallet's daily demo allowance and given back if the payment does not complete; a demo
 * wallet can never approve a price above the confirmation line.
 */
export async function executePaid(input: PaidInput): Promise<Paid> {
  const demo = demoCaller.getStore();
  if (!demo) return executePaidOnce(input);
  const limits = demoLimits();
  const op = input.api.operations.find((item) => item.id === input.operation);
  if (!limits || !op) return refused("The demo allowance is turned off.", null, { status: "refused", reason: "demo_off" });
  const ledger = await store();
  const over = await ledger.claimDemo({ account: demo.account, amountAtomic: op.priceAtomic, ...limits });
  if (over) {
    const message =
      over === "wallet"
        ? `This call costs ${formatUsdc(op.priceAtomic)} USDC, more than is left of your ${formatUsdc(limits.walletAtomic)} USDC demo allowance today.`
        : "Today's demo allowance for all wallets is used up. Try again tomorrow (UTC).";
    return refused(message, null, { status: "refused", reason: `demo_${over}_allowance` });
  }
  let paid: Paid | null = null;
  try {
    paid = await executePaidOnce({ ...input, confirmed: false });
    return paid;
  } finally {
    if (paid?.status !== "completed") await ledger.refundDemo(demo.account, op.priceAtomic).catch((error) => console.error("Could not refund a demo charge", error));
  }
}

async function executePaidOnce(input: PaidInput): Promise<Paid> {
  const op = input.api.operations.find((item) => item.id === input.operation);
  if (!op) {
    return refused("That operation is not executable.", null, { status: "skipped" });
  }
  const endpoint = input.api.access === "external" ? input.api.endpoint : undefined;
  if (input.api.access === "external" && !endpoint) {
    return refused("This listing has no endpoint on file.", null, { status: "skipped" });
  }
  const client = payerClient();

  // LYRA's own routes are reached at its origin; a provider listing at the URL it registered,
  // through the guarded client that refuses private addresses. Neither follows redirects:
  // the payment must go to the resource itself, never to wherever a redirect points.
  let url: URL;
  if (endpoint) {
    url = callUrl(endpoint.url, endpoint.params, input.params);
  } else {
    url = resourceUrl(input.origin, op.path);
    for (const [key, value] of Object.entries(input.params)) url.searchParams.set(key, value);
  }
  const get = async (headers: Record<string, string> = {}): Promise<Hop> => {
    if (endpoint) return endpointGet(url, headers);
    const response = await fetch(url, { redirect: "manual", headers });
    return { status: response.status, header: (name) => response.headers.get(name), json: await response.json().catch(() => null) };
  };
  // The payee the agent will accept: the account verified when the provider listed the endpoint,
  // or LYRA's own payee for its own routes. Anything else is refused before signing.
  const expectedPayTo = endpoint ? endpoint.payTo : payToAddress();

  let first: Hop;
  try {
    first = await get();
  } catch (error) {
    const message = error instanceof EndpointError ? error.message : "The endpoint could not be reached.";
    return refused(`${input.api.name}: ${message}`, null, { status: "unreachable", url: url.toString() });
  }
  if (first.status !== 402) {
    const message = endpoint
      ? `${input.api.name} answered HTTP ${first.status} instead of 402 Payment Required. Nothing was paid.`
      : selfCallProblem(first.status, url);
    return refused(message, null, { status: "unexpected", http: first.status, url: url.toString() });
  }
  let paymentRequired: PaymentRequired;
  try {
    paymentRequired = client.getPaymentRequiredResponse(first.header, first.json);
  } catch {
    return refused("The 402 response did not carry valid x402 payment requirements.", null, { status: "unexpected", http: 402 });
  }
  const requirements = paymentRequired.accepts.find(
    (item) => item.network === NETWORK && item.scheme === "exact" && item.asset === USDC_CONTRACT,
  );
  if (!requirements) {
    return refused("The provider does not accept Stellar testnet USDC.", paymentRequired, { status: "unsupported" });
  }
  const summary = { amountUsdc: formatUsdc(requirements.amount), paymentRequired };

  if (requirements.payTo !== expectedPayTo) {
    const reason = endpoint
      ? `${input.api.name} asked to be paid to ${requirements.payTo}, not the account verified at listing. Nothing was signed.`
      : "The resource asked to be paid to an unknown account. Nothing was signed.";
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
    check: (state) => policyDenial(state, { amountAtomic: requirements.amount, category: input.api.category }, balance, { confirmed: input.confirmed }),
  });
  if (denial?.invalidReason === CONFIRMATION_NEEDED) {
    const confirmation: Confirmation = {
      slug: input.api.slug,
      name: input.api.name,
      operation: input.operation,
      params: input.params,
      amountUsdc: formatUsdc(requirements.amount),
    };
    return {
      ...refused(denial.invalidMessage, paymentRequired, { status: CONFIRMATION_NEEDED, http: 402, reason: denial.invalidMessage, ...summary }),
      status: "needs_confirmation",
      confirmation,
      protocol: { paymentRequired, paymentSignature: null, verify: { isValid: false, ...denial }, settle: null },
    };
  }
  if (denial) {
    return {
      ...refused(denial.invalidMessage, paymentRequired, { status: "refused", http: 402, reason: denial.invalidMessage, ...summary }),
      protocol: { paymentRequired, paymentSignature: null, verify: { isValid: false, ...denial }, settle: null },
    };
  }

  let paymentSignature: PaymentPayload | null = null;
  try {
    paymentSignature = await client.createPaymentPayload(paymentRequired);
    const second = await get(client.encodePaymentSignatureHeader(paymentSignature));
    const body = (second.json && typeof second.json === "object" ? second.json : {}) as {
      data?: Record<string, unknown>;
      settlement?: SettleResponse;
      error?: unknown;
      message?: unknown;
      verify?: { isValid: boolean; invalidReason?: string; invalidMessage?: string };
    };
    const ok = second.status >= 200 && second.status < 300;

    if (second.status === 502 || (endpoint && second.status >= 500)) {
      return {
        status: "upstream_error",
        message: endpoint
          ? `${input.api.name} failed after accepting the payment (HTTP ${second.status}). It sent no settlement proof, so no receipt was recorded.`
          : (typeof body.message === "string" ? body.message : "The upstream API failed. Nothing was settled."),
        data: null,
        receipt: null,
        protocol: { paymentRequired, paymentSignature, verify: { isValid: true }, settle: null },
        paymentDetail: { status: "verified_not_settled", http: second.status, ...summary },
      };
    }

    let settle: SettleResponse | null = null;
    try {
      settle = ok ? client.getPaymentSettleResponse(second.header) : null;
    } catch {
      settle = null;
    }
    if (!ok || !settle?.success || (settle.network && settle.network !== NETWORK)) {
      const said = (value: unknown) => (typeof value === "string" && value ? value.slice(0, 300) : undefined);
      const reason =
        (ok && !settle
          ? `${input.api.name} answered without a PAYMENT-RESPONSE settlement proof, so LYRA recorded no receipt.`
          : undefined) ??
        body.verify?.invalidMessage ??
        body.settlement?.errorMessage ??
        body.settlement?.errorReason ??
        said(body.message) ??
        said(body.error) ??
        `Payment was not accepted (HTTP ${second.status}).`;
      return {
        status: "blocked",
        message: reason,
        data: null,
        receipt: null,
        protocol: { paymentRequired, paymentSignature, verify: body.verify ?? null, settle: body.settlement ?? settle },
        paymentDetail: { status: "rejected", http: second.status, reason, paymentRequired },
      };
    }

    const data = endpoint ? externalData(input.api.name, second) : (body.data ?? null);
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
      resourceUrl: endpoint ? url.toString() : paymentRequired.resource.url,
      serviceName: input.api.name,
      apiSlug: input.api.slug,
      operation: input.operation,
      category: input.api.category,
      settlementMode: endpoint ? "testnet" : mode,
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
      data,
      receipt,
      protocol: { paymentRequired, paymentSignature, verify: { isValid: true, payer: settle.payer }, settle },
      paymentDetail: {
        status: "settled",
        challenge: 402,
        settledHttp: second.status,
        amountUsdc: receipt.amountUsdc,
        network: requirements.network,
        asset: requirements.asset,
        payTo: requirements.payTo,
        receiptId: receipt.id,
        transaction: receipt.transaction,
        explorerUrl: receipt.explorerUrl,
        settlementMode: receipt.settlementMode,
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

/**
 * A provider's response, as data. It is kept under `response` so a provider cannot set
 * LYRA's own fields (such as `source`); a short `text` is lifted out when it sends one.
 */
function externalData(name: string, response: Hop): Record<string, unknown> {
  const json = response.json;
  const data: Record<string, unknown> = { source: name, response: json ?? (response.text ?? "").slice(0, 4000) };
  if (json && typeof json === "object" && typeof (json as { text?: unknown }).text === "string") {
    data.text = (json as { text: string }).text.slice(0, 1000);
  }
  return data;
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
