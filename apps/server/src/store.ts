import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Category, LedgerState, Listing, Policy, Receipt } from "./types.js";
import { addAtomic, subAtomic, todayUtc } from "./stellar.js";
import { adoptLegacyDevKeys, ConfigError } from "./keys.js";
import { isProduction } from "./config.js";

/**
 * Durable state for the agent account.
 *
 * Every operation that checks and then changes money state is atomic: two
 * requests (or two server instances) can never both pass the same check.
 *
 * PostgresStore is used whenever DATABASE_URL is set, and is required in
 * production. FileStore keeps the same contract in one process for local
 * development and tests.
 */

/** A spending-policy or funds refusal. */
export type Denial = { invalidReason: string; invalidMessage: string };

/** What the policy check sees: today's spend and the amount already held by in-flight payments. */
export type AccountState = {
  policy: Policy;
  spentDate: string;
  spentTodayAtomic: string;
  reservedAtomic: string;
  /** Simulated settlement only. */
  simulatedBalanceAtomic: string;
};

export type SimulatedCheck = { nonceUsed: boolean; balanceAtomic: string };

export interface Store {
  readonly kind: "postgres" | "file";
  account(): Promise<AccountState>;
  /** Apply `change` to the policy under the account lock. A throw leaves it unchanged. */
  updatePolicy(change: (policy: Policy) => void): Promise<Policy>;
  /** Run `check` and, if it passes, hold `amountAtomic` under `id`, all atomically. */
  reserve(input: { id: string; amountAtomic: string; expiresAt: number; check: (state: AccountState) => Denial | null }): Promise<Denial | null>;
  release(id: string): Promise<void>;
  /** Count a settled payment against today's budget and keep its receipt. */
  recordSettlement(receipt: Receipt): Promise<void>;
  receipts(limit: number): Promise<Receipt[]>;
  receipt(id: string): Promise<Receipt | null>;
  /** Claim a payment header for the duration of one request. False if another request holds it. */
  holdPayment(key: string, seconds: number): Promise<boolean>;
  releasePayment(key: string): Promise<void>;
  /**
   * Charge a demo wallet's daily allowance, atomically against both the wallet's cap and the
   * total demo cap for the UTC day. Returns the reason when it does not fit, null when charged.
   */
  claimDemo(input: { account: string; amountAtomic: string; walletAtomic: string; totalAtomic: string }): Promise<string | null>;
  /** Give back a demo charge whose payment did not complete. */
  refundDemo(account: string, amountAtomic: string): Promise<void>;
  /** A demo wallet's spend today and the total demo spend today, in atomic units. */
  demoSpent(account: string): Promise<{ walletAtomic: string; totalAtomic: string }>;
  /** Remember for good that the payment with this key settled. */
  recordSettledPayment(key: string): Promise<void>;
  /** Whether the payment with this key has already settled. */
  paymentSettled(key: string): Promise<boolean>;
  /** Every provider listing, newest first. Listings are shared by the whole marketplace, not one agent account. */
  listings(): Promise<Listing[]>;
  /** Add a listing. False if the slug is taken. */
  insertListing(listing: Listing): Promise<boolean>;
  /** Replace a listing that exists. */
  updateListing(listing: Listing): Promise<void>;
  deleteListing(slug: string): Promise<void>;
  /** Simulated facilitator: read nonce and balance. */
  simulatedState(nonce: string): Promise<SimulatedCheck>;
  /** Simulated facilitator: run `check`, then mark the nonce used and debit, atomically. */
  simulatedSettle<T>(nonce: string, amountAtomic: string, check: (state: SimulatedCheck) => T | null): Promise<T | null>;
}

const defaultCategories: Category[] = ["finance", "weather", "research", "data", "developer"];

export function defaultPolicy(): Policy {
  return {
    dailyBudgetAtomic: "50000000",
    maxPerRequestAtomic: "500000",
    confirmationLineAtomic: "200000",
    autonomousCategories: defaultCategories,
    paused: false,
  };
}

export const DEFAULT_SIMULATED_BALANCE = "250000000";

let instance: Store | null = null;

export async function store(): Promise<Store> {
  if (instance) return instance;
  const url = databaseUrl();
  if (url) {
    const { PostgresStore } = await import("./store-postgres.js");
    instance = new PostgresStore({ connectionString: url, schema: process.env.LYRA_DB_SCHEMA?.trim() || undefined });
  } else if (isProduction()) {
    throw new ConfigError("DATABASE_URL is not set. Production needs Postgres for the ledger.");
  } else {
    instance = new FileStore();
  }
  return instance;
}

function databaseUrl(): string | null {
  if (process.env.LYRA_STORE === "file") return null;
  return process.env.DATABASE_URL?.trim() || null;
}

/** For tests: use a specific store. */
export function setStore(next: Store | null) {
  instance = next;
}

/* ------------------------------------------------------------------ */
/* File store: one JSON file, one process. Local development and tests. */

export function dataDir(): string {
  return (
    process.env.LYRA_DATA_DIR ??
    (process.env.VERCEL
      ? path.join("/tmp", "lyra")
      : path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data"))
  );
}

type Legacy = { payerSecret?: string; payerPublic?: string; merchantPublic?: string };

export class FileStore implements Store {
  readonly kind = "file" as const;
  private memory: LedgerState | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private held = new Map<string, number>();

  private file() {
    return path.join(dataDir(), "ledger.json");
  }

  private load(): LedgerState {
    if (this.memory) return this.memory;
    try {
      const parsed = JSON.parse(readFileSync(this.file(), "utf8")) as LedgerState & Legacy;
      const { payerSecret, payerPublic: _payer, merchantPublic, ...rest } = parsed;
      // Older ledgers stored the payer secret inline. Move it out and drop it.
      if (payerSecret && merchantPublic) adoptLegacyDevKeys({ payerSecret, payTo: merchantPublic });
      this.memory = { ...rest, pending: rest.pending ?? {} };
      if (payerSecret) this.persist(this.memory);
    } catch {
      this.memory = {
        balanceAtomic: DEFAULT_SIMULATED_BALANCE,
        spentTodayAtomic: "0",
        spentDate: todayUtc(),
        policy: defaultPolicy(),
        nonces: [],
        pending: {},
        receipts: [],
      };
      this.persist(this.memory);
    }
    return this.memory;
  }

  private persist(state: LedgerState) {
    const file = this.file();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state, null, 2));
  }

  /** Serialize every operation in this process: the file store's equivalent of a row lock. */
  private locked<T>(fn: (state: LedgerState) => T): Promise<T> {
    const run = this.chain.then(() => {
      const state = this.load();
      if (state.spentDate !== todayUtc()) {
        state.spentDate = todayUtc();
        state.spentTodayAtomic = "0";
      }
      const now = Math.floor(Date.now() / 1000);
      for (const [id, held] of Object.entries(state.pending)) if (held.expiresAt < now) delete state.pending[id];
      const result = fn(state);
      this.persist(state);
      return result;
    });
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private view(state: LedgerState): AccountState {
    let reserved = 0n;
    for (const held of Object.values(state.pending)) reserved += BigInt(held.amountAtomic);
    return {
      policy: structuredClone(state.policy),
      spentDate: state.spentDate,
      spentTodayAtomic: state.spentTodayAtomic,
      reservedAtomic: reserved.toString(),
      simulatedBalanceAtomic: state.balanceAtomic,
    };
  }

  account() {
    return this.locked((state) => this.view(state));
  }

  updatePolicy(change: (policy: Policy) => void) {
    return this.locked((state) => {
      const next = structuredClone(state.policy);
      change(next);
      state.policy = next;
      return structuredClone(next);
    });
  }

  reserve(input: { id: string; amountAtomic: string; expiresAt: number; check: (state: AccountState) => Denial | null }) {
    return this.locked((state) => {
      const denial = input.check(this.view(state));
      if (!denial) state.pending[input.id] = { amountAtomic: input.amountAtomic, expiresAt: input.expiresAt };
      return denial;
    });
  }

  async release(id: string) {
    await this.locked((state) => {
      delete state.pending[id];
    });
  }

  async recordSettlement(receipt: Receipt) {
    await this.locked((state) => {
      state.spentTodayAtomic = addAtomic(state.spentTodayAtomic, receipt.amountAtomic);
      state.receipts.unshift(receipt);
      if (state.receipts.length > 200) state.receipts.length = 200;
    });
  }

  receipts(limit: number) {
    return this.locked((state) => structuredClone(state.receipts.slice(0, limit)));
  }

  receipt(id: string) {
    return this.locked((state) => structuredClone(state.receipts.find((item) => item.id === id) ?? null));
  }

  async holdPayment(key: string, seconds: number) {
    const now = Date.now();
    for (const [held, until] of this.held) if (until < now) this.held.delete(held);
    if (this.held.has(key)) return false;
    this.held.set(key, now + seconds * 1000);
    return true;
  }

  async releasePayment(key: string) {
    this.held.delete(key);
  }

  claimDemo(input: { account: string; amountAtomic: string; walletAtomic: string; totalAtomic: string }) {
    return this.locked((state) => {
      const day = demoDay(state);
      const wallet = BigInt(day.wallets[input.account] ?? "0");
      const total = Object.values(day.wallets).reduce((sum, value) => sum + BigInt(value), 0n);
      const amount = BigInt(input.amountAtomic);
      if (wallet + amount > BigInt(input.walletAtomic)) return "wallet";
      if (total + amount > BigInt(input.totalAtomic)) return "total";
      day.wallets[input.account] = (wallet + amount).toString();
      return null;
    });
  }

  async refundDemo(account: string, amountAtomic: string) {
    await this.locked((state) => {
      const day = demoDay(state);
      const next = BigInt(day.wallets[account] ?? "0") - BigInt(amountAtomic);
      day.wallets[account] = (next > 0n ? next : 0n).toString();
    });
  }

  demoSpent(account: string) {
    return this.locked((state) => {
      const day = demoDay(state);
      const total = Object.values(day.wallets).reduce((sum, value) => sum + BigInt(value), 0n);
      return { walletAtomic: day.wallets[account] ?? "0", totalAtomic: total.toString() };
    });
  }

  async recordSettledPayment(key: string) {
    await this.locked((state) => {
      state.settledPayments ??= [];
      if (!state.settledPayments.includes(key)) state.settledPayments.push(key);
      // A payment can only settle inside its own short timeout; old keys are kept as far back as this cap.
      if (state.settledPayments.length > 20000) state.settledPayments.splice(0, state.settledPayments.length - 20000);
    });
  }

  paymentSettled(key: string) {
    return this.locked((state) => (state.settledPayments ?? []).includes(key));
  }

  listings() {
    return this.locked((state) => structuredClone(state.listings ?? []));
  }

  insertListing(listing: Listing) {
    return this.locked((state) => {
      state.listings ??= [];
      if (state.listings.some((item) => item.slug === listing.slug)) return false;
      state.listings.unshift(structuredClone(listing));
      return true;
    });
  }

  async updateListing(listing: Listing) {
    await this.locked((state) => {
      const index = (state.listings ?? []).findIndex((item) => item.slug === listing.slug);
      if (index >= 0) state.listings![index] = structuredClone(listing);
    });
  }

  async deleteListing(slug: string) {
    await this.locked((state) => {
      state.listings = (state.listings ?? []).filter((item) => item.slug !== slug);
    });
  }

  simulatedState(nonce: string) {
    return this.locked((state) => ({ nonceUsed: state.nonces.includes(nonce), balanceAtomic: state.balanceAtomic }));
  }

  simulatedSettle<T>(nonce: string, amountAtomic: string, check: (state: SimulatedCheck) => T | null) {
    return this.locked((state) => {
      const refusal = check({ nonceUsed: state.nonces.includes(nonce), balanceAtomic: state.balanceAtomic });
      if (refusal) return refusal;
      state.balanceAtomic = subAtomic(state.balanceAtomic, amountAtomic);
      state.nonces.push(nonce);
      if (state.nonces.length > 5000) state.nonces.splice(0, state.nonces.length - 5000);
      return null;
    });
  }
}

/** Today's demo spend in the file ledger; a new UTC day starts empty. */
function demoDay(state: LedgerState): { date: string; wallets: Record<string, string> } {
  if (!state.demo || state.demo.date !== todayUtc()) state.demo = { date: todayUtc(), wallets: {} };
  return state.demo;
}
