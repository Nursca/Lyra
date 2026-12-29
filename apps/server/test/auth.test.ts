import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { Server } from "node:http";
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";

process.env.LYRA_DATA_DIR = mkdtempSync(path.join(tmpdir(), "lyra-auth-"));
process.env.LYRA_OWNER_TOKEN = "test-owner-token";
const owner = Keypair.random();
process.env.LYRA_OWNER_ADDRESS = owner.publicKey();
process.env.LYRA_PLANNER = "rules";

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
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

async function challenge(account: string): Promise<string> {
  const response = await fetch(`${base}/v1/auth/challenge?account=${account}`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { transaction: string; networkPassphrase: string };
  assert.equal(body.networkPassphrase, Networks.TESTNET);
  return body.transaction;
}

function signChallenge(xdr: string, keypair: Keypair): string {
  const tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
  tx.sign(keypair);
  return tx.toXDR();
}

async function signIn(keypair: Keypair): Promise<{ cookie: string; body: { account: string; owner: boolean } }> {
  const signed = signChallenge(await challenge(keypair.publicKey()), keypair);
  const response = await fetch(`${base}/v1/auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ transaction: signed }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const setCookie = response.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /lyra_session=v1\./);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  return { cookie: setCookie.split(";")[0], body: (await response.json()) as { account: string; owner: boolean } };
}

const pause = (cookie: string, paused: boolean) =>
  fetch(`${base}/v1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ paused }),
  });

test("the owner's wallet signs in and may change the policy", async () => {
  const { cookie, body } = await signIn(owner);
  assert.equal(body.account, owner.publicKey());
  assert.equal(body.owner, true);

  const session = (await (await fetch(`${base}/v1/auth/session`, { headers: { cookie } })).json()) as { account: string; owner: boolean };
  assert.deepEqual([session.account, session.owner], [owner.publicKey(), true]);

  const response = await pause(cookie, true);
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { policy: { paused: boolean } }).policy.paused, true);
  assert.equal((await pause(cookie, false)).status, 200);
});

test("another wallet signs in but may not spend or change the policy", async () => {
  // With the demo allowance off, only the owner can spend.
  process.env.LYRA_DEMO_WALLET_DAILY_USDC = "0";
  after(() => {
    delete process.env.LYRA_DEMO_WALLET_DAILY_USDC;
  });
  const stranger = Keypair.random();
  const { cookie, body } = await signIn(stranger);
  assert.equal(body.owner, false);

  assert.equal((await pause(cookie, true)).status, 403);
  const run = await fetch(`${base}/v1/agent/run`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ instruction: "weather in Lagos" }),
  });
  assert.equal(run.status, 403);
  assert.equal(((await run.json()) as { error: string }).error, "not_owner");
});

test("a cookie-authenticated POST that is not JSON is refused", async () => {
  const { cookie } = await signIn(owner);
  const response = await fetch(`${base}/v1/agent/run`, {
    method: "POST",
    headers: { "content-type": "text/plain", cookie },
    body: JSON.stringify({ instruction: "weather in Lagos" }),
  });
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { error: string }).error, "csrf");
});

test("a challenge signed by the wrong key is refused", async () => {
  const xdr = await challenge(owner.publicKey());
  const response = await fetch(`${base}/v1/auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ transaction: signChallenge(xdr, Keypair.random()) }),
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("set-cookie"), null);
});

test("a challenge not issued by LYRA is refused", async () => {
  const { WebAuth } = await import("@stellar/stellar-sdk");
  const host = new URL(base).host;
  const forged = WebAuth.buildChallengeTx(Keypair.random(), owner.publicKey(), host, 300, Networks.TESTNET, host);
  const response = await fetch(`${base}/v1/auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ transaction: signChallenge(forged, owner) }),
  });
  assert.equal(response.status, 401);
});

test("a signed challenge opens one session only", async () => {
  const signed = signChallenge(await challenge(owner.publicKey()), owner);
  const send = () =>
    fetch(`${base}/v1/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction: signed }),
    });
  assert.equal((await send()).status, 200);
  const again = await send();
  assert.equal(again.status, 401);
  assert.equal(((await again.json()) as { error: string }).error, "challenge_used");
});

test("a tampered session cookie is ignored", async () => {
  const { cookie } = await signIn(Keypair.random());
  const [name, value] = cookie.split("=");
  const [version, , mac] = value.split(".");
  const forgedBody = Buffer.from(JSON.stringify({ sub: owner.publicKey(), exp: 4102444800 })).toString("base64url");
  const forged = `${name}=${version}.${forgedBody}.${mac}`;
  const response = await pause(forged, true);
  assert.equal(response.status, 401);
});

test("signing out clears the cookie", async () => {
  const response = await fetch(`${base}/v1/auth/session`, { method: "DELETE" });
  assert.match(response.headers.get("set-cookie") ?? "", /lyra_session=;.*Max-Age=0/);
});

test("the machine token still works for scripts and MCP", async () => {
  const response = await fetch(`${base}/v1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer test-owner-token" },
    body: JSON.stringify({ paused: false }),
  });
  assert.equal(response.status, 200);
  const wrong = await fetch(`${base}/v1/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer nope" },
    body: JSON.stringify({ paused: false }),
  });
  assert.equal(wrong.status, 401);
});

test("an invalid account cannot ask for a challenge", async () => {
  const response = await fetch(`${base}/v1/auth/challenge?account=nope`);
  assert.equal(response.status, 400);
});
