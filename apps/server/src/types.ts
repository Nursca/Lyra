import type { PaymentPayload, PaymentRequired, SettleResponse } from "@x402/core/types";

export const CATEGORIES = [
  "finance",
  "weather",
  "research",
  "data",
  "maps",
  "commerce",
  "developer",
] as const;

export type Category = (typeof CATEGORIES)[number];
export type Access = "adapter" | "native" | "indexed";
export type OperationId = "spot" | "compare" | "current" | "holidays" | "fees";

export type Operation = {
  id: OperationId;
  title: string;
  priceAtomic: string;
  path: string;
};

export type ApiRecord = {
  slug: string;
  name: string;
  category: Category;
  access: Access;
  summary: string;
  description: string;
  tags: string[];
  capabilities: string[];
  providerId: string;
  latencyMs: number;
  availability: string;
  regions: string[];
  rateLimitPerMinute: number;
  /** Lowest operation price, or the listed index price. */
  priceAtomic: string;
  pricingNotes: string;
  upstreamAtomic: string;
  operations: Operation[];
  /** "any" or an explicit set. Only executable APIs are checked. */
  currencies: "any" | string[];
};

export type ProviderRecord = {
  id: string;
  name: string;
  legalName: string;
  status: "authorized" | "indexed";
  model: Access;
  credentialRef: string | null;
  credentialIsolation: string;
  resaleRights: string;
  rateLimitPerMinute: number;
  termsUrl: string | null;
  authorizedAt: string | null;
  scope: string[];
};

export type Policy = {
  dailyBudgetAtomic: string;
  maxPerRequestAtomic: string;
  confirmationLineAtomic: string;
  autonomousCategories: Category[];
  paused: boolean;
};

export type Receipt = {
  id: string;
  createdAt: string;
  network: string;
  scheme: string;
  x402Version: number;
  asset: "USDC";
  assetContract: string;
  issuer: string;
  amountAtomic: string;
  amountUsdc: string;
  payer: string;
  payTo: string;
  resourceUrl: string;
  serviceName: string;
  apiSlug: string;
  operation: OperationId;
  category: Category;
  settlementMode: "testnet" | "simulated";
  /** Stellar transaction hash. Empty only in simulated mode. */
  transaction: string;
  explorerUrl: string | null;
  description: string;
};

export type Reservation = { amountAtomic: string; expiresAt: number };

export type LedgerState = {
  balanceAtomic: string;
  spentTodayAtomic: string;
  spentDate: string;
  policy: Policy;
  nonces: string[];
  /** Payments verified and held while the upstream call runs, keyed by nonce. */
  pending: Record<string, Reservation>;
  receipts: Receipt[];
};

export type StepId =
  | "instruction"
  | "discover"
  | "evaluate"
  | "payment"
  | "execute"
  | "result";

export type CandidateView = {
  slug: string;
  name: string;
  access: Access;
  category: Category;
  priceAtomic: string;
  priceUsdc: string;
  score: number;
  latencyMs: number;
  eligible: boolean;
  selected: boolean;
  reasons: string[];
};

export type AgentEvent =
  | { type: "step"; step: StepId; title: string; detail: Record<string, unknown> }
  | { type: "done"; result: AgentResult }
  | { type: "error"; error: string };

export type AgentResult = {
  status: "completed" | "blocked" | "no_match" | "upstream_error";
  instruction: string;
  answer: string;
  selected: CandidateView | null;
  candidates: CandidateView[];
  data: Record<string, unknown> | null;
  receipt: Receipt | null;
  /** Every receipt this run settled, in order. The LLM planner can make several paid calls. */
  receipts?: Receipt[];
  /** Which planner ran, and for the LLM planner the model and token usage. */
  planner?: { kind: "rules" } | { kind: "llm"; model: string; inputTokens: number; outputTokens: number; paidCalls: number };
  protocol: {
    paymentRequired: PaymentRequired | null;
    paymentSignature: PaymentPayload | null;
    verify: { isValid: boolean; invalidReason?: string; invalidMessage?: string; payer?: string } | null;
    settle: SettleResponse | null;
  } | null;
};
