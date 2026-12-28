import type { ApiRecord, ProviderRecord } from "./types.js";

const ECB = [
  "AUD", "BGN", "BRL", "CAD", "CHF", "CNY", "CZK", "DKK", "EUR", "GBP",
  "HKD", "HUF", "IDR", "ILS", "INR", "ISK", "JPY", "KRW", "MXN", "MYR",
  "NOK", "NZD", "PHP", "PLN", "RON", "SEK", "SGD", "THB", "TRY", "USD", "ZAR",
];

export const providers: ProviderRecord[] = [
  {
    id: "currency-api",
    name: "currency-api",
    legalName: "Fawaz Ahmed, currency-api",
    status: "authorized",
    model: "adapter",
    credentialRef: null,
    credentialIsolation:
      "No secret is stored. The public dataset is fetched server-side. Upstream responses are reduced to the requested pair before they leave the adapter.",
    resaleRights:
      "Not a resale. The dataset is MIT-licensed public data. The listed price is LYRA's access fee for normalization, policy checks, and the x402 receipt.",
    rateLimitPerMinute: 30,
    termsUrl: "https://github.com/fawazahmed0/exchange-api",
    authorizedAt: "2026-03-01",
    scope: ["spot", "historical"],
  },
  {
    id: "frankfurter",
    name: "Frankfurter",
    legalName: "Frankfurter, European Central Bank reference rates",
    status: "authorized",
    model: "adapter",
    credentialRef: null,
    credentialIsolation:
      "No API key. Requests are made from the adapter and only the asked pair is returned.",
    resaleRights:
      "ECB reference rates are public. LYRA does not resell a commercial feed. The price is the access fee for the adapter and settlement.",
    rateLimitPerMinute: 30,
    termsUrl: "https://www.frankfurter.app/docs/",
    authorizedAt: "2026-03-01",
    scope: ["spot", "historical", "ecb-currencies"],
  },
  {
    id: "open-meteo",
    name: "Open-Meteo",
    legalName: "Open-Meteo",
    status: "authorized",
    model: "adapter",
    credentialRef: null,
    credentialIsolation: "No API key. Coordinates are resolved through Open-Meteo's geocoder and are not logged with the receipt.",
    resaleRights:
      "Open-Meteo offers free non-commercial access. This deployment is a demonstration adapter, priced as an access fee, and is not a commercial resale.",
    rateLimitPerMinute: 40,
    termsUrl: "https://open-meteo.com/en/terms",
    authorizedAt: "2026-03-04",
    scope: ["current-weather"],
  },
  {
    id: "nager",
    name: "Nager.Date",
    legalName: "Nager.Date public holiday API",
    status: "authorized",
    model: "adapter",
    credentialRef: null,
    credentialIsolation: "No API key. The adapter requests one country code and returns the next holidays only.",
    resaleRights: "Public holiday data. The price is LYRA's access fee, not a claim of exclusive rights over the calendar.",
    rateLimitPerMinute: 20,
    termsUrl: "https://date.nager.at",
    authorizedAt: "2026-04-12",
    scope: ["public-holidays"],
  },
  {
    id: "lyra-horizon",
    name: "LYRA fee oracle",
    legalName: "LYRA, reading Stellar Horizon testnet",
    status: "authorized",
    model: "native",
    credentialRef: null,
    credentialIsolation: "No credential. Horizon is a public Stellar endpoint. The oracle returns a reduced fee snapshot.",
    resaleRights:
      "This resource is LYRA's own x402 endpoint. It normalizes a public Horizon fee snapshot. It is not a third-party resale.",
    rateLimitPerMinute: 60,
    termsUrl: "https://developers.stellar.org/docs/data/horizon",
    authorizedAt: "2026-02-01",
    scope: ["fee-stats"],
  },
  {
    id: "paid-price-api",
    name: "Paid XLM Price API",
    legalName: "Paid XLM Price API (community demo, github.com/Bran18/paid-price-api)",
    status: "curated",
    model: "external",
    credentialRef: null,
    credentialIsolation: "LYRA holds no credential. The third party runs its own x402 endpoint and settles through OpenZeppelin's facilitator.",
    resaleRights:
      "Sold by the third party, paid straight to its Stellar account. LYRA listed it after checking its live 402 terms; it is not LYRA's service and LYRA takes no cut.",
    rateLimitPerMinute: 20,
    termsUrl: "https://github.com/Bran18/paid-price-api",
    authorizedAt: "2026-12-28",
    scope: ["xlm-price-reflector"],
  },
];

/** LYRA's first-party listings. Providers add their own x402 endpoints through onboarding (see listings.ts). */
const live: ApiRecord[] = [
  {
    slug: "meridian-fx",
    name: "Meridian FX",
    category: "finance",
    access: "adapter",
    summary: "Spot and historical exchange rates, including USD to NGN, from a public currency dataset.",
    description:
      "A payment-enabled adapter over the MIT-licensed currency-api dataset. One settled request can return the latest rate and the previous dataset date, so an agent can compare today with yesterday without a second charge. Nigerian naira is covered. Commercial FX vendors in the index are not called.",
    tags: ["fx", "exchange-rate", "usd", "ngn", "naira", "dollar", "historical", "spot", "currency", "eur", "gbp"],
    capabilities: ["spot", "historical", "cross-rate", "usd-ngn"],
    providerId: "currency-api",
    latencyMs: 280,
    availability: "public dataset",
    regions: ["global"],
    rateLimitPerMinute: 30,
    priceAtomic: "20000",
    upstreamAtomic: "0",
    pricingNotes: "Upstream cost is zero. 0.002 USDC spot, 0.003 USDC when the previous date is included.",
    currencies: "any",
    operations: [
      { id: "spot", title: "Spot rate", priceAtomic: "20000", path: "/v1/resources/fx/spot" },
      { id: "compare", title: "Today and previous date", priceAtomic: "30000", path: "/v1/resources/fx/compare" },
    ],
  },
  {
    slug: "frankfurter-ecb",
    name: "Frankfurter ECB",
    category: "finance",
    access: "adapter",
    summary: "European Central Bank reference rates for major currencies. NGN is not in the set.",
    description:
      "Adapter over Frankfurter's public ECB reference rates. Useful for euro, dollar, pound, and the rest of the ECB set, including a previous business date. It will not be selected for the naira.",
    tags: ["fx", "exchange-rate", "ecb", "eur", "usd", "gbp", "historical", "currency", "euro"],
    capabilities: ["spot", "historical", "ecb"],
    providerId: "frankfurter",
    latencyMs: 220,
    availability: "public",
    regions: ["ECB set"],
    rateLimitPerMinute: 30,
    priceAtomic: "10000",
    upstreamAtomic: "0",
    pricingNotes: "0.001 USDC spot, 0.0015 USDC with the previous date. Cheaper than Meridian FX when the pair is in the ECB set.",
    currencies: ECB,
    operations: [
      { id: "spot", title: "ECB spot", priceAtomic: "10000", path: "/v1/resources/ecb/spot" },
      { id: "compare", title: "ECB today and previous date", priceAtomic: "15000", path: "/v1/resources/ecb/compare" },
    ],
  },
  {
    slug: "open-meteo",
    name: "Open-Meteo",
    category: "weather",
    access: "adapter",
    summary: "Current conditions for a named city, via the Open-Meteo forecast and geocoding APIs.",
    description:
      "The adapter geocodes a city and returns the current temperature and a plain-language conditions label. No weather key is stored.",
    tags: ["weather", "forecast", "temperature", "current", "city", "climate"],
    capabilities: ["current-weather", "geocoding"],
    providerId: "open-meteo",
    latencyMs: 340,
    availability: "public",
    regions: ["global"],
    rateLimitPerMinute: 40,
    priceAtomic: "10000",
    upstreamAtomic: "0",
    pricingNotes: "0.001 USDC per current-conditions request.",
    currencies: [],
    operations: [
      { id: "current", title: "Current conditions", priceAtomic: "10000", path: "/v1/resources/weather/current" },
    ],
  },
  {
    slug: "nager-holidays",
    name: "Nager Holidays",
    category: "data",
    access: "adapter",
    summary: "Upcoming public holidays for a country, from the Nager.Date calendar.",
    description:
      "Returns the next public holidays for a country code. The adapter is authorized for this public calendar only.",
    tags: ["holidays", "calendar", "public-holidays", "country", "nigeria"],
    capabilities: ["public-holidays"],
    providerId: "nager",
    latencyMs: 260,
    availability: "public",
    regions: ["global"],
    rateLimitPerMinute: 20,
    priceAtomic: "8000",
    upstreamAtomic: "0",
    pricingNotes: "0.0008 USDC per country lookup.",
    currencies: [],
    operations: [
      { id: "holidays", title: "Next public holidays", priceAtomic: "8000", path: "/v1/resources/holidays" },
    ],
  },
  {
    slug: "lyra-fee-oracle",
    name: "LYRA Fee Oracle",
    category: "developer",
    access: "native",
    summary: "A native x402 resource that returns the current Stellar testnet fee snapshot from Horizon.",
    description:
      "Built as an x402 resource from the start, not wrapped around a legacy commercial API. It reads Horizon's public fee stats and returns the base fee and a short capacity note.",
    tags: ["stellar", "fees", "horizon", "testnet", "network", "x402"],
    capabilities: ["fee-stats"],
    providerId: "lyra-horizon",
    latencyMs: 180,
    availability: "public horizon",
    regions: ["stellar:testnet"],
    rateLimitPerMinute: 60,
    priceAtomic: "5000",
    upstreamAtomic: "0",
    pricingNotes: "0.0005 USDC. Native x402, settled to the LYRA merchant account.",
    currencies: [],
    operations: [
      { id: "fees", title: "Testnet fee snapshot", priceAtomic: "5000", path: "/v1/resources/fees" },
    ],
  },
];

/**
 * Third-party x402 endpoints LYRA lists itself. Their payee is the third party, so they
 * cannot come through self-service onboarding (which requires the lister to be the payee).
 * The price and payee below were read from each endpoint's live 402 and are pinned: the
 * agent refuses to pay if the endpoint later asks for more or names another account.
 * Re-check with `npm run curated:check -w @lyra/server` before changing them.
 */
export const curated: ApiRecord[] = [
  {
    slug: "xlm-price-reflector",
    name: "XLM Price (Reflector)",
    category: "finance",
    access: "external",
    summary: "The current XLM price in USD from the Reflector oracle on Soroban testnet, sold over x402.",
    description:
      "A third-party x402 endpoint (Paid XLM Price API, an open-source community demo). After the USDC payment settles through OpenZeppelin's facilitator, it reads Reflector Pulse and returns the latest XLM quote. LYRA does not run or control it.",
    tags: ["xlm", "stellar", "lumens", "price", "crypto", "oracle", "reflector", "usd", "quote"],
    capabilities: ["spot", "crypto-price"],
    providerId: "paid-price-api",
    latencyMs: 900,
    availability: "third-party, testnet",
    regions: ["stellar:testnet"],
    rateLimitPerMinute: 20,
    priceAtomic: "10000",
    upstreamAtomic: "0",
    pricingNotes: "0.001 USDC, set by the third party and paid straight to it. Terms checked 2026-12-28.",
    currencies: ["XLM", "USD"],
    operations: [{ id: "call", title: "Current XLM price", priceAtomic: "10000", path: "https://paid-price-api.vercel.app/price/xlm" }],
    endpoint: {
      url: "https://paid-price-api.vercel.app/price/xlm",
      payTo: "GBGDV5QFZFZV5N32S4QWWYFBQFYZXEW2ZOTFXD77EHJULVIK24D5YSDA",
      params: [],
    },
  },
];

export const apis: ApiRecord[] = [...live, ...curated];
