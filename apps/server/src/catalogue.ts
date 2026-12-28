import { apis as firstParty, providers as firstPartyProviders } from "./catalogue.data.js";
import type { Access, ApiRecord, Category, Listing, ProviderRecord } from "./types.js";
import { formatUsdc } from "./stellar.js";
import { listingProviders, listingToApi } from "./listings.js";
import { store } from "./store.js";

/**
 * The catalogue: LYRA's first-party routes plus every active provider listing.
 *
 * Listings live in the store. Each process keeps a snapshot for a few seconds so
 * that search stays synchronous; writes on this instance refresh it at once, and
 * other instances pick changes up within LISTING_TTL_MS.
 */
const LISTING_TTL_MS = 10_000;
let listed: ApiRecord[] = [];
let listedProviders: ProviderRecord[] = [];
let loadedAt = 0;
let loading: Promise<void> | null = null;

export async function loadCatalogue(force = false): Promise<void> {
  if (!force && Date.now() - loadedAt < LISTING_TTL_MS) return;
  // A forced refresh follows a write: a load already in flight may predate it, so wait and load again.
  if (force && loading) await loading.catch(() => undefined);
  loading ??= (async () => {
    try {
      const rows = (await (await store()).listings()).filter((item) => item.status === "active");
      setListings(rows);
    } catch (error) {
      // Keep serving the last snapshot (or first-party only) if the store is unreachable.
      console.error("Could not load provider listings", error);
    } finally {
      loading = null;
    }
  })();
  await loading;
}

/** Replace the snapshot. Tests use it directly. */
export function setListings(rows: Listing[]) {
  const active = rows.filter((item) => item.status === "active");
  listed = active.map(listingToApi);
  listedProviders = listingProviders(active);
  loadedAt = Date.now();
}

function all(): ApiRecord[] {
  return listed.length ? [...firstParty, ...listed] : firstParty;
}

const STOP = new Set([
  "the", "a", "an", "and", "or", "to", "of", "for", "with", "between",
  "from", "into", "over", "what", "whats", "what's", "find", "please",
  "me", "my", "current", "latest", "today", "yesterday", "compare",
  "compared", "comparison", "versus", "vs", "against", "than", "is",
  "are", "was", "were", "be", "in", "on", "at", "by", "it", "its",
  "this", "that", "give", "get", "show", "right", "now",
]);

export function tokenize(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !STOP.has(token));
}

export function searchApis(query: string, limit = 12): Array<ApiRecord & { score: number }> {
  const tokens = tokenize(query);
  const scored = all().map((api) => {
    if (tokens.length === 0) return { ...api, score: 1 };
    let score = 0;
    const name = api.name.toLowerCase();
    const summary = `${api.summary} ${api.description}`.toLowerCase();
    const tags = new Set(api.tags.map((tag) => tag.toLowerCase()));
    const capabilities = new Set(api.capabilities.map((item) => item.toLowerCase()));
    for (const token of tokens) {
      if (name.includes(token)) score += 8;
      if (tags.has(token) || [...tags].some((tag) => tag.includes(token))) score += 6;
      if (capabilities.has(token) || [...capabilities].some((item) => item.includes(token))) score += 5;
      if (api.category.includes(token)) score += 4;
      if (summary.includes(token)) score += 2;
    }
    if (score > 0 && api.access === "native") score += 1;
    return { ...api, score };
  });
  return scored
    .filter((api) => (tokens.length === 0 ? true : api.score > 0))
    .sort((a, b) => b.score - a.score || cmpPrice(a.priceAtomic, b.priceAtomic) || a.name.localeCompare(b.name))
    .slice(0, limit);
}

function cmpPrice(a: string, b: string): number {
  const delta = BigInt(a) - BigInt(b);
  if (delta < 0n) return -1;
  if (delta > 0n) return 1;
  return 0;
}

export function getApi(slug: string): ApiRecord | undefined {
  return all().find((api) => api.slug === slug);
}

export function getProvider(id: string): ProviderRecord | undefined {
  return listProviders().find((provider) => provider.id === id);
}

export function listProviders(): ProviderRecord[] {
  return [...firstPartyProviders, ...listedProviders];
}

export function listApis(filters: {
  q?: string;
  category?: Category | "";
  access?: Access | "";
  limit?: number;
  offset?: number;
}): { total: number; items: Array<ApiRecord & { score: number; priceUsdc: string }> } {
  const limit = Math.min(Math.max(filters.limit ?? 24, 1), 100);
  const offset = Math.max(filters.offset ?? 0, 0);
  let items = filters.q ? searchApis(filters.q, 500) : all().map((api) => ({ ...api, score: 1 }));
  if (filters.category) items = items.filter((api) => api.category === filters.category);
  if (filters.access) items = items.filter((api) => api.access === filters.access);
  const total = items.length;
  return {
    total,
    items: items.slice(offset, offset + limit).map((api) => ({ ...api, priceUsdc: formatUsdc(api.priceAtomic) })),
  };
}

export function catalogueStats() {
  const items = all();
  return {
    total: items.length,
    executable: items.length,
    adapters: items.filter((api) => api.access === "adapter").length,
    native: items.filter((api) => api.access === "native").length,
    external: items.filter((api) => api.access === "external").length,
    categories: [...new Set(items.map((api) => api.category))],
  };
}

/** First-party APIs in a category: the rule-based planner can only fill their fixed operations. */
export function executableInCategory(category: Category): ApiRecord[] {
  return firstParty.filter((api) => api.category === category && api.access !== "external");
}
