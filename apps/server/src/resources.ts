import { createHash } from "node:crypto";
import type { Express, Request, Response } from "express";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { getApi } from "./catalogue.js";
import { payToAddress } from "./keys.js";
import { takeRate } from "./rates.js";
import { NETWORK, USDC_CONTRACT, resourceServer } from "./settlement.js";
import type { OperationId } from "./types.js";
import { ecbCompare, ecbSpot, feeSnapshot, meridianCompare, meridianSpot, nextHolidays, currentWeather, UpstreamError } from "./upstream.js";
import { serviceOrigin } from "./origin.js";
import { store } from "./store.js";

type Spec = {
  slug: string;
  operation: OperationId;
  path: string;
  run: (req: Request) => Promise<object>;
};

const specs: Spec[] = [
  { slug: "meridian-fx", operation: "spot", path: "/v1/resources/fx/spot", run: (req) => meridianSpot(code(req, "base"), code(req, "quote")) },
  { slug: "meridian-fx", operation: "compare", path: "/v1/resources/fx/compare", run: (req) => meridianCompare(code(req, "base"), code(req, "quote")) },
  { slug: "frankfurter-ecb", operation: "spot", path: "/v1/resources/ecb/spot", run: (req) => ecbSpot(code(req, "base"), code(req, "quote")) },
  { slug: "frankfurter-ecb", operation: "compare", path: "/v1/resources/ecb/compare", run: (req) => ecbCompare(code(req, "base"), code(req, "quote")) },
  { slug: "open-meteo", operation: "current", path: "/v1/resources/weather/current", run: (req) => currentWeather(text(req, "place")) },
  { slug: "nager-holidays", operation: "holidays", path: "/v1/resources/holidays", run: (req) => nextHolidays(text(req, "country")) },
  { slug: "lyra-fee-oracle", operation: "fees", path: "/v1/resources/fees", run: async () => feeSnapshot() },
];

function code(req: Request, key: string): string {
  const value = String(req.query[key] ?? "").toUpperCase();
  if (!/^[A-Z]{3}$/.test(value)) throw new UpstreamError(`${key} must be a 3-letter currency code.`);
  return value;
}

function text(req: Request, key: string): string {
  const value = String(req.query[key] ?? "").trim();
  if (!value) throw new UpstreamError(`${key} is required.`);
  return value.slice(0, 80);
}

export function registerResources(app: Express) {
  for (const spec of specs) {
    app.get(spec.path, (req, res) => gate(app, req, res, spec));
  }
}

function sameTerms(accepted: PaymentRequirements | undefined, expected: PaymentRequirements): string | null {
  if (!accepted) return "payment does not say which requirements it accepts";
  if (accepted.scheme !== expected.scheme) return "scheme mismatch";
  if (accepted.network !== expected.network) return "network mismatch";
  if (accepted.amount !== expected.amount) return "amount mismatch";
  if (accepted.asset !== expected.asset) return "asset mismatch";
  if (accepted.payTo !== expected.payTo) return "payTo mismatch";
  return null;
}

async function gate(app: Express, req: Request, res: Response, spec: Spec) {
  const api = getApi(spec.slug);
  const operation = api?.operations.find((item) => item.id === spec.operation);
  if (!api || api.access === "external" || !operation) {
    res.status(404).json({ error: "This API is not executable." });
    return;
  }

  const server = await resourceServer();
  const origin = serviceOrigin(app.locals.origin);
  const resource = {
    // req.url has any /api prefix stripped; origin already carries it on Vercel.
    url: `${origin}${req.url}`,
    description: operation.title,
    mimeType: "application/json",
    serviceName: api.name.slice(0, 32),
    tags: api.tags.slice(0, 5).map((tag) => tag.slice(0, 32)),
  };
  const [requirements] = await server.buildPaymentRequirements({
    scheme: "exact",
    network: NETWORK,
    payTo: payToAddress(),
    price: {
      amount: operation.priceAtomic,
      asset: USDC_CONTRACT,
      extra: { lyra: { slug: api.slug, operation: operation.id, category: api.category } },
    },
    maxTimeoutSeconds: 60,
  });

  const refuse = async (status: number, error: string, extra: Record<string, unknown> = {}) => {
    const required = await server.createPaymentRequiredResponse([requirements], resource, error);
    res.set("PAYMENT-REQUIRED", encodePaymentRequiredHeader(required));
    res.status(status).json({ ...required, ...extra });
  };

  const presented = req.header("payment-signature");
  if (!presented) {
    await refuse(402, "PAYMENT-SIGNATURE header is required");
    return;
  }

  let payload: PaymentPayload;
  try {
    payload = decodePaymentSignatureHeader(presented);
  } catch {
    res.status(400).json({ error: "PAYMENT-SIGNATURE is not a valid x402 payment payload." });
    return;
  }

  const mismatch = sameTerms(payload.accepted, requirements);
  if (mismatch) {
    await refuse(402, mismatch, { verify: { isValid: false, invalidReason: "invalid_payload", invalidMessage: mismatch } });
    return;
  }

  const key = createHash("sha256").update(presented).digest("hex");
  // One request per payment, across every server instance: a second request carrying the
  // same payment is refused before the upstream runs.
  const ledger = await store();
  // A payment that already settled is refused for good, not only while a request holds it.
  if (await ledger.paymentSettled(key)) {
    const message = "This payment has already been settled.";
    await refuse(402, message, { verify: { isValid: false, invalidReason: "replay", invalidMessage: message } });
    return;
  }
  if (!(await ledger.holdPayment(key, requirements.maxTimeoutSeconds))) {
    const message = "This payment is already in use by another request.";
    await refuse(402, message, { verify: { isValid: false, invalidReason: "replay", invalidMessage: message } });
    return;
  }

  try {
    const verified = await server.verifyPayment(payload, requirements);
    if (!verified.isValid) {
      await refuse(402, verified.invalidMessage ?? "Payment did not verify.", { verify: verified });
      return;
    }

    const rate = takeRate(api.slug);
    res.set("X-RateLimit-Limit", String(rate.limit));
    res.set("X-RateLimit-Remaining", String(rate.remaining));
    if (!rate.ok) {
      res.status(429).json({ error: "rate_limited", message: "Provider rate limit reached. Nothing was settled." });
      return;
    }

    // Run the upstream first and settle only if it succeeded: a failed call is never charged.
    let data: Record<string, unknown>;
    try {
      data = (await spec.run(req)) as Record<string, unknown>;
    } catch (error) {
      const message = error instanceof Error ? error.message : "upstream failed";
      res.status(502).json({ error: "upstream_error", message });
      return;
    }

    const settlement = await server.settlePayment(payload, requirements);
    if (!settlement.success) {
      res.status(402).json({ error: "settlement_failed", settlement });
      return;
    }
    // Recorded before the hold is released, so no second request can slip in between.
    await ledger.recordSettledPayment(key).catch((error) => console.error("Settled, but could not record the payment as settled", error));
    res.set("PAYMENT-RESPONSE", encodePaymentResponseHeader(settlement));
    res.json({ data, settlement });
  } finally {
    await ledger.releasePayment(key).catch((error) => console.error("Could not release payment hold", error));
  }
}
