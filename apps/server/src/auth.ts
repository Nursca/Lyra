import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { Keypair, Networks, StrKey, WebAuth } from "@stellar/stellar-sdk";
import { ConfigError, isProduction, ownerAddress, ownerToken } from "./config.js";
import { dataDir, store } from "./store.js";

/**
 * Who is calling.
 *
 * People sign in with a Stellar wallet: the server hands out a SEP-10 challenge
 * transaction, the wallet signs it, and the server answers with an HttpOnly
 * session cookie naming the wallet's account. Any wallet may sign in. Only the
 * wallet in LYRA_OWNER_ADDRESS may spend from the agent account or change its policy.
 *
 * Machines (MCP clients, scripts) cannot run a browser wallet, so the owner may
 * also present `Authorization: Bearer <LYRA_OWNER_TOKEN>`.
 */

export const SESSION_COOKIE = "lyra_session";
const SESSION_SECONDS = 12 * 60 * 60;
const CHALLENGE_SECONDS = 300;
const NETWORK_PASSPHRASE = Networks.TESTNET;

export type Caller = { account: string | null; owner: boolean; via: "wallet" | "token" | "open" | null };

let devSecret: string | null = null;
let warnedOpen = false;

function sessionSecret(): string {
  const value = process.env.LYRA_SESSION_SECRET?.trim();
  if (value) {
    if (value.length < 32) throw new ConfigError("LYRA_SESSION_SECRET must be at least 32 characters.");
    return value;
  }
  if (isProduction()) throw new ConfigError("LYRA_SESSION_SECRET is not set.");
  if (devSecret) return devSecret;
  const file = path.join(dataDir(), "dev-session-secret");
  try {
    devSecret = readFileSync(file, "utf8").trim();
    if (devSecret.length >= 32) return devSecret;
  } catch {
    // create below
  }
  devSecret = randomBytes(32).toString("base64url");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, devSecret, { mode: 0o600 });
  return devSecret;
}

/** The key that signs SEP-10 challenges. Derived from the session secret, so it needs no setting of its own and holds no funds. */
export function webAuthKeypair(): Keypair {
  const seed = createHash("sha256").update(`lyra-sep10:${sessionSecret()}`).digest();
  return Keypair.fromRawEd25519Seed(seed);
}

/** The domain named in challenges: the host the API is served from. */
export function webAuthDomain(origin: string): string {
  return new URL(origin).host;
}

export function buildChallenge(account: string, origin: string): { transaction: string; networkPassphrase: string } {
  if (!StrKey.isValidEd25519PublicKey(account)) throw new AuthError(400, "invalid_account", "account must be a Stellar public key (G...).");
  const domain = webAuthDomain(origin);
  const transaction = WebAuth.buildChallengeTx(webAuthKeypair(), account, domain, CHALLENGE_SECONDS, NETWORK_PASSPHRASE, domain);
  return { transaction, networkPassphrase: NETWORK_PASSPHRASE };
}

export class AuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Check a signed challenge and return the account that signed it. A challenge is accepted once. */
export async function verifyChallenge(signed: string, origin: string): Promise<string> {
  const domain = webAuthDomain(origin);
  const server = webAuthKeypair().publicKey();
  let account: string;
  try {
    // Checks our signature, the time bounds, the home and web-auth domains and the operation layout.
    ({ clientAccountID: account } = WebAuth.readChallengeTx(signed, server, NETWORK_PASSPHRASE, domain, domain));
    // The wallet's own key must have signed. Works for accounts that are not yet funded on the network.
    WebAuth.verifyChallengeTxSigners(signed, server, NETWORK_PASSPHRASE, [account], domain, domain);
  } catch (error) {
    const message = error instanceof Error ? error.message : "challenge did not verify";
    throw new AuthError(401, "invalid_challenge", message);
  }
  const key = `sep10:${createHash("sha256").update(signed).digest("hex")}`;
  // Held past the challenge's own expiry, so the same signed challenge cannot open a second session.
  if (!(await (await store()).holdPayment(key, CHALLENGE_SECONDS + 60))) {
    throw new AuthError(401, "challenge_used", "This challenge has already been used. Ask for a new one.");
  }
  return account;
}

export function issueSession(account: string, now = Date.now()): { token: string; expiresAt: number } {
  const expiresAt = Math.floor(now / 1000) + SESSION_SECONDS;
  const body = Buffer.from(JSON.stringify({ sub: account, exp: expiresAt })).toString("base64url");
  return { token: `v1.${body}.${sign(body)}`, expiresAt };
}

export function readSession(token: string | undefined, now = Date.now()): string | null {
  if (!token) return null;
  const [version, body, mac] = token.split(".");
  if (version !== "v1" || !body || !mac) return null;
  if (!safeEqual(mac, sign(body))) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { sub?: unknown; exp?: unknown };
    if (typeof claims.sub !== "string" || !StrKey.isValidEd25519PublicKey(claims.sub)) return null;
    if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return null;
    return claims.sub;
  } catch {
    return null;
  }
}

function sign(body: string): string {
  return createHmac("sha256", `lyra-session:${sessionSecret()}`).update(body).digest("base64url");
}

export function sessionCookie(token: string, maxAgeSeconds: number): string {
  const parts = [`${SESSION_COOKIE}=${token}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSeconds}`];
  if (isProduction()) parts.push("Secure");
  return parts.join("; ");
}

export function clearedSessionCookie(): string {
  return sessionCookie("", 0);
}

function cookie(req: Request, name: string): string | undefined {
  const header = req.header("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

function bearer(req: Request): string | null {
  const match = /^Bearer\s+(.+)$/i.exec(req.header("authorization") ?? "");
  return match ? match[1].trim() : null;
}

/** Resolve the caller from the machine token or the session cookie. Never throws for a bad credential: it is simply absent. */
export function caller(req: Request): Caller {
  const token = ownerToken();
  const presented = bearer(req);
  if (token && presented && safeEqual(presented, token)) return { account: ownerAddress(), owner: true, via: "token" };
  const raw = cookie(req, SESSION_COOKIE);
  const account = raw ? readSessionSafely(raw) : null;
  if (account) return { account, owner: account === ownerAddress(), via: "wallet" };
  return { account: null, owner: false, via: null };
}

function readSessionSafely(raw: string): string | null {
  try {
    return readSession(raw);
  } catch (error) {
    // A missing session secret in production: treat as signed out; auth routes report the setting.
    if (error instanceof ConfigError) return null;
    throw error;
  }
}

/** True when neither an owner wallet nor a machine token is configured. */
export function ownerUnconfigured(): boolean {
  return !ownerAddress() && !ownerToken();
}

/**
 * Anything that spends from the agent account or changes its policy.
 *
 * Production with no owner configured refuses every call. Local development
 * with no owner configured allows them (the dev server binds to 127.0.0.1 only).
 */
export function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (ownerUnconfigured()) {
    if (isProduction()) {
      res.status(503).json({ error: "owner_auth_unconfigured", message: "Set LYRA_OWNER_ADDRESS (or LYRA_OWNER_TOKEN) on the server." });
      return;
    }
    if (!warnedOpen) {
      warnedOpen = true;
      console.warn("No LYRA_OWNER_ADDRESS or LYRA_OWNER_TOKEN: owner-only routes are open (development only).");
    }
    res.locals.caller = { account: null, owner: true, via: "open" } satisfies Caller;
    next();
    return;
  }
  const who = caller(req);
  if (who.owner) {
    if (who.via === "wallet" && !sameSiteWrite(req)) {
      res.status(403).json({ error: "csrf", message: "Send this request as JSON from the LYRA site." });
      return;
    }
    res.locals.caller = who;
    next();
    return;
  }
  if (who.account) {
    res.status(403).json({ error: "not_owner", message: "This wallet is signed in, but it is not the account owner." });
    return;
  }
  res.set("WWW-Authenticate", 'Bearer realm="lyra"');
  res.status(401).json({ error: "unauthorized", message: "Sign in with the owner's wallet to spend or change the policy." });
}

/** Any signed-in wallet. */
export function requireWallet(req: Request, res: Response, next: NextFunction) {
  const who = caller(req);
  if (!who.account) {
    res.status(401).json({ error: "unauthorized", message: "Sign in with a Stellar wallet first." });
    return;
  }
  if (who.via === "wallet" && !sameSiteWrite(req)) {
    res.status(403).json({ error: "csrf", message: "Send this request as JSON from the LYRA site." });
    return;
  }
  res.locals.caller = who;
  next();
}

/**
 * Cookie-authenticated POSTs must be JSON. A cross-site page cannot send a JSON
 * body without a CORS preflight, which the allowlist refuses; SameSite=Lax already
 * keeps the cookie off cross-site POSTs in current browsers. This is the second lock.
 */
export function sameSiteWrite(req: Request): boolean {
  // A cross-site form can only GET or POST; DELETE, PUT and PATCH need a preflight the
  // allowlist refuses. POST is the one write that must prove it is JSON.
  if (req.method !== "POST") return true;
  return (req.header("content-type") ?? "").toLowerCase().startsWith("application/json");
}

function safeEqual(a: string, b: string): boolean {
  // Hash both sides so the comparison is constant-time regardless of length.
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}
