# LYRA

A Stellar-native marketplace where an agent can discover an API, compare a per-request USDC price, and settle it with x402.

**Live:** https://lyra-sage.vercel.app (Stellar testnet). Public receipts: https://lyra-sage.vercel.app/receipts

An AI agent gets an instruction, finds an API in LYRA's catalogue, and pays for one call in USDC over [x402](https://www.x402.org/). Before anything is signed, LYRA checks the price and the payee against the catalogue and the owner's spending policy. The upstream API runs before the payment settles, so a failed call is never charged.

## Proof on Stellar

Every payment below is a real USDC transfer on Stellar testnet. Open any hash on Stellar Expert to check it.

| | |
| --- | --- |
| Network | `stellar:testnet`, x402 v2 `exact` scheme |
| USDC (SEP-41 contract) | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Agent account (payer) | [`GDDRDDISEFFDLV2ZTB6DRZ5HEYXVYHRCNRDHJVOUNHCIEYCC22L5NPL3`](https://stellar.expert/explorer/testnet/account/GDDRDDISEFFDLV2ZTB6DRZ5HEYXVYHRCNRDHJVOUNHCIEYCC22L5NPL3) |
| LYRA payee | [`GBWBD66VQAXNYGRYYN2QOCARY3KRESJLK4KEGLRSW32RRBQXVCZFPZP3`](https://stellar.expert/explorer/testnet/account/GBWBD66VQAXNYGRYYN2QOCARY3KRESJLK4KEGLRSW32RRBQXVCZFPZP3) |

| Payment | Paid to | Settled by | Transaction |
| --- | --- | --- | --- |
| Lagos weather (Open-Meteo), from the live app | LYRA | LYRA's facilitator | [`ed5b33aa…24de1`](https://stellar.expert/explorer/testnet/tx/ed5b33aaf935ba959296cfa8f13a066c739f79d0bd9b9fb84a571ad41bc24de1) |
| USD/EUR rate (Frankfurter, ECB), from the live app | LYRA | LYRA's facilitator | [`9a167ad6…12098`](https://stellar.expert/explorer/testnet/tx/9a167ad66e4e5eb5e252bed756155bd35c8d9bd11bccdfb185082ef2b8312098) |
| XLM price (Reflector oracle), a curated third-party endpoint | `GBGDV5QF…` | The provider's facilitator | [`9960cc43…5daa`](https://stellar.expert/explorer/testnet/tx/9960cc438d959c01de7fc3ed6b676a811302ec5e56f0cff2455b92ed27475daa) |

The first two are on the live app's receipts page. The third shows LYRA paying an x402 endpoint it does not run: the agent pays the provider directly, and LYRA only checks the terms.

**Make a real payment yourself.** Install [Freighter](https://www.freighter.app/) and switch it to testnet, then open https://lyra-sage.vercel.app/agent and sign in. Signing in moves no funds, and your wallet needs no XLM or USDC. Any wallet that isn't the owner pays from a judge demo allowance on LYRA's agent account: 0.005 USDC per wallet per day, enough for a few calls. Run the default instruction, or open an API page and press pay, then follow the receipt to Stellar Expert. The new transaction appears on the receipts page.

## Built during the hackathon

The first version (November 12–16) was a simulated marketplace: an illustrative catalogue, a mock signer, and a file ledger. Between December 23 and 29 it became a working product:

- **Real testnet settlement** with the official x402 SDK (`@x402/core`, `@x402/stellar`): Soroban authorization entries, an in-process facilitator with sponsored fees, and receipts with Stellar Expert links.
- **Security hardening:** owner-only spending routes, secrets kept out of the ledger, a CORS allowlist, and payment reservations that hold under concurrent requests.
- **Postgres storage** (Neon), with every money operation in one row-locked transaction.
- **LLM planning:** Claude Opus 5.5 plans the calls through strict tools, with up to 3 paid calls per instruction. Each one still passes the spending policy.
- **Wallet sign-in** with Freighter over SEP-10, which replaced a shared owner key.
- **Provider onboarding:** any wallet can list its own x402 endpoint. LYRA probes it, pins its price and payee, and refuses to pay if either changes.
- **An owner approval step** above the confirmation line, and a permanent record of settled payments so one can't be replayed.
- **CI** on GitHub Actions: typecheck, tests and the web build.
- **A judge demo allowance**, so any signed-in wallet can make a real testnet payment (see [Demo allowance](#demo-allowance)).

## How to run

You need Node.js 22 or later.

```bash
npm install
npm test        # the server test suite
npm run dev     # API on http://127.0.0.1:4020, site on http://localhost:3000
```

Open http://localhost:3000/agent and run the default instruction:

> Find the current exchange rate between USD and NGN and compare it with yesterday's rate.

The agent picks the cheapest API that fits the policy, receives HTTP 402, checks its spending policy, signs the payment, and returns the rates with a receipt.

**Locally, nothing needs configuring.** Owner routes are open because the dev server listens on 127.0.0.1 only. Settlement is **simulated** until you set `LYRA_FACILITATOR_SECRET` (or `LYRA_FACILITATOR_URL`): it runs the same x402 code path but signs ed25519 instead of a Soroban authorization, broadcasts nothing, and labels each receipt `simulated`. The ledger is a JSON file unless `DATABASE_URL` is set. The agent uses the rule-based planner unless a Claude credential is set (`ANTHROPIC_API_KEY`, or `ant auth login`).

**To settle real payments on testnet:**

```bash
npm run testnet:setup -w @lyra/server   # creates and funds payer, payee and facilitator accounts, writes apps/server/.env
# send testnet USDC to the payer it prints (https://faucet.circle.com, Stellar testnet)
npm run testnet:e2e -w @lyra/server     # makes one real 0.001 USDC payment and prints the transaction hash
```

With those keys in `apps/server/.env`, `npm run dev` settles every paid call on testnet. Every variable is described in `apps/server/.env.example` and under [Configuration and security](#configuration-and-security).

## What settles

LYRA uses the official x402 SDK (`@x402/core`, `@x402/stellar`) on both sides of the payment.

| Piece | Behavior |
| --- | --- |
| Scheme | x402 v2, `exact`, on `stellar:testnet` |
| Asset | USDC, SEP-41 contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Challenge | `402` with a `PAYMENT-REQUIRED` header built by `x402ResourceServer` |
| Payer | Signs a Soroban authorization entry for the USDC `transfer` with `ExactStellarScheme` |
| Facilitator | In-process `x402Facilitator` with its own fee account (`LYRA_FACILITATOR_SECRET`), or any external facilitator (`LYRA_FACILITATOR_URL`). Fees are sponsored. |
| Order | Verify, run the upstream, then settle. A failed upstream call is never charged. |
| Receipt | Stellar transaction hash and a Stellar Expert link |

Spending policy is enforced by the payer **before it signs**, using LYRA's catalogue price and category, not what the provider claims. The payer refuses any price above the catalogue listing, and its x402 client only pays in testnet USDC, at most 1 USDC per payment.

Without facilitator settings, local development and tests run a **simulated** scheme. It uses the same x402 code path, signs ed25519 instead of a Soroban auth entry, broadcasts nothing, and labels every receipt `simulated`. Production refuses simulated mode.

### Testnet setup

```bash
npm run testnet:setup -w @lyra/server   # creates and funds accounts, adds USDC trustlines, writes apps/server/.env
# fund the printed payer address at https://faucet.circle.com/ (Stellar Testnet)
npm run testnet:e2e -w @lyra/server     # one real paid call; prints the transaction and its Stellar Expert link
```

## Configuration and security

Settings come from the environment. See `apps/server/.env.example`.

| Variable | Purpose |
| --- | --- |
| `LYRA_OWNER_ADDRESS` | The Stellar account whose wallet may spend and change the policy |
| `LYRA_SESSION_SECRET` | Signs wallet sessions and sign-in challenges (32+ characters) |
| `LYRA_OWNER_TOKEN` | Optional machine key for scripts and MCP clients |
| `LYRA_PAYER_SECRET` | The agent account's Stellar secret seed. Never stored in the ledger. |
| `LYRA_PAYTO_ADDRESS` | The account that receives payments |
| `LYRA_ALLOWED_ORIGINS` | Optional CORS allowlist |

In production (Vercel or `NODE_ENV=production`), the session secret, an owner (`LYRA_OWNER_ADDRESS` or `LYRA_OWNER_TOKEN`), payer, payee and a facilitator (`LYRA_FACILITATOR_SECRET` or `LYRA_FACILITATOR_URL`) are all required, and any route that needs a missing one returns 503. In local development, LYRA generates a key pair once in `apps/server/data/dev-keys.json` and a session secret in `apps/server/data/dev-session-secret`, both gitignored. If no owner is set locally, owner routes stay open, because the dev server listens on 127.0.0.1 only.

Owner-only routes: `PUT /v1/policy`, `POST /mcp`, and `POST /v1/facilitator/settle`. `POST /v1/agent/run` and `POST /v1/execute` are for the owner, and for other signed-in wallets within their [demo allowance](#demo-allowance).

### Wallet sign-in

People sign in with a Stellar wallet (Freighter in the browser) using [SEP-10](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md):

1. `GET /v1/auth/challenge?account=G...` returns a challenge transaction signed by LYRA, valid for 5 minutes.
2. The wallet signs it on testnet. It is never submitted and moves no funds.
3. `POST /v1/auth/session` with `{ "transaction": "<signed XDR>" }` checks both signatures, the time bounds and the domain, and sets an HttpOnly, SameSite=Lax session cookie for 12 hours. Each signed challenge opens one session only.

`GET /v1/auth/session` says who is signed in, and `DELETE /v1/auth/session` signs out. Any wallet can sign in. Only `LYRA_OWNER_ADDRESS` may use the owner-only routes; another wallet gets 403. Cookie-authenticated writes must be JSON, so a cross-site form cannot use the session. Scripts and MCP clients send `Authorization: Bearer <LYRA_OWNER_TOKEN>` instead.

A paid request reserves its nonce and amount atomically before the upstream call. A second request carrying the same payment is refused before any upstream call. A failed upstream call releases the hold, and reservations expire with the authorization. Once a payment settles, its key is recorded for good (the `settled_payments` table), so replaying it later is refused before verification or any upstream call.

### Storage

The ledger lives in Postgres whenever `DATABASE_URL` is set, and production requires it. On Vercel it is a Neon database from the Marketplace. One row per agent account holds the policy and today's spend. Every operation that checks and then changes money state runs in one transaction holding that row (`SELECT … FOR UPDATE`): the policy check plus reservation, settlement recording, and policy changes. Concurrent requests on any number of instances can't overshoot the budget. Primary keys guard settled nonces and in-flight payment claims. Tables are created on first use.

Without `DATABASE_URL`, local development and tests use a JSON file store with the same contract (`apps/server/data/ledger.json`). To run the store contract tests against Postgres in a throwaway schema:

```bash
LYRA_TEST_DATABASE_URL=postgres://... npx tsx --test apps/server/test/store.test.ts
```

## Authorization

Every listing in the catalogue can be called and paid for.

- **Adapter.** A public upstream (currency-api, Frankfurter, Open-Meteo, Nager.Date) is called only where terms allow a demonstration. The listed price is LYRA's access fee. Upstream cost on these sources is zero, and that split is shown on the API page.
- **Native.** The fee oracle is LYRA's own x402 resource over public Horizon fee stats.
- **External.** An independent provider's own x402 endpoint, listed through provider onboarding (below). The agent pays the provider directly; LYRA takes no cut.

Credentials, when a provider later requires one, are read from an environment variable named on the provider record. The value is never returned to the client. Rate limits are enforced per provider before settlement.

## Provider onboarding

Anyone who runs an x402 endpoint on Stellar testnet can list it at `/providers`:

1. Sign in with the Stellar wallet that receives the endpoint's payments.
2. Give the endpoint URL, a name, a summary, a category and up to six query parameters, each with an example.
3. LYRA calls the endpoint with the examples, without paying. It must answer `402 Payment Required` with x402 v2 terms: scheme `exact`, network `stellar:testnet`, testnet USDC, more than zero and at most 1 USDC, and `payTo` equal to the signed-in wallet. Only then is the endpoint listed.

The price and payee seen at that check are stored. When the agent buys a call, it refuses to sign if the endpoint asks for more than that price or names a different payee, so a listing cannot be switched to charge more or pay someone else. After a price change, the provider re-checks the listing to update the stored terms. The endpoint settles through its own facilitator and must return a `PAYMENT-RESPONSE` header; without one LYRA records no receipt. The provider's response is passed to the agent as data only.

Calls to provider endpoints go through a guarded client:
- https only, on the standard port, with no credentials in the URL;
- loopback, private, link-local and other reserved addresses are refused, both in the URL and after DNS resolution, so a hostname that later resolves to a private address is still refused;
- redirects are not followed;
- requests time out after 10 seconds and responses are capped at 512 KB.

Each wallet may run 10 checks a minute and hold 20 listings. `LYRA_ALLOW_PRIVATE_ENDPOINTS=1` permits local endpoints in development and tests only; it is ignored in production.

| Route | Purpose |
| --- | --- |
| `GET /v1/provider/listings` | The signed-in wallet's listings |
| `POST /v1/provider/listings/check` | Check an endpoint without listing it |
| `POST /v1/provider/listings` | Check and list |
| `POST /v1/provider/listings/:slug/verify` | Re-check terms after a change |
| `PATCH /v1/provider/listings/:slug` | `{ "status": "active" \| "paused" }` |
| `DELETE /v1/provider/listings/:slug` | Remove a listing |

Listings live in Postgres (`lyra_listings`) or the file store. Each server instance refreshes its catalogue snapshot every 10 seconds, and at once after its own writes. The LLM planner can buy listed APIs; the rule-based planner only fills LYRA's own operations.

## Agent planning

With a Claude credential (`ANTHROPIC_API_KEY`), the agent plans with Claude Opus 5.5 through the Messages API, inside LYRA's own server. Claude searches the catalogue (free), then buys the calls it needs through `call_paid_api`. It never authorizes spending itself:

- every paid call goes through the same code path as before, which applies the spending policy, the daily budget and the payee check, and signs the payment;
- at most 3 paid calls and 8 model turns run per instruction;
- third-party API data reaches the model only as tool results, which the prompt marks as data, not instructions.

Without a credential, or with `LYRA_PLANNER=rules`, the rule-based planner runs. If Claude is unavailable before anything is bought, the run falls back to the rule-based planner.

## Spending policy

In testnet mode the balance is the agent account's real USDC balance on Stellar. Simulated mode starts at 25 USDC on a local ledger.

- Daily budget: 5 USDC
- Per-request cap: 0.05 USDC
- Confirmation line: 0.02 USDC
- Categories: finance, weather, research, data, developer

The agent picks the cheapest API that can do the task and still fits the policy. Above the confirmation line it never pays on its own. The run ends with `needs_confirmation`, and the console shows "Approve and pay". Approving sends the same call to `POST /v1/execute` with `"confirmed": true`, which only the owner can do. Approval lifts only the confirmation line; the per-request cap, the daily budget, the categories and the balance still apply. Change the limits at `/policy` (owner wallet required).

## Demo allowance

Any signed-in wallet that isn't the owner can spend a little of the agent account's testnet USDC, so anyone can watch a real payment settle.

- Each wallet gets `LYRA_DEMO_WALLET_DAILY_USDC` per UTC day (default 0.005). All demo wallets together get `LYRA_DEMO_TOTAL_DAILY_USDC` (default 0.25). Set the per-wallet value to `0` to turn the demo off.
- The catalogue price is charged to the allowance before the payment and given back if it doesn't complete. In Postgres one lock per day serializes the charges (`demo_spend`), so neither cap can be overshot by concurrent requests.
- Every demo payment still passes the owner's spending policy and counts against the owner's daily budget.
- A demo wallet can't approve a price above the confirmation line, change the policy, or use MCP. Its agent runs use the rule-based planner, so a demo run spends no LLM credits.

`GET /v1/demo` reports the limits and, for a signed-in demo wallet, what it has spent today.

## MCP

`POST /mcp` speaks JSON-RPC tools: `search_apis`, `run_task`, `get_spending_policy`, `set_spending_policy`, `list_receipts`.

```bash
npm run mcp -w @lyra/server
```

That process reads one JSON-RPC message per line on stdin and expects the HTTP API at `LYRA_ORIGIN` (default `http://127.0.0.1:4020`).
