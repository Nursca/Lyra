import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { Server } from "node:http";

process.env.LYRA_DATA_DIR = mkdtempSync(path.join(tmpdir(), "lyra-"));
process.env.LYRA_OWNER_TOKEN = "test-owner-token";
const OWNER = { authorization: "Bearer test-owner-token" };

let base = "";
let server: Server;

before(async () => {
  const { start } = await import("../src/app");
  server = await start(0);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

test("catalogue search ranks the naira adapter and keeps indexed FX visible", async () => {
  const response = await fetch(`${base}/v1/catalogue?q=${encodeURIComponent("usd ngn naira exchange rate historical")}`);
  const body = (await response.json()) as { items: Array<{ slug: string; access: string }> };
  const slugs = body.items.map((item) => item.slug);
  assert.ok(slugs.includes("meridian-fx"));
  assert.ok(slugs.includes("northline-fx"));
  const indexed = await fetch(`${base}/v1/catalogue/northline-fx`);
  const northline = (await indexed.json()) as { access: string; operations: unknown[] };
  assert.equal(northline.access, "indexed");
  assert.equal(northline.operations.length, 0);
});

test("an unprotected resource answers 402 with a Stellar USDC requirement", async () => {
  const response = await fetch(`${base}/v1/resources/fx/compare?base=USD&quote=NGN`);
  assert.equal(response.status, 402);
  const header = response.headers.get("payment-required");
  assert.ok(header);
  const required = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as {
    x402Version: number;
    accepts: Array<{ scheme: string; network: string; asset: string; amount: string }>;
  };
  assert.equal(required.x402Version, 2);
  assert.equal(required.accepts[0].scheme, "exact");
  assert.equal(required.accepts[0].network, "stellar:testnet");
  assert.equal(required.accepts[0].asset, "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
  assert.equal(required.accepts[0].amount, "30000");
});

test("the agent compares USD and NGN with yesterday and settles one receipt", async () => {
  const beforeWallet = await (await fetch(`${base}/v1/wallet`)).json() as { balanceAtomic: string };
  const response = await fetch(`${base}/v1/agent/run`, {
    method: "POST",
    headers: { "content-type": "application/json", ...OWNER },
    body: JSON.stringify({
      instruction: "Find the current exchange rate between USD and NGN and compare it with yesterday's rate.",
    }),
  });
  const body = (await response.json()) as {
    result: {
      status: string;
      answer: string;
      selected: { slug: string; priceAtomic: string } | null;
      data: { today: { rate: number; date: string }; yesterday: { rate: number; date: string } } | null;
      receipt: { amountAtomic: string; transaction: string; settlementMode: string; assetContract: string; network: string } | null;
      candidates: Array<{ slug: string; eligible: boolean; selected: boolean }>;
      protocol: { settle: { success: boolean; transaction: string } | null } | null;
    };
  };
  assert.equal(body.result.status, "completed");
  assert.equal(body.result.selected?.slug, "meridian-fx");
  assert.equal(body.result.selected?.priceAtomic, "30000");
  assert.equal(body.result.candidates.find((item) => item.slug === "frankfurter-ecb")?.eligible, false);
  assert.equal(body.result.candidates.find((item) => item.slug === "northline-fx")?.eligible, false);
  assert.ok(body.result.data);
  assert.equal(typeof body.result.data?.today.rate, "number");
  assert.notEqual(body.result.data?.today.date, body.result.data?.yesterday.date);
  assert.match(body.result.answer, /NGN/);
  assert.equal(body.result.receipt?.amountAtomic, "30000");
  assert.equal(body.result.receipt?.transaction, "");
  assert.equal(body.result.receipt?.settlementMode, "simulated");
  assert.equal(body.result.receipt?.network, "stellar:testnet");
  assert.equal(body.result.protocol?.settle?.success, true);
  const afterWallet = await (await fetch(`${base}/v1/wallet`)).json() as { balanceAtomic: string };
  assert.equal(BigInt(beforeWallet.balanceAtomic) - BigInt(afterWallet.balanceAtomic), 30000n);
});

test("a cheaper ECB adapter wins for USD/EUR", async () => {
  const response = await fetch(`${base}/v1/agent/run`, {
    method: "POST",
    headers: { "content-type": "application/json", ...OWNER },
    body: JSON.stringify({ instruction: "Compare the USD to EUR exchange rate with yesterday." }),
  });
  const body = (await response.json()) as { result: { status: string; selected: { slug: string } | null } };
  assert.equal(body.result.status, "completed");
  assert.equal(body.result.selected?.slug, "frankfurter-ecb");
});

test("replayed payment signatures are rejected and not charged twice", async () => {
  const header = await signedPayment("/v1/resources/fees");
  const paid = await fetch(`${base}/v1/resources/fees`, { headers: { "PAYMENT-SIGNATURE": header } });
  assert.equal(paid.status, 200);
  const again = await fetch(`${base}/v1/resources/fees`, { headers: { "PAYMENT-SIGNATURE": header } });
  assert.equal(again.status, 402);
  const rejection = (await again.json()) as { verify?: { invalidReason?: string } };
  assert.equal(rejection.verify?.invalidReason, "replay");
});

test("spending policy blocks a call without a receipt", async () => {
  const before = await (await fetch(`${base}/v1/receipts`)).json() as { receipts: unknown[] };
  const updated = await fetch(`${base}/v1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...OWNER },
    body: JSON.stringify({ maxPerRequestUsdc: "0.0001", confirmationLineUsdc: "0.0001" }),
  });
  assert.equal(updated.status, 200);
  const response = await fetch(`${base}/v1/agent/run`, {
    method: "POST",
    headers: { "content-type": "application/json", ...OWNER },
    body: JSON.stringify({ instruction: "What is the weather in Lagos right now?" }),
  });
  const body = (await response.json()) as { result: { status: string; receipt: unknown; answer: string } };
  assert.equal(body.result.status, "blocked");
  assert.equal(body.result.receipt, null);
  assert.match(body.result.answer, /cap|confirmation|policy|Above/i);
  const after = await (await fetch(`${base}/v1/receipts`)).json() as { receipts: unknown[] };
  assert.equal(after.receipts.length, before.receipts.length);
  const restored = await fetch(`${base}/v1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...OWNER },
    body: JSON.stringify({ maxPerRequestUsdc: "0.05", confirmationLineUsdc: "0.02" }),
  });
  assert.equal(restored.status, 200);
});

test("MCP lists tools and can search", async () => {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...OWNER },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const body = (await response.json()) as { result: { tools: Array<{ name: string }> } };
  const names = body.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("run_task"));
  assert.ok(names.includes("search_apis"));
  const search = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...OWNER },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search_apis", arguments: { query: "public holidays nigeria", limit: 5 } },
    }),
  });
  const searched = (await search.json()) as { result: { content: Array<{ text: string }> } };
  assert.match(searched.result.content[0].text, /nager-holidays/);
});

async function signedPayment(resourcePath: string) {
  const { payerClient } = await import("../src/settlement");
  const client = payerClient();
  const open = await fetch(`${base}${resourcePath}`);
  assert.equal(open.status, 402);
  const required = client.getPaymentRequiredResponse((name) => open.headers.get(name), await open.json());
  const payload = await client.createPaymentPayload(required);
  return client.encodePaymentSignatureHeader(payload)["PAYMENT-SIGNATURE"];
}

test("spending and policy routes refuse callers without the owner key", async () => {
  const policy = await fetch(`${base}/v1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paused: true }),
  });
  assert.equal(policy.status, 401);
  const wrong = await fetch(`${base}/v1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer nope" },
    body: JSON.stringify({ paused: true }),
  });
  assert.equal(wrong.status, 401);
  for (const route of ["/v1/agent/run", "/v1/execute", "/mcp", "/v1/facilitator/settle"]) {
    const response = await fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instruction: "weather in Lagos", jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 401, route);
  }
  const wallet = (await (await fetch(`${base}/v1/wallet`)).json()) as { policy: { paused: boolean } };
  assert.equal(wallet.policy.paused, false);
});

test("CORS answers only allowlisted browser origins", async () => {
  const allowed = await fetch(`${base}/v1/stats`, { headers: { origin: "http://localhost:3000" } });
  assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:3000");
  const foreign = await fetch(`${base}/v1/stats`, { headers: { origin: "https://evil.example" } });
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);
});

test("the payer secret is never written to the ledger or returned by the API", async () => {
  const { payerKeys } = await import("../src/keys");
  const secret = payerKeys().secret;
  // The file store keeps a ledger file; the Postgres store has no column for secrets at all.
  const file = path.join(process.env.LYRA_DATA_DIR ?? "", "ledger.json");
  if (existsSync(file)) {
    const ledger = readFileSync(file, "utf8");
    assert.ok(!ledger.includes(secret));
    assert.ok(!ledger.includes("payerSecret"));
  }
  for (const route of ["/v1/wallet", "/v1/policy", "/v1/receipts"]) {
    const text = await (await fetch(`${base}${route}`)).text();
    assert.ok(!text.includes(secret), route);
  }
});

test("one payment used by two concurrent requests runs the upstream once and charges once", async () => {
  const header = await signedPayment("/v1/resources/fees");
  const before = (await (await fetch(`${base}/v1/wallet`)).json()) as { balanceAtomic: string };
  const [a, b] = await Promise.all([
    fetch(`${base}/v1/resources/fees`, { headers: { "PAYMENT-SIGNATURE": header } }),
    fetch(`${base}/v1/resources/fees`, { headers: { "PAYMENT-SIGNATURE": header } }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 402]);
  const refused = (await (a.status === 402 ? a : b).json()) as { verify?: { invalidReason?: string } };
  assert.equal(refused.verify?.invalidReason, "replay");
  const after = (await (await fetch(`${base}/v1/wallet`)).json()) as { balanceAtomic: string };
  const fee = await (await fetch(`${base}/v1/catalogue/lyra-fee-oracle`)).json() as { operations: Array<{ priceAtomic: string }> };
  assert.equal(BigInt(before.balanceAtomic) - BigInt(after.balanceAtomic), BigInt(fee.operations[0].priceAtomic));
});

test("a failed upstream call releases the held payment without charging", async () => {
  const header = await signedPayment("/v1/resources/holidays?country=Nigeria");
  const before = (await (await fetch(`${base}/v1/wallet`)).json()) as { balanceAtomic: string };
  const failed = await fetch(`${base}/v1/resources/holidays?country=Atlantis`, { headers: { "PAYMENT-SIGNATURE": header } });
  assert.equal(failed.status, 502);
  const mid = (await (await fetch(`${base}/v1/wallet`)).json()) as { balanceAtomic: string };
  assert.equal(mid.balanceAtomic, before.balanceAtomic);
  // The same authorization is usable again because nothing settled.
  const retried = await fetch(`${base}/v1/resources/holidays?country=Nigeria`, { headers: { "PAYMENT-SIGNATURE": header } });
  assert.equal(retried.status, 200);
});

test("402 challenges use the official Stellar x402 requirements", async () => {
  const response = await fetch(`${base}/v1/resources/fees`);
  const required = (await response.json()) as {
    accepts: Array<{ scheme: string; network: string; asset: string; payTo: string; extra: Record<string, unknown> }>;
  };
  const accept = required.accepts[0];
  assert.equal(accept.scheme, "exact");
  assert.equal(accept.network, "stellar:testnet");
  assert.equal(accept.asset, "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
  assert.equal(accept.extra.areFeesSponsored, true);
  assert.match(accept.payTo, /^G[A-Z2-7]{55}$/);
});

test("the wallet reports simulated mode honestly outside testnet", async () => {
  const wallet = (await (await fetch(`${base}/v1/wallet`)).json()) as { settlementMode: string };
  assert.equal(wallet.settlementMode, "simulated");
  const receipts = (await (await fetch(`${base}/v1/receipts`)).json()) as {
    receipts: Array<{ settlementMode: string; transaction: string; explorerUrl: string | null }>;
  };
  assert.ok(receipts.receipts.length > 0);
  for (const receipt of receipts.receipts) {
    assert.equal(receipt.settlementMode, "simulated");
    assert.equal(receipt.transaction, "");
    assert.equal(receipt.explorerUrl, null);
  }
});

test("the API answers under the public /api prefix as well as without it", async () => {
  for (const route of ["/health", "/api/health", "/api/v1/stats", "/api/v1/catalogue?q=weather"]) {
    const response = await fetch(`${base}${route}`);
    assert.equal(response.status, 200, route);
  }
  const prefixed = await fetch(`${base}/api/v1/resources/fees`);
  assert.equal(prefixed.status, 402);
  const body = (await prefixed.json()) as { resource: { url: string } };
  assert.ok(!body.resource.url.includes("/api/api/"), body.resource.url);
  assert.match(body.resource.url, /\/v1\/resources\/fees$/);
});
