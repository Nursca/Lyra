export type Access = "adapter" | "native" | "external";

export type ParamSpec = { name: string; description: string; required: boolean; example: string };

export type ApiSummary = {
  slug: string;
  name: string;
  category: string;
  access: Access;
  summary: string;
  priceUsdc: string;
  priceAtomic: string;
  latencyMs: number;
  availability: string;
  tags: string[];
};

export type Operation = {
  id: string;
  title: string;
  priceAtomic: string;
  priceUsdc: string;
  path: string;
};

export type Provider = {
  id: string;
  name: string;
  legalName: string;
  status: string;
  model: string;
  credentialRef: string | null;
  credentialIsolation: string;
  resaleRights: string;
  rateLimitPerMinute: number;
  termsUrl: string | null;
  authorizedAt: string | null;
  scope: string[];
};

export type ApiDetail = ApiSummary & {
  description: string;
  capabilities: string[];
  pricingNotes: string;
  upstreamAtomic: string;
  rateLimitPerMinute: number;
  regions: string[];
  operations: Operation[];
  provider: Provider | null;
  endpoint?: { url: string; payTo: string; params: ParamSpec[] };
  ownerAccount?: string;
};

export type Listing = {
  slug: string;
  ownerAccount: string;
  name: string;
  summary: string;
  description: string;
  category: string;
  tags: string[];
  url: string;
  params: ParamSpec[];
  priceAtomic: string;
  priceUsdc: string;
  payTo: string;
  latencyMs: number;
  status: "active" | "paused";
  createdAt: string;
  updatedAt: string;
  verifiedAt: string;
};

export type Wallet = {
  accountId: string;
  merchantId: string;
  network: string;
  asset: string;
  assetContract: string;
  issuer: string;
  settlementMode: "testnet" | "simulated";
  hasUsdc: boolean;
  balanceKnown: boolean;
  balanceUsdc: string;
  spentTodayUsdc: string;
  remainingBudgetUsdc: string;
  policy: {
    dailyBudgetUsdc: string;
    maxPerRequestUsdc: string;
    confirmationLineUsdc: string;
    autonomousCategories: string[];
    paused: boolean;
  };
};

export type Receipt = {
  id: string;
  createdAt: string;
  network: string;
  scheme: string;
  x402Version: number;
  asset: string;
  assetContract: string;
  issuer: string;
  amountAtomic: string;
  amountUsdc: string;
  payer: string;
  payTo: string;
  resourceUrl: string;
  serviceName: string;
  apiSlug: string;
  operation: string;
  category: string;
  settlementMode: "testnet" | "simulated";
  transaction: string;
  explorerUrl: string | null;
  description: string;
};

export type Candidate = {
  slug: string;
  name: string;
  access: Access;
  category: string;
  priceUsdc: string;
  latencyMs: number;
  eligible: boolean;
  selected: boolean;
  reasons: string[];
};

export type Confirmation = { slug: string; name: string; operation: string; params: Record<string, string>; amountUsdc: string };

export type AgentResult = {
  status: "completed" | "blocked" | "no_match" | "upstream_error" | "needs_confirmation";
  confirmation?: Confirmation;
  instruction: string;
  answer: string;
  selected: Candidate | null;
  candidates: Candidate[];
  data: Record<string, unknown> | null;
  receipt: Receipt | null;
  receipts?: Receipt[];
  planner?: { kind: "rules" } | { kind: "llm"; model: string; inputTokens: number; outputTokens: number; paidCalls: number };
  protocol: Record<string, unknown> | null;
};
