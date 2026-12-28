import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { CATEGORIES, type ApiRecord, type Category, type Listing, type ParamSpec, type ProviderRecord } from "./types.js";
import { checkEndpointUrl, endpointGet, EndpointError } from "./net.js";
import { NETWORK, USDC_CONTRACT } from "./settlement.js";
import { formatUsdc } from "./stellar.js";

/**
 * Provider onboarding.
 *
 * A provider signs in with a Stellar wallet and lists an x402 endpoint it runs
 * itself. Before anything is listed LYRA calls the endpoint without paying and
 * expects a real x402 v2 "402 Payment Required" asking for testnet USDC on
 * Stellar, paid to the provider's own signed-in account. Those terms are stored;
 * the agent later refuses to pay anything else.
 */

/** The most a listing may charge per call: 1 USDC, the payer's own per-payment ceiling. */
export const MAX_LISTING_ATOMIC = 10_000_000n;
export const MAX_LISTINGS_PER_ACCOUNT = 20;
const MAX_PARAMS = 6;

export class ListingError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type ListingInput = {
  name: string;
  summary: string;
  description: string;
  category: Category;
  tags: string[];
  url: string;
  params: ParamSpec[];
};

function text(value: unknown, field: string, min: number, max: number): string {
  const result = String(value ?? "").replace(/\s+/g, " ").trim();
  if (result.length < min) throw new ListingError(400, min === 1 ? `${field} is required.` : `${field} needs at least ${min} characters.`);
  if (result.length > max) throw new ListingError(400, `${field} can be at most ${max} characters.`);
  return result;
}

/** Validate what a provider submits. Throws ListingError with a message to show them. */
export function readListingInput(body: unknown): ListingInput {
  const input = (body ?? {}) as Record<string, unknown>;
  const category = String(input.category ?? "");
  if (!(CATEGORIES as readonly string[]).includes(category)) {
    throw new ListingError(400, `category must be one of: ${CATEGORIES.join(", ")}.`);
  }
  const tagSource = Array.isArray(input.tags) ? input.tags : String(input.tags ?? "").split(",");
  const tags = [...new Set(tagSource.map((tag) => String(tag).toLowerCase().trim().replace(/[^a-z0-9-]/g, "")).filter(Boolean))].slice(0, 8);
  const rawParams = Array.isArray(input.params) ? input.params : [];
  if (rawParams.length > MAX_PARAMS) throw new ListingError(400, `At most ${MAX_PARAMS} parameters.`);
  const params: ParamSpec[] = rawParams.map((raw, index) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const name = String(item.name ?? "").trim();
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(name)) throw new ListingError(400, `Parameter ${index + 1} needs a name of letters, digits and _ (up to 32).`);
    return {
      name,
      description: text(item.description, `Parameter ${name} description`, 1, 160),
      required: Boolean(item.required),
      example: String(item.example ?? "").trim().slice(0, 80),
    };
  });
  if (new Set(params.map((param) => param.name)).size !== params.length) throw new ListingError(400, "Parameter names must be unique.");
  for (const param of params) {
    if (param.required && !param.example) throw new ListingError(400, `Required parameter ${param.name} needs an example, used to check the endpoint.`);
  }

  const urlText = String(input.url ?? "").trim();
  let url: URL;
  try {
    url = checkEndpointUrl(urlText);
  } catch (error) {
    throw new ListingError(400, error instanceof Error ? error.message : "Invalid endpoint URL.");
  }
  for (const param of params) {
    if (url.searchParams.has(param.name)) throw new ListingError(400, `The URL already sets ${param.name}; list it as a parameter or remove it from the URL.`);
  }

  return {
    name: text(input.name, "name", 3, 60),
    summary: text(input.summary, "summary", 10, 160),
    description: text(input.description ?? input.summary, "description", 10, 1000),
    category: category as Category,
    tags,
    url: url.toString(),
    params,
  };
}

/** Build a call URL: the listed URL plus parameters, ignoring any name the listing does not declare. */
export function callUrl(listingUrl: string, params: ParamSpec[], values: Record<string, string>): URL {
  const url = new URL(listingUrl);
  for (const param of params) {
    const value = values[param.name]?.trim();
    if (value) url.searchParams.set(param.name, value.slice(0, 200));
  }
  return url;
}

export type ProbeResult = {
  priceAtomic: string;
  priceUsdc: string;
  payTo: string;
  network: string;
  asset: string;
  scheme: string;
  latencyMs: number;
  resourceDescription: string;
};

/** Read x402 v2 payment requirements from a 402, from the header or, failing that, the body. */
export function readPaymentRequired(header: string | null, body: unknown): PaymentRequired | null {
  if (header) {
    try {
      return decodePaymentRequiredHeader(header);
    } catch {
      return null;
    }
  }
  const candidate = body as Partial<PaymentRequired> | null;
  if (candidate && candidate.x402Version === 2 && Array.isArray(candidate.accepts)) return candidate as PaymentRequired;
  return null;
}

/** The accepted option LYRA pays with: exact scheme, Stellar testnet, testnet USDC. */
export function stellarUsdcOption(required: PaymentRequired): PaymentRequirements | null {
  return required.accepts.find((item) => item.scheme === "exact" && item.network === NETWORK && item.asset === USDC_CONTRACT) ?? null;
}

/**
 * Call the endpoint without paying, with each parameter's example, and check the 402.
 * Throws ListingError explaining exactly what to fix.
 */
export async function probeEndpoint(input: Pick<ListingInput, "url" | "params">, ownerAccount: string | null): Promise<ProbeResult> {
  const examples = Object.fromEntries(input.params.map((param) => [param.name, param.example]));
  const url = callUrl(input.url, input.params, examples);
  let response;
  try {
    response = await endpointGet(url);
  } catch (error) {
    throw new ListingError(422, error instanceof EndpointError ? error.message : "Could not reach the endpoint.");
  }
  if (response.status >= 300 && response.status < 400) {
    throw new ListingError(422, `The endpoint redirected (HTTP ${response.status}). List the final URL; LYRA does not follow redirects.`);
  }
  if (response.status !== 402) {
    throw new ListingError(422, `The endpoint answered HTTP ${response.status} without payment. An x402 endpoint must answer 402 Payment Required.`, {
      http: response.status,
    });
  }
  const required = readPaymentRequired(response.header("payment-required"), response.json);
  if (!required) {
    throw new ListingError(422, "The 402 did not carry x402 v2 payment requirements (a PAYMENT-REQUIRED header or an x402Version 2 body).");
  }
  if (required.x402Version !== 2) throw new ListingError(422, `LYRA pays x402 version 2; the endpoint uses version ${required.x402Version}.`);
  const option = stellarUsdcOption(required);
  if (!option) {
    const offered = required.accepts.map((item) => `${item.scheme} on ${item.network}`).join(", ") || "nothing";
    throw new ListingError(422, `The endpoint must accept the exact scheme on ${NETWORK} in testnet USDC (${USDC_CONTRACT}). It offers: ${offered}.`);
  }
  let amount: bigint;
  try {
    amount = BigInt(option.amount);
  } catch {
    throw new ListingError(422, "The price is not a whole number of USDC base units.");
  }
  if (amount <= 0n) throw new ListingError(422, "The price must be more than zero.");
  if (amount > MAX_LISTING_ATOMIC) throw new ListingError(422, `The price is ${formatUsdc(option.amount)} USDC; listings can charge at most ${formatUsdc(MAX_LISTING_ATOMIC.toString())} USDC per call.`);
  // Self-service listings must pay the signed-in wallet. Curated listings (null) are checked against their pinned payee by the caller.
  if (ownerAccount !== null && option.payTo !== ownerAccount) {
    throw new ListingError(422, `The endpoint asks to be paid to ${option.payTo}, but you are signed in as ${ownerAccount}. Sign in with the wallet that receives the payments.`, {
      payTo: option.payTo,
    });
  }
  return {
    priceAtomic: amount.toString(),
    priceUsdc: formatUsdc(amount.toString()),
    payTo: option.payTo,
    network: option.network,
    asset: option.asset,
    scheme: option.scheme,
    latencyMs: response.latencyMs,
    resourceDescription: String(required.resource?.description ?? "").slice(0, 200),
  };
}

export function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return base.length >= 3 ? base : `api-${base}`.replace(/-+$/, "");
}

export function providerId(account: string): string {
  return `wallet-${account.toLowerCase()}`;
}

export function listingToApi(listing: Listing): ApiRecord {
  return {
    slug: listing.slug,
    name: listing.name,
    category: listing.category,
    access: "external",
    summary: listing.summary,
    description: listing.description,
    tags: listing.tags,
    capabilities: listing.tags,
    providerId: providerId(listing.ownerAccount),
    latencyMs: listing.latencyMs,
    availability: "provider-hosted",
    regions: [],
    rateLimitPerMinute: 30,
    priceAtomic: listing.priceAtomic,
    pricingNotes: `Set by the provider and paid to its own account. Verified ${listing.verifiedAt.slice(0, 10)}.`,
    upstreamAtomic: "0",
    currencies: [],
    operations: [{ id: "call", title: listing.name, priceAtomic: listing.priceAtomic, path: listing.url }],
    endpoint: { url: listing.url, payTo: listing.payTo, params: listing.params },
    ownerAccount: listing.ownerAccount,
  };
}

export function listingProviders(listings: Listing[]): ProviderRecord[] {
  const byOwner = new Map<string, Listing[]>();
  for (const listing of listings) byOwner.set(listing.ownerAccount, [...(byOwner.get(listing.ownerAccount) ?? []), listing]);
  return [...byOwner.entries()].map(([account, owned]) => ({
    id: providerId(account),
    name: `${account.slice(0, 4)}…${account.slice(-4)}`,
    legalName: `Independent provider ${account.slice(0, 4)}…${account.slice(-4)}`,
    status: "self_listed",
    model: "external",
    credentialRef: null,
    credentialIsolation: "LYRA holds no credential. The provider runs its own x402 endpoint and settles through its own facilitator.",
    resaleRights: "Sold directly by the provider. Payments go straight to the provider's Stellar account; LYRA takes no cut.",
    rateLimitPerMinute: 30,
    termsUrl: null,
    authorizedAt: owned.map((item) => item.createdAt).sort()[0]?.slice(0, 10) ?? null,
    scope: owned.map((item) => item.slug),
  }));
}

/** What a provider sees about its own listing. */
export function listingView(listing: Listing) {
  return { ...listing, priceUsdc: formatUsdc(listing.priceAtomic) };
}
