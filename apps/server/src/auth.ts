import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { isProduction, ownerToken } from "./config.js";

let warned = false;

/**
 * Owner authentication for anything that spends from the account or changes
 * its policy. The owner presents `Authorization: Bearer <LYRA_OWNER_TOKEN>`.
 *
 * Without a configured token, production refuses every protected call, and
 * local development allows them (the dev server binds to 127.0.0.1 only).
 */
export function requireOwner(req: Request, res: Response, next: NextFunction) {
  const expected = ownerToken();
  if (!expected) {
    if (isProduction()) {
      res.status(503).json({ error: "owner_auth_unconfigured", message: "LYRA_OWNER_TOKEN is not set on the server." });
      return;
    }
    if (!warned) {
      warned = true;
      console.warn("LYRA_OWNER_TOKEN is not set: owner-only routes are open (development only).");
    }
    next();
    return;
  }
  const header = req.header("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match || !tokensEqual(match[1].trim(), expected)) {
    res.set("WWW-Authenticate", 'Bearer realm="lyra"');
    res.status(401).json({ error: "unauthorized", message: "This action needs the account owner's key." });
    return;
  }
  next();
}

function tokensEqual(presented: string, expected: string): boolean {
  // Hash both sides so the comparison is constant-time regardless of length.
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
