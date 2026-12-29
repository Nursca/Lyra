import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { after, describe, test } from "node:test";
import { FileStore, type AccountState, type Store } from "../src/store.js";
import type { Receipt, Listing } from "../src/types.js";

/**
 * One contract, two stores. Postgres runs when LYRA_TEST_DATABASE_URL is set, in a
 * throwaway schema that is dropped afterwards.
 */

const budgetCheck = (amount: string) => (state: AccountState) => {
  const committed = BigInt(state.spentTodayAtomic) + BigInt(state.reservedAtomic) + BigInt(amount);
  return committed > BigInt(state.policy.dailyBudgetAtomic) ? { invalidReason: "spending_policy", invalidMessage: "over budget" } : null;
};

function receipt(amountAtomic: string, transaction = ""): Receipt {
  return {
    id: `rec_${randomBytes(6).toString("hex")}`,
    createdAt: new Date().toISOString(),
    network: "stellar:testnet",
    scheme: "exact",
    x402Version: 2,
    asset: "USDC",
    assetContract: "C",
    issuer: "G",
    amountAtomic,
    amountUsdc: "0",
    payer: "G",
    payTo: "G",
    resourceUrl: "http://x",
    serviceName: "Test",
    apiSlug: "test",
    operation: "fees",
    category: "developer",
    settlementMode: "simulated",
    transaction,
    explorerUrl: null,
    description: "test",
  };
}

function contract(name: string, make: () => Promise<Store>) {
  describe(name, () => {
    test("a new account starts with the default policy and nothing spent", async () => {
      const store = await make();
      const state = await store.account();
      assert.equal(state.spentTodayAtomic, "0");
      assert.equal(state.reservedAtomic, "0");
      assert.equal(state.policy.dailyBudgetAtomic, "50000000");
    });

    test("concurrent reservations never overshoot the daily budget", async () => {
      const store = await make();
      await store.updatePolicy((policy) => {
        policy.dailyBudgetAtomic = "100";
      });
      const results = await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          store.reserve({ id: `r${i}_${randomBytes(4).toString("hex")}`, amountAtomic: "10", expiresAt: Math.floor(Date.now() / 1000) + 60, check: budgetCheck("10") }),
        ),
      );
      assert.equal(results.filter((denial) => denial === null).length, 10);
      assert.equal((await store.account()).reservedAtomic, "100");
    });

    test("released and settled reservations free the budget; settlement counts as spend", async () => {
      const store = await make();
      await store.updatePolicy((policy) => {
        policy.dailyBudgetAtomic = "30";
      });
      const exp = Math.floor(Date.now() / 1000) + 60;
      assert.equal(await store.reserve({ id: "a", amountAtomic: "20", expiresAt: exp, check: budgetCheck("20") }), null);
      assert.notEqual(await store.reserve({ id: "b", amountAtomic: "20", expiresAt: exp, check: budgetCheck("20") }), null);
      await store.release("a");
      assert.equal(await store.reserve({ id: "c", amountAtomic: "20", expiresAt: exp, check: budgetCheck("20") }), null);
      const settled = receipt("20", `tx_${randomBytes(4).toString("hex")}`);
      await store.recordSettlement(settled);
      await store.release("c");
      const state = await store.account();
      assert.equal(state.spentTodayAtomic, "20");
      assert.equal(state.reservedAtomic, "0");
      assert.deepEqual((await store.receipt(settled.id))?.transaction, settled.transaction);
      assert.equal((await store.receipts(10))[0].id, settled.id);
    });

    test("expired reservations stop holding funds", async () => {
      const store = await make();
      await store.reserve({ id: "old", amountAtomic: "5", expiresAt: Math.floor(Date.now() / 1000) - 1, check: () => null });
      assert.equal((await store.account()).reservedAtomic, "0");
    });

    test("a failed policy change leaves the policy untouched", async () => {
      const store = await make();
      const before = (await store.account()).policy;
      await assert.rejects(
        store.updatePolicy((policy) => {
          policy.paused = !policy.paused;
          throw new Error("invalid");
        }),
      );
      assert.deepEqual((await store.account()).policy, before);
    });

    test("only one request can hold a payment at a time", async () => {
      const store = await make();
      const key = `k_${randomBytes(4).toString("hex")}`;
      const holds = await Promise.all(Array.from({ length: 8 }, () => store.holdPayment(key, 60)));
      assert.equal(holds.filter(Boolean).length, 1);
      await store.releasePayment(key);
      assert.equal(await store.holdPayment(key, 60), true);
    });

    test("a simulated nonce settles once, even under concurrency", async () => {
      const store = await make();
      const nonce = `n_${randomBytes(4).toString("hex")}`;
      const before = (await store.account()).simulatedBalanceAtomic;
      const outcomes = await Promise.all(
        Array.from({ length: 6 }, () => store.simulatedSettle(nonce, "7", (state) => (state.nonceUsed ? "replay" : null))),
      );
      assert.equal(outcomes.filter((outcome) => outcome === null).length, 1);
      assert.equal(BigInt(before) - BigInt((await store.account()).simulatedBalanceAtomic), 7n);
      assert.equal((await store.simulatedState(nonce)).nonceUsed, true);
    });

    test("demo allowances hold per wallet and in total, even under concurrent claims", async () => {
      const store = await make();
      const a = `G-demo-a-${randomBytes(4).toString("hex")}`;
      const b = `G-demo-b-${randomBytes(4).toString("hex")}`;
      const before = (await store.demoSpent(a)).totalAtomic;
      const total = (BigInt(before) + 50000n).toString();
      const claim = (account: string) => store.claimDemo({ account, amountAtomic: "20000", walletAtomic: "40000", totalAtomic: total });
      const results = await Promise.all([claim(a), claim(a), claim(a)]);
      assert.equal(results.filter((r) => r === null).length, 2);
      assert.equal(results.filter((r) => r === "wallet").length, 1);
      assert.equal(await claim(b), "total");
      await store.refundDemo(a, "20000");
      assert.equal((await store.demoSpent(a)).walletAtomic, "20000");
      assert.equal(await claim(b), null);
    });

    test("a settled payment stays settled after its hold is released", async () => {
      const store = await make();
      const key = `pay-${randomBytes(6).toString("hex")}`;
      assert.equal(await store.paymentSettled(key), false);
      assert.equal(await store.holdPayment(key, 60), true);
      await store.recordSettledPayment(key);
      await store.releasePayment(key);
      assert.equal(await store.paymentSettled(key), true);
      await store.recordSettledPayment(key);
      assert.equal(await store.paymentSettled(key), true);
    });

    test("provider listings are added once, updated and deleted", async () => {
      const store = await make();
      const slug = `listing-${randomBytes(4).toString("hex")}`;
      const now = new Date().toISOString();
      const listing: Listing = {
        slug,
        ownerAccount: "GBWBD66VQAXNYGRYYN2QOCARY3KRESJLK4KEGLRSW32RRBQXVCZFPZP3",
        name: "Quote Desk",
        summary: "A price quote for a ticker.",
        description: "A price quote for a ticker.",
        category: "finance",
        tags: ["quotes"],
        url: "https://quotes.example.com/v1/quote",
        params: [{ name: "symbol", description: "Ticker", required: true, example: "XLM" }],
        priceAtomic: "20000",
        payTo: "GBWBD66VQAXNYGRYYN2QOCARY3KRESJLK4KEGLRSW32RRBQXVCZFPZP3",
        latencyMs: 100,
        status: "active",
        createdAt: now,
        updatedAt: now,
        verifiedAt: now,
      };
      const [first, second] = await Promise.all([store.insertListing(listing), store.insertListing({ ...listing, name: "Other" })]);
      assert.equal(Number(first) + Number(second), 1, "one slug, one listing");
      await store.updateListing({ ...listing, status: "paused" });
      const found = (await store.listings()).find((item) => item.slug === slug);
      assert.equal(found?.status, "paused");
      assert.deepEqual(found?.params, listing.params);
      await store.deleteListing(slug);
      assert.equal((await store.listings()).some((item) => item.slug === slug), false);
    });
  });
}

contract("FileStore", async () => {
  process.env.LYRA_DATA_DIR = mkdtempSync(path.join(tmpdir(), "lyra-store-"));
  return new FileStore();
});

const pgUrl = process.env.LYRA_TEST_DATABASE_URL;
if (pgUrl) {
  const { PostgresStore, strictTls } = await import("../src/store-postgres.js");
  const schema = `lyra_test_${randomBytes(4).toString("hex")}`;
  const opened: InstanceType<typeof PostgresStore>[] = [];
  contract("PostgresStore", async () => {
    // A fresh account per test keeps tests independent inside one schema.
    const store = new PostgresStore({ connectionString: pgUrl, schema, accountId: `acct_${randomBytes(4).toString("hex")}` });
    opened.push(store);
    return store;
  });
  after(async () => {
    const pg = (await import("pg")).default;
    const client = new pg.Client({ connectionString: strictTls(pgUrl) });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
    await Promise.all(opened.map((store) => store.close()));
  });
} else {
  test("PostgresStore contract (skipped: set LYRA_TEST_DATABASE_URL to run)", { skip: true }, () => {});
}
