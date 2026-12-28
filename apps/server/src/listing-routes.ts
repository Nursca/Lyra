import type { Express, Request, RequestHandler, Response } from "express";
import type { Caller } from "./auth.js";
import { loadCatalogue } from "./catalogue.js";
import { apis as firstParty } from "./catalogue.data.js";
import {
  ListingError,
  MAX_LISTINGS_PER_ACCOUNT,
  listingView,
  probeEndpoint,
  readListingInput,
  slugify,
} from "./listings.js";
import { store } from "./store.js";
import type { Listing } from "./types.js";

/**
 * Provider onboarding routes. Every route needs a signed-in wallet, and a provider
 * only ever sees or changes the listings its own wallet created.
 *
 *   GET    /v1/provider/listings              the caller's listings
 *   POST   /v1/provider/listings/check        verify an endpoint without listing it
 *   POST   /v1/provider/listings              verify and list
 *   POST   /v1/provider/listings/:slug/verify re-check terms (after a price change)
 *   PATCH  /v1/provider/listings/:slug        { status: "active" | "paused" }
 *   DELETE /v1/provider/listings/:slug
 */

const PROBES_PER_MINUTE = 10;
const probes = new Map<string, number[]>();

/** Each check calls a third-party server; keep one wallet from using LYRA to hammer one. */
function takeProbe(account: string): boolean {
  const now = Date.now();
  const recent = (probes.get(account) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= PROBES_PER_MINUTE) {
    probes.set(account, recent);
    return false;
  }
  recent.push(now);
  probes.set(account, recent);
  return true;
}

function account(res: Response): string {
  return (res.locals.caller as Caller).account!;
}

function fail(res: Response, error: unknown) {
  if (error instanceof ListingError) {
    res.status(error.status).json({ error: "listing_rejected", message: error.message, ...error.detail });
    return;
  }
  throw error;
}

async function owned(req: Request, res: Response): Promise<Listing | null> {
  const listing = (await (await store()).listings()).find((item) => item.slug === req.params.slug);
  if (!listing || listing.ownerAccount !== account(res)) {
    res.status(404).json({ error: "not_found", message: "No listing with that name belongs to this wallet." });
    return null;
  }
  return listing;
}

export function registerListingRoutes(app: Express, requireWallet: RequestHandler) {
  app.get("/v1/provider/listings", requireWallet, async (_req, res) => {
    const mine = (await (await store()).listings()).filter((item) => item.ownerAccount === account(res));
    res.json({ account: account(res), listings: mine.map(listingView), limit: MAX_LISTINGS_PER_ACCOUNT });
  });

  app.post("/v1/provider/listings/check", requireWallet, async (req, res) => {
    if (!takeProbe(account(res))) {
      res.status(429).json({ error: "rate_limited", message: `At most ${PROBES_PER_MINUTE} checks a minute. Try again shortly.` });
      return;
    }
    try {
      const input = readListingInput(req.body);
      res.json({ ok: true, input, terms: await probeEndpoint(input, account(res)) });
    } catch (error) {
      fail(res, error);
    }
  });

  app.post("/v1/provider/listings", requireWallet, async (req, res) => {
    const owner = account(res);
    if (!takeProbe(owner)) {
      res.status(429).json({ error: "rate_limited", message: `At most ${PROBES_PER_MINUTE} checks a minute. Try again shortly.` });
      return;
    }
    try {
      const input = readListingInput(req.body);
      const ledger = await store();
      const existing = await ledger.listings();
      if (existing.filter((item) => item.ownerAccount === owner).length >= MAX_LISTINGS_PER_ACCOUNT) {
        throw new ListingError(409, `A wallet can list at most ${MAX_LISTINGS_PER_ACCOUNT} APIs.`);
      }
      if (existing.some((item) => item.ownerAccount === owner && item.url === input.url)) {
        throw new ListingError(409, "You have already listed this endpoint.");
      }
      const terms = await probeEndpoint(input, owner);

      const now = new Date().toISOString();
      const taken = new Set([...firstParty.map((api) => api.slug), ...existing.map((item) => item.slug)]);
      const base = slugify(input.name);
      let slug = base;
      for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
      const listing: Listing = {
        slug,
        ownerAccount: owner,
        ...input,
        priceAtomic: terms.priceAtomic,
        payTo: terms.payTo,
        latencyMs: terms.latencyMs,
        status: "active",
        createdAt: now,
        updatedAt: now,
        verifiedAt: now,
      };
      if (!(await ledger.insertListing(listing))) throw new ListingError(409, "That name was just taken. Try again.");
      await loadCatalogue(true);
      res.status(201).json({ listing: listingView(listing), terms });
    } catch (error) {
      fail(res, error);
    }
  });

  app.post("/v1/provider/listings/:slug/verify", requireWallet, async (req, res) => {
    const listing = await owned(req, res);
    if (!listing) return;
    if (!takeProbe(listing.ownerAccount)) {
      res.status(429).json({ error: "rate_limited", message: `At most ${PROBES_PER_MINUTE} checks a minute. Try again shortly.` });
      return;
    }
    try {
      const terms = await probeEndpoint(listing, listing.ownerAccount);
      const now = new Date().toISOString();
      const next: Listing = { ...listing, priceAtomic: terms.priceAtomic, payTo: terms.payTo, latencyMs: terms.latencyMs, verifiedAt: now, updatedAt: now };
      await (await store()).updateListing(next);
      await loadCatalogue(true);
      res.json({ listing: listingView(next), terms });
    } catch (error) {
      fail(res, error);
    }
  });

  app.patch("/v1/provider/listings/:slug", requireWallet, async (req, res) => {
    const listing = await owned(req, res);
    if (!listing) return;
    const status = req.body?.status;
    if (status !== "active" && status !== "paused") {
      res.status(400).json({ error: "invalid_status", message: 'status must be "active" or "paused".' });
      return;
    }
    const next: Listing = { ...listing, status, updatedAt: new Date().toISOString() };
    await (await store()).updateListing(next);
    await loadCatalogue(true);
    res.json({ listing: listingView(next) });
  });

  app.delete("/v1/provider/listings/:slug", requireWallet, async (req, res) => {
    const listing = await owned(req, res);
    if (!listing) return;
    await (await store()).deleteListing(listing.slug);
    await loadCatalogue(true);
    res.json({ deleted: listing.slug });
  });
}
