import cors from "cors";
import express from "express";
import type { Express, NextFunction, Request, Response } from "express";
import type { Server } from "node:http";
import { executePaid, runAgent } from "./agent.js";
import { catalogueStats, getApi, getProvider, listApis, listProviders, loadCatalogue } from "./catalogue.js";
import { applyPolicy, handleMcp } from "./mcp.js";
import { isCategory } from "./policy.js";
import { serviceOrigin } from "./origin.js";
import { registerResources } from "./resources.js";
import { store, type AccountState } from "./store.js";
import { AuthError, buildChallenge, caller, clearedSessionCookie, issueSession, ownerUnconfigured, requireOwner, requireWallet, sameSiteWrite, sessionCookie, verifyChallenge } from "./auth.js";
import { demoCaller, demoLimits } from "./demo.js";
import { registerListingRoutes } from "./listing-routes.js";
import { allowedOrigins, ownerAddress } from "./config.js";
import { ConfigError, payerPublicKey, payToAddress } from "./keys.js";
import { formatUsdc, STELLAR, subAtomic } from "./stellar.js";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import type { OperationId } from "./types.js";
import { localFacilitator, NETWORK, settlementMode, USDC_CONTRACT, USDC_ISSUER } from "./settlement.js";
import { spendableBalance } from "./wallet.js";

const OPERATIONS: OperationId[] = ["spot", "compare", "current", "holidays", "fees", "call"];

export function createApp() {
  const app = express();
  forwardAsyncErrors(app);
  app.disable("x-powered-by");
  // Public traffic reaches the API under /api (see vercel.json). Strip the prefix here too,
  // so routing works whether or not the platform rewrites the path. No route starts with /api.
  app.use((req, _res, next) => {
    if (req.url === "/api" || req.url.startsWith("/api/") || req.url.startsWith("/api?")) {
      req.url = req.url.slice(4) || "/";
      if (!req.url.startsWith("/")) req.url = `/${req.url}`;
    }
    next();
  });
  app.use(express.json({ limit: "256kb" }));
  const origins = allowedOrigins();
  app.use(
    cors({
      // Only listed browser origins get CORS headers. Server-to-server calls
      // carry no Origin and are unaffected; protected routes still need the owner.
      origin: (origin, callback) => callback(null, !origin || origins.includes(origin)),
      allowedHeaders: ["content-type", "authorization", "payment-signature", "accept"],
      exposedHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "X-RateLimit-Limit", "X-RateLimit-Remaining"],
    }),
  );

  // Catalogue reads see provider listings; refresh this instance's snapshot when it is stale.
  app.use((req, _res, next) => {
    if (req.path === "/mcp" || (req.path.startsWith("/v1/") && !req.path.startsWith("/v1/resources/") && !req.path.startsWith("/v1/auth/"))) {
      loadCatalogue().then(() => next(), next);
      return;
    }
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "lyra", x402: 2, network: NETWORK });
  });

  app.get("/v1/stats", (_req, res) => {
    res.json(catalogueStats());
  });

  app.get("/v1/catalogue", (req, res) => {
    const category = typeof req.query.category === "string" && isCategory(req.query.category) ? req.query.category : "";
    const access =
      req.query.access === "adapter" || req.query.access === "native" || req.query.access === "external"
        ? req.query.access
        : "";
    const result = listApis({
      q: typeof req.query.q === "string" ? req.query.q : "",
      category,
      access,
      limit: Number(req.query.limit ?? 24),
      offset: Number(req.query.offset ?? 0),
    });
    res.json(result);
  });

  app.get("/v1/catalogue/:slug", (req, res) => {
    const api = getApi(req.params.slug);
    if (!api) {
      res.status(404).json({ error: "Not in the catalogue." });
      return;
    }
    const provider = getProvider(api.providerId) ?? null;
    res.json({
      ...api,
      priceUsdc: formatUsdc(api.priceAtomic),
      operations: api.operations.map((operation) => ({ ...operation, priceUsdc: formatUsdc(operation.priceAtomic) })),
      provider,
    });
  });

  // Wallet sign-in (SEP-10). The browser asks for a challenge, the wallet signs it,
  // and the signed challenge is exchanged for an HttpOnly session cookie.
  app.get("/v1/auth/challenge", (req, res) => {
    const account = String(req.query.account ?? "").trim();
    try {
      res.set("cache-control", "no-store");
      res.json(buildChallenge(account, serviceOrigin(app.locals.origin)));
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.status).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
  });

  app.post("/v1/auth/session", async (req, res) => {
    const transaction = String(req.body?.transaction ?? "");
    if (!transaction) {
      res.status(400).json({ error: "transaction_required", message: "Send the signed challenge as transaction." });
      return;
    }
    try {
      const account = await verifyChallenge(transaction, serviceOrigin(app.locals.origin));
      const { token, expiresAt } = issueSession(account);
      res.set("Set-Cookie", sessionCookie(token, expiresAt - Math.floor(Date.now() / 1000)));
      res.json(sessionView(account));
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.status).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
  });

  app.get("/v1/auth/session", (req, res) => {
    res.set("cache-control", "no-store");
    const who = caller(req);
    res.json(sessionView(who.via === "wallet" ? who.account : null));
  });

  app.delete("/v1/auth/session", (_req, res) => {
    res.set("Set-Cookie", clearedSessionCookie());
    res.json({ account: null, owner: false });
  });

  app.get("/v1/providers", (_req, res) => {
    res.json({ providers: listProviders() });
  });

  app.get("/v1/wallet", async (_req, res) => {
    res.json(await walletView());
  });

  app.get("/v1/policy", async (_req, res) => {
    res.json(await walletView());
  });

  app.put("/v1/policy", requireOwner, async (req, res) => {
    try {
      await (await store()).updatePolicy((policy) => applyPolicy(policy, req.body ?? {}));
      res.json(await walletView());
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid policy." });
    }
  });

  app.get("/v1/receipts", async (_req, res) => {
    const receipts = await (await store()).receipts(200);
    res.json({ receipts });
  });

  app.get("/v1/receipts/:id", async (req, res) => {
    const receipt = await (await store()).receipt(req.params.id);
    if (!receipt) {
      res.status(404).json({ error: "Receipt not found." });
      return;
    }
    res.json(receipt);
  });

  // LYRA's own facilitator, when it runs in-process. Verify is read-only and public;
  // settle submits a fee-sponsored transaction, so only the owner may call it.
  const facilitatorOr404 = (res: express.Response) => {
    const facilitator = localFacilitator();
    if (!facilitator) res.status(404).json({ error: "LYRA settles through an external facilitator." });
    return facilitator;
  };

  app.get("/v1/facilitator/supported", (_req, res) => {
    const facilitator = facilitatorOr404(res);
    if (facilitator) res.json(facilitator.getSupported());
  });

  app.post("/v1/facilitator/verify", async (req, res) => {
    const facilitator = facilitatorOr404(res);
    if (!facilitator) return;
    const payload = req.body?.paymentPayload as PaymentPayload | undefined;
    const requirements = req.body?.paymentRequirements as PaymentRequirements | undefined;
    if (!payload || !requirements) {
      res.status(400).json({ isValid: false, invalidReason: "invalid_payload", invalidMessage: "paymentPayload and paymentRequirements are required." });
      return;
    }
    res.json(await facilitator.verify(payload, requirements));
  });

  app.post("/v1/facilitator/settle", requireOwner, async (req, res) => {
    const facilitator = facilitatorOr404(res);
    if (!facilitator) return;
    const payload = req.body?.paymentPayload as PaymentPayload | undefined;
    const requirements = req.body?.paymentRequirements as PaymentRequirements | undefined;
    if (!payload || !requirements) {
      res.status(400).json({ success: false, errorReason: "invalid_payload", transaction: "", network: NETWORK });
      return;
    }
    res.json(await facilitator.settle(payload, requirements));
  });

  registerResources(app);
  registerListingRoutes(app, requireWallet);

  /**
   * The owner spends freely within the policy. Any other signed-in wallet spends from its
   * daily demo allowance (see demo.ts), when the demo is on.
   */
  function requireSpender(req: Request, res: Response, next: NextFunction) {
    const who = caller(req);
    if (ownerUnconfigured() || who.owner || !who.account || who.via !== "wallet" || !demoLimits()) {
      requireOwner(req, res, next);
      return;
    }
    if (!sameSiteWrite(req)) {
      res.status(403).json({ error: "csrf", message: "Send this request as JSON from the LYRA site." });
      return;
    }
    res.locals.demoAccount = who.account;
    next();
  }

  /** Run a spending handler, inside the demo allowance when the caller is a demo wallet. */
  const spending = (handler: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response) => {
    const account = res.locals.demoAccount as string | undefined;
    return account ? demoCaller.run({ account }, () => handler(req, res)) : handler(req, res);
  };

  app.get("/v1/demo", async (req, res) => {
    res.set("cache-control", "no-store");
    const limits = demoLimits();
    const who = caller(req);
    const spent = limits && who.account && !who.owner ? await (await store()).demoSpent(who.account) : null;
    res.json({
      enabled: Boolean(limits),
      walletDailyUsdc: limits ? formatUsdc(limits.walletAtomic) : null,
      totalDailyUsdc: limits ? formatUsdc(limits.totalAtomic) : null,
      spentTodayUsdc: spent ? formatUsdc(spent.walletAtomic) : null,
      totalSpentTodayUsdc: spent ? formatUsdc(spent.totalAtomic) : null,
    });
  });

  app.post("/v1/agent/run", requireSpender, spending(async (req, res) => {
    const instruction = String(req.body?.instruction ?? "");
    if (!instruction.trim()) {
      res.status(400).json({ error: "instruction is required" });
      return;
    }
    const origin = serviceOrigin(app.locals.origin);
    const stream = req.header("accept")?.includes("application/x-ndjson");
    if (stream) {
      res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
      res.setHeader("cache-control", "no-cache");
      for await (const event of runAgent(instruction, origin)) {
        res.write(`${JSON.stringify(event)}\n`);
      }
      res.end();
      return;
    }
    const events = [];
    let result = null;
    for await (const event of runAgent(instruction, origin)) {
      events.push(event);
      if (event.type === "done") result = event.result;
    }
    res.json({ events, result });
  }));

  app.post("/v1/execute", requireSpender, spending(async (req, res) => {
    const slug = String(req.body?.slug ?? "");
    const operation = String(req.body?.operation ?? "") as OperationId;
    const params = (req.body?.params ?? {}) as Record<string, unknown>;
    const api = getApi(slug);
    if (!api || !OPERATIONS.includes(operation)) {
      res.status(400).json({ error: "Unknown API or operation." });
      return;
    }
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(params)) clean[key] = String(value);
    const origin = serviceOrigin(app.locals.origin);
    // confirmed: the owner approves a price above the confirmation line. A demo wallet cannot:
    // executePaid ignores it inside the demo allowance.
    const paid = await executePaid({ origin, api, operation, params: clean, confirmed: req.body?.confirmed === true });
    res.status(paid.status === "completed" ? 200 : 402).json(paid);
  }));

  app.post("/mcp", requireOwner, async (req, res) => {
    const origin = serviceOrigin(app.locals.origin);
    res.json(await handleMcp(req.body ?? {}, origin));
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof ConfigError) {
      console.error(`LYRA misconfigured: ${error.message}`);
      if (!res.headersSent) res.status(503).json({ error: "server_misconfigured", message: error.message });
      return;
    }
    console.error(error);
    if (!res.headersSent) res.status(500).json({ error: "server_error", message: "Something went wrong." });
    else res.end();
  });

  return app;
}

/**
 * Express 4 does not catch rejected promises from async handlers; an unhandled
 * rejection would take the whole process down. Route every handler's rejection
 * to the error middleware instead.
 */
function forwardAsyncErrors(app: Express) {
  for (const method of ["get", "post", "put", "delete"] as const) {
    const original = app[method].bind(app) as (...args: unknown[]) => unknown;
    (app as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      // app.get("setting") with one argument reads a setting; leave it alone.
      if (args.length < 2) return original(...args);
      const [path, ...handlers] = args;
      return original(
        path,
        ...handlers.map((handler) =>
          typeof handler === "function" && handler.length < 4
            ? (req: Request, res: Response, next: NextFunction) => {
                try {
                  const result = handler(req, res, next);
                  if (result && typeof (result as Promise<unknown>).then === "function") {
                    (result as Promise<unknown>).catch(next);
                  }
                } catch (error) {
                  next(error);
                }
              }
            : handler,
        ),
      );
    };
  }
}

function sessionView(account: string | null) {
  const owner = ownerAddress();
  return { account, owner: Boolean(account && account === owner), ownerConfigured: Boolean(owner) };
}

async function walletView() {
  const balance = await spendableBalance();
  const state = await (await store()).account();
  return viewWallet(state, balance);
}

function viewWallet(state: AccountState, balanceAtomic: string | null | undefined) {
  const remaining = subAtomic(state.policy.dailyBudgetAtomic, state.spentTodayAtomic);
  const balance = balanceAtomic ?? "0";
  return {
    accountId: payerPublicKey(),
    merchantId: payToAddress(),
    network: NETWORK,
    asset: "USDC",
    assetContract: USDC_CONTRACT,
    issuer: USDC_ISSUER,
    decimals: STELLAR.decimals,
    settlementMode: settlementMode(),
    hasUsdc: balanceAtomic !== null,
    balanceKnown: balanceAtomic !== undefined,
    balanceAtomic: balance,
    balanceUsdc: formatUsdc(balance),
    spentTodayAtomic: state.spentTodayAtomic,
    spentTodayUsdc: formatUsdc(state.spentTodayAtomic),
    spentDate: state.spentDate,
    remainingBudgetAtomic: remaining,
    remainingBudgetUsdc: formatUsdc(remaining),
    policy: {
      dailyBudgetUsdc: formatUsdc(state.policy.dailyBudgetAtomic),
      maxPerRequestUsdc: formatUsdc(state.policy.maxPerRequestAtomic),
      confirmationLineUsdc: formatUsdc(state.policy.confirmationLineAtomic),
      autonomousCategories: state.policy.autonomousCategories,
      paused: state.policy.paused,
    },
  };
}

const app = createApp();
export default app;

export function start(port = Number(process.env.PORT ?? 4020)): Promise<Server> {
  const app = createApp();
  return new Promise((resolve) => {
    const server = app.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const actual = typeof address === "object" && address ? address.port : port;
      app.locals.origin = `http://127.0.0.1:${actual}`;
      resolve(server);
    });
  });
}
