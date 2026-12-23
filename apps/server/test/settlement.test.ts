import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { resetSettlement, settlementMode, explorerUrl, localFacilitator } from "../src/settlement.js";

const saved = { ...process.env };

afterEach(() => {
  for (const key of ["LYRA_SETTLEMENT", "LYRA_FACILITATOR_URL", "LYRA_FACILITATOR_SECRET", "NODE_ENV", "VERCEL"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetSettlement();
});

test("simulated settlement is the local default and refused in production", () => {
  delete process.env.LYRA_FACILITATOR_URL;
  delete process.env.LYRA_FACILITATOR_SECRET;
  delete process.env.LYRA_SETTLEMENT;
  assert.equal(settlementMode(), "simulated");
  process.env.NODE_ENV = "production";
  assert.throws(() => settlementMode(), /disabled in production/);
});

test("a facilitator setting switches to testnet settlement", () => {
  process.env.LYRA_FACILITATOR_SECRET = Keypair.random().secret();
  assert.equal(settlementMode(), "testnet");
  const facilitator = localFacilitator();
  assert.ok(facilitator);
  const kinds = facilitator.getSupported().kinds;
  assert.equal(kinds[0].network, "stellar:testnet");
  assert.equal(kinds[0].scheme, "exact");
  assert.equal(kinds[0].extra?.areFeesSponsored, true);
});

test("an external facilitator replaces the in-process one", () => {
  process.env.LYRA_FACILITATOR_URL = "https://facilitator.example/x402";
  assert.equal(settlementMode(), "testnet");
  assert.equal(localFacilitator(), null);
});

test("testnet mode rejects a malformed facilitator key", () => {
  process.env.LYRA_SETTLEMENT = "testnet";
  process.env.LYRA_FACILITATOR_SECRET = "not-a-seed";
  assert.throws(() => localFacilitator(), /LYRA_FACILITATOR_SECRET/);
});

test("explorer links point at Stellar Expert testnet", () => {
  assert.equal(explorerUrl("abc123"), "https://stellar.expert/explorer/testnet/tx/abc123");
  assert.equal(explorerUrl(""), null);
});
