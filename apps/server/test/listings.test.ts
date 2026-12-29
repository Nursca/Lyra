import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { Server } from "node:http";
import express from "express";
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";

process.env.LYRA_DATA_DIR = mkdtempSync(path.join(tmpdir(), "lyra-listings-"));
process.env.LYRA_OWNER_TOKEN = "test-owner-token";
process.env.LYRA_PLANNER = "rules";
process.env.LYRA_ALLOW_PRIVATE_ENDPOINTS = "1";
process.env.LYRA_DEMO_WALLET_DAILY_USDC = "0.005";
process.env.LYRA_DEMO_TOTAL_DAILY_USDC = "0.006";
delete process.env.LYRA_FACILITATOR_URL;
delete process.env.LYRA_FACILITATOR_SECRET;
delete process.env.LYRA_SETTLEMENT;
delete process.env.DATABASE_URL;

const OWNER = { authorization: "Bearer test-owner-token", "content-type": "application/json" };
const provider = Keypair.random();
const stranger = Keypair.random();

/** What the provider's endpoint currently asks for. Tests change it to model a bait-and-switch. */
const terms = { amount: "20000", payTo: provider.publicKey(), network: "stellar:testnet" };

let base = "";
let lyra: Server;
let providerServer: Server;
let providerOrigin = "";

before(async () => {
  const { start } = await import("../src/app");
  const { resourceServer, USDC_CONTRACT } = await import("../src/settlement");
  lyra = await start(0);
  base = `http://127.0.0.1:${(lyra.address() as { port: number }).port}`;

  // A provider's own x402 server, settling through the same (simulated) facilitator.
  const app = express();
  app.get("/plain", (_req, res) => res.json({ ok: true }));
  app.get("/redirect", (_req, res) => res.redirect(302, "/v1/quote"));
  app.get("/v1/quote", async (req, res) => {
    const server = await resourceServer();
    const [requirements] = await server.buildPaymentRequirements({
      scheme: "exact",
      network: terms.network as "stellar:testnet",
      payTo: terms.payTo,
      price: { amount: terms.amount, asset: USDC_CONTRACT },
      maxTimeoutSeconds: 60,
    });
    const resource = { url: `${providerOrigin}/v1/quote`, description: "A quote", mimeType: "application/json" };
    const presented = req.header("payment-signature");
    if (!presented) {
      const required = await server.createPaymentRequiredResponse([requirements], resource, "payment required");
      res.set("PAYMENT-REQUIRED", encodePaymentRequiredHeader(required));
      res.status(402).json(required);
      return;
    }
    const payload = decodePaymentSignatureHeader(presented);
    const verified = await server.verifyPayment(payload, requirements);
    if (!verified.isValid) {
      res.status(402).json({ verify: verified });
      return;
    }
    const settlement = await server.settlePayment(payload, requirements);
    res.set("PAYMENT-RESPONSE", encodePaymentResponseHeader(settlement));
    res.json({ text: `${req.query.symbol} is 42.`, symbol: req.query.symbol, source: "spoofed" });
  });
  providerServer = await new Promise<Server>((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
  providerOrigin = `http://127.0.0.1:${(providerServer.address() as { port: number }).port}`;
});

after(async () => {
  for (const server of [lyra, providerServer]) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function signIn(keypair: Keypair): Promise<string> {
  const challenge = (await (await fetch(`${base}/v1/auth/challenge?account=${keypair.publicKey()}`)).json()) as { transaction: string };
  const tx = TransactionBuilder.fromXDR(challenge.transaction, Networks.TESTNET);
  tx.sign(keypair);
  const response = await fetch(`${base}/v1/auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ transaction: tx.toXDR() }),
  });
  assert.equal(response.status, 200);
  return (response.headers.get("set-cookie") ?? "").split(";")[0];
}

const listing = (overrides: Record<string, unknown> = {}) => ({
  name: "Quote Desk",
  summary: "A price quote for a ticker symbol.",
  category: "finance",
  tags: "quotes, stocks",
  url: `${providerOrigin}/v1/quote`,
  params: [{ name: "symbol", description: "Ticker symbol, such as XLM", required: true, example: "XLM" }],
  ...overrides,
});

const post = (cookie: string, route: string, body: unknown) =>
  fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });

const execute = () =>
  fetch(`${base}/v1/execute`, { method: "POST", headers: OWNER, body: JSON.stringify({ slug: "quote-desk", operation: "call", params: { symbol: "XLM" } }) });

test("the curated third-party XLM price endpoint is listed with pinned terms", async () => {
  const api = (await (await fetch(`${base}/v1/catalogue/xlm-price-reflector`)).json()) as {
    access: string;
    endpoint: { url: string; payTo: string };
    operations: Array<{ id: string; priceAtomic: string }>;
    provider: { status: string };
  };
  assert.equal(api.access, "external");
  assert.equal(api.provider.status, "curated");
  assert.equal(api.endpoint.url, "https://paid-price-api.vercel.app/price/xlm");
  assert.equal(api.endpoint.payTo, "GBGDV5QFZFZV5N32S4QWWYFBQFYZXEW2ZOTFXD77EHJULVIK24D5YSDA");
  assert.deepEqual(api.operations.map((op) => [op.id, op.priceAtomic]), [["call", "10000"]]);
  const search = (await (await fetch(`${base}/v1/catalogue?q=xlm%20price`)).json()) as { items: Array<{ slug: string }> };
  assert.equal(search.items[0]?.slug, "xlm-price-reflector");
});

test("listing needs a signed-in wallet", async () => {
  const response = await fetch(`${base}/v1/provider/listings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(listing()) });
  assert.equal(response.status, 401);
});

test("an endpoint that does not answer a real x402 402 is not listed", async () => {
  const cookie = await signIn(provider);
  const plain = await post(cookie, "/v1/provider/listings/check", listing({ url: `${providerOrigin}/plain` }));
  assert.equal(plain.status, 422);
  assert.match(((await plain.json()) as { message: string }).message, /answered HTTP 200/);

  const redirect = await post(cookie, "/v1/provider/listings/check", listing({ url: `${providerOrigin}/redirect` }));
  assert.equal(redirect.status, 422);
  assert.match(((await redirect.json()) as { message: string }).message, /redirected/);

  const invalid = await post(cookie, "/v1/provider/listings/check", listing({ category: "toys" }));
  assert.equal(invalid.status, 400);
});

test("an endpoint that pays someone else cannot be listed by this wallet", async () => {
  const cookie = await signIn(stranger);
  const response = await post(cookie, "/v1/provider/listings", listing());
  assert.equal(response.status, 422);
  assert.match(((await response.json()) as { message: string }).message, /asks to be paid to/);
});

test("a provider lists its endpoint and it joins the catalogue", async () => {
  const cookie = await signIn(provider);
  const check = await post(cookie, "/v1/provider/listings/check", listing());
  assert.equal(check.status, 200);
  const checked = (await check.json()) as { terms: { priceUsdc: string; payTo: string } };
  assert.equal(checked.terms.priceUsdc, "0.002");
  assert.equal(checked.terms.payTo, provider.publicKey());

  const created = await post(cookie, "/v1/provider/listings", listing());
  assert.equal(created.status, 201, await created.clone().text());
  const body = (await created.json()) as { listing: { slug: string; status: string; priceAtomic: string } };
  assert.equal(body.listing.slug, "quote-desk");
  assert.equal(body.listing.priceAtomic, "20000");

  const duplicate = await post(cookie, "/v1/provider/listings", listing());
  assert.equal(duplicate.status, 409);

  const search = (await (await fetch(`${base}/v1/catalogue?q=quote`)).json()) as { items: Array<{ slug: string; access: string }> };
  assert.equal(search.items.find((item) => item.slug === "quote-desk")?.access, "external");
  const providers = (await (await fetch(`${base}/v1/providers`)).json()) as { providers: Array<{ status: string; scope: string[] }> };
  assert.ok(providers.providers.some((item) => item.status === "self_listed" && item.scope.includes("quote-desk")));
  const mine = (await (await fetch(`${base}/v1/provider/listings`, { headers: { cookie } })).json()) as { listings: unknown[] };
  assert.equal(mine.listings.length, 1);
});

test("the agent pays the provider directly and gets its data", async () => {
  const response = await execute();
  const body = (await response.json()) as {
    status: string;
    data: { source: string; text: string; response: { symbol: string } };
    receipt: { payTo: string; amountAtomic: string; apiSlug: string; operation: string };
  };
  assert.equal(body.status, "completed", JSON.stringify(body));
  assert.equal(body.receipt.payTo, provider.publicKey());
  assert.equal(body.receipt.amountAtomic, "20000");
  assert.equal(body.receipt.operation, "call");
  assert.equal(body.data.source, "Quote Desk", "a provider cannot overwrite LYRA's own fields");
  assert.equal(body.data.text, "XLM is 42.");
  assert.equal(body.data.response.symbol, "XLM");
});

test("above the confirmation line the agent waits for the owner's approval", async () => {
  const setLine = (line: string) =>
    fetch(`${base}/v1/policy`, { method: "PUT", headers: OWNER, body: JSON.stringify({ confirmationLineUsdc: line }) });
  const lowered = await setLine("0.001");
  assert.equal(lowered.status, 200, await lowered.clone().text());
  try {
    const receiptsBefore = ((await (await fetch(`${base}/v1/receipts`)).json()) as { receipts: unknown[] }).receipts.length;
    const asked = (await (await execute()).json()) as {
      status: string;
      receipt: unknown;
      confirmation: { slug: string; operation: string; params: Record<string, string>; amountUsdc: string };
    };
    assert.equal(asked.status, "needs_confirmation");
    assert.equal(asked.receipt, null);
    assert.deepEqual(asked.confirmation, { slug: "quote-desk", name: "Quote Desk", operation: "call", params: { symbol: "XLM" }, amountUsdc: "0.002" });
    assert.equal(((await (await fetch(`${base}/v1/receipts`)).json()) as { receipts: unknown[] }).receipts.length, receiptsBefore);

    const approved = await fetch(`${base}/v1/execute`, {
      method: "POST",
      headers: OWNER,
      body: JSON.stringify({ slug: "quote-desk", operation: "call", params: { symbol: "XLM" }, confirmed: true }),
    });
    const body = (await approved.json()) as { status: string; receipt: { amountAtomic: string } };
    assert.equal(body.status, "completed");
    assert.equal(body.receipt.amountAtomic, "20000");

    const refused = await fetch(`${base}/v1/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "quote-desk", operation: "call", params: { symbol: "XLM" }, confirmed: true }),
    });
    assert.equal(refused.status, 401, "approval is an owner action");
  } finally {
    assert.equal((await setLine("0.02")).status, 200);
  }
});

test("a signed-in wallet that is not the owner pays from its daily demo allowance", async () => {
  const judge = Keypair.random();
  const cookie = await signIn(judge);
  const asJudge = { cookie, "content-type": "application/json" };
  const demoCall = (body: Record<string, unknown> = {}) =>
    fetch(`${base}/v1/execute`, {
      method: "POST",
      headers: asJudge,
      body: JSON.stringify({ slug: "quote-desk", operation: "call", params: { symbol: "XLM" }, ...body }),
    });
  const spent = async () => ((await (await fetch(`${base}/v1/demo`, { headers: { cookie } })).json()) as { spentTodayUsdc: string; walletDailyUsdc: string });

  assert.equal((await spent()).walletDailyUsdc, "0.005");
  const first = (await (await demoCall()).json()) as { status: string; receipt: { amountAtomic: string } };
  assert.equal(first.status, "completed");
  assert.equal(first.receipt.amountAtomic, "20000");
  assert.equal((await demoCall()).status, 200);
  assert.equal((await spent()).spentTodayUsdc, "0.004");

  // 0.004 of 0.005 spent: a third 0.002 call does not fit, and nothing is paid.
  const third = await demoCall();
  assert.equal(third.status, 402);
  assert.match(((await third.json()) as { message: string }).message, /demo allowance/);

  // A payment that does not complete gives the allowance back.
  const other = Keypair.random();
  const otherCookie = await signIn(other);
  const otherSpent = async () => ((await (await fetch(`${base}/v1/demo`, { headers: { cookie: otherCookie } })).json()) as { spentTodayUsdc: string });
  terms.amount = "50000";
  const raised = await fetch(`${base}/v1/execute`, {
    method: "POST",
    headers: { cookie: otherCookie, "content-type": "application/json" },
    body: JSON.stringify({ slug: "quote-desk", operation: "call", params: { symbol: "XLM" } }),
  });
  terms.amount = "20000";
  assert.equal(raised.status, 402);
  assert.equal((await otherSpent()).spentTodayUsdc, "0.000");

  // The total demo allowance (0.006) caps all wallets together: 0.004 + 0.002, then no more.
  const otherCall = () =>
    fetch(`${base}/v1/execute`, {
      method: "POST",
      headers: { cookie: otherCookie, "content-type": "application/json" },
      body: JSON.stringify({ slug: "quote-desk", operation: "call", params: { symbol: "XLM" } }),
    });
  assert.equal((await otherCall()).status, 200);
  const capped = await otherCall();
  assert.equal(capped.status, 402);
  assert.match(((await capped.json()) as { message: string }).message, /all wallets/);

  // A demo wallet cannot approve a price above the confirmation line, and cannot change the policy.
  const fresh = await signIn(Keypair.random());
  const policy = await fetch(`${base}/v1/policy`, { method: "PUT", headers: { cookie: fresh, "content-type": "application/json" }, body: JSON.stringify({ paused: true }) });
  assert.equal(policy.status, 403);
});

test("an endpoint that raises its price or changes its payee is not paid", async () => {
  const receiptsBefore = ((await (await fetch(`${base}/v1/receipts`)).json()) as { receipts: unknown[] }).receipts.length;
  terms.amount = "50000";
  const pricier = (await (await execute()).json()) as { status: string; message: string };
  assert.equal(pricier.status, "blocked");
  assert.match(pricier.message, /catalogue lists 0.002/);

  terms.amount = "20000";
  terms.payTo = stranger.publicKey();
  const elsewhere = (await (await execute()).json()) as { status: string; message: string };
  assert.equal(elsewhere.status, "blocked");
  assert.match(elsewhere.message, /not the account verified at listing/);
  terms.payTo = provider.publicKey();

  const receiptsAfter = ((await (await fetch(`${base}/v1/receipts`)).json()) as { receipts: unknown[] }).receipts.length;
  assert.equal(receiptsAfter, receiptsBefore);
});

test("only the listing's wallet can pause or delete it", async () => {
  const strangerCookie = await signIn(stranger);
  const hijack = await fetch(`${base}/v1/provider/listings/quote-desk`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie: strangerCookie },
    body: JSON.stringify({ status: "paused" }),
  });
  assert.equal(hijack.status, 404);

  const cookie = await signIn(provider);
  const paused = await fetch(`${base}/v1/provider/listings/quote-desk`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ status: "paused" }),
  });
  assert.equal(paused.status, 200);
  assert.equal((await fetch(`${base}/v1/catalogue/quote-desk`)).status, 404);

  const removed = await fetch(`${base}/v1/provider/listings/quote-desk`, { method: "DELETE", headers: { cookie } });
  assert.equal(removed.status, 200);
  const mine = (await (await fetch(`${base}/v1/provider/listings`, { headers: { cookie } })).json()) as { listings: unknown[] };
  assert.equal(mine.listings.length, 0);
});

test("endpoints on private networks are refused outside local development", async () => {
  const { checkEndpointUrl, isPublicAddress } = await import("../src/net");
  for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.0.1", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "fd00::1", "fe80::1", "100.64.0.1"]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress("8.8.8.8"), true);
  // NAT64 addresses from a DNS64 resolver are judged by the IPv4 address they wrap.
  assert.equal(isPublicAddress("64:ff9b::d896:101"), true);
  assert.equal(isPublicAddress("64:ff9b::7f00:1"), false);
  assert.equal(isPublicAddress("64:ff9b::169.254.169.254"), false);
  assert.equal(isPublicAddress("::ffff:a9fe:a9fe"), false);
  delete process.env.LYRA_ALLOW_PRIVATE_ENDPOINTS;
  try {
    assert.throws(() => checkEndpointUrl("http://api.example.com/x"), /https/);
    assert.throws(() => checkEndpointUrl("https://127.0.0.1/x"), /public internet/);
    assert.throws(() => checkEndpointUrl("https://[::1]/x"), /public internet/);
    assert.throws(() => checkEndpointUrl("https://metadata.internal/x"), /public internet/);
    assert.throws(() => checkEndpointUrl("https://user:pw@api.example.com/x"), /credentials/);
    assert.throws(() => checkEndpointUrl("https://api.example.com:8443/x"), /standard https port/);
    assert.equal(checkEndpointUrl("https://api.example.com/v1/quote?x=1").hostname, "api.example.com");
    const { endpointGet } = await import("../src/net");
    await assert.rejects(endpointGet(new URL("https://localhost.localdomain.invalid/")), /reach|public/);
  } finally {
    process.env.LYRA_ALLOW_PRIVATE_ENDPOINTS = "1";
  }
});
