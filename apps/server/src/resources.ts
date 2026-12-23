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

/**
 * Payments in flight, keyed by a hash of the PAYMENT-SIGNATURE header. A second
 * request carrying the same payment is refused before the upstream runs.
 * Per-instance for now; it moves to the database with the ledger.
 */
const inFlight = new Map<string, number>();

function hold(key: string, seconds: number): boolean {
  const now = Date.now();
  for (const [held, until] of inFlight) if (until < now) inFlight.delete(held);
  if (inFlight.has(key)) return false;
  inFlight.set(key, now + seconds * 1000);
  return true;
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
  if (!api || api.access === "indexed" || !operation) {
    res.status(404).json({ error: "This API is not executable." });
    return;
  }

  const server = await resourceServer();
  const origin = serviceOrigin(app.locals.origin);
  const resource = {
    url: `${origin}${req.originalUrl}`,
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
  if (!hold(key, requirements.maxTimeoutSeconds)) {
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
    res.set("PAYMENT-RESPONSE", encodePaymentResponseHeader(settlement));
    res.json({ data, settlement });
  } finally {
    inFlight.delete(key);
  }
}
