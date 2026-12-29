import pg from "pg";
import { attachDatabasePool } from "@vercel/functions";
import type { Listing, Policy, Receipt } from "./types.js";
import { payerPublicKey } from "./keys.js";
import { todayUtc } from "./stellar.js";
import { DEFAULT_SIMULATED_BALANCE, defaultPolicy, type AccountState, type Denial, type SimulatedCheck, type Store } from "./store.js";

/**
 * Postgres-backed store (Neon via the Vercel Marketplace in production).
 *
 * One row per agent account holds the policy and today's spend. Anything that
 * checks and then changes money state runs in one transaction holding that row
 * with SELECT ... FOR UPDATE, so concurrent requests on any number of server
 * instances are serialized per account. Primary keys guard replays and in-flight
 * payment claims.
 *
 * Tables are created on first use (CREATE ... IF NOT EXISTS), so a fresh database
 * needs no separate migration step.
 */

type Queryable = Pick<pg.PoolClient, "query">;

export class PostgresStore implements Store {
  readonly kind = "postgres" as const;
  private readonly pool: pg.Pool;
  private readonly schema: string;
  private ready: Promise<void> | null = null;
  private readonly accountOverride?: string;

  constructor(options: { connectionString: string; schema?: string; accountId?: string; max?: number }) {
    this.schema = options.schema ?? "public";
    if (!/^[a-z_][a-z0-9_]*$/.test(this.schema)) throw new Error(`Invalid schema name: ${this.schema}`);
    this.accountOverride = options.accountId;
    this.pool = new pg.Pool({ connectionString: strictTls(options.connectionString), max: options.max ?? 5 });
    // Release idle connections before a Vercel Function instance suspends.
    attachDatabasePool(this.pool);
  }

  private get accountId() {
    return this.accountOverride ?? payerPublicKey();
  }

  private t(name: string) {
    return `"${this.schema}"."lyra_${name}"`;
  }

  async close() {
    await this.pool.end();
  }

  /** Create tables once per process. */
  private init(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        // Concurrent cold starts can race on CREATE ... IF NOT EXISTS; an advisory lock
        // held for the transaction serializes schema setup across instances.
        await this.pool.query(`
          BEGIN;
          SELECT pg_advisory_xact_lock(hashtext('lyra_schema_setup'));
          CREATE SCHEMA IF NOT EXISTS "${this.schema}";
          CREATE TABLE IF NOT EXISTS ${this.t("accounts")} (
            id text PRIMARY KEY,
            policy jsonb NOT NULL,
            spent_date date NOT NULL,
            spent_today_atomic numeric(39,0) NOT NULL DEFAULT 0,
            simulated_balance_atomic numeric(39,0) NOT NULL,
            updated_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS ${this.t("reservations")} (
            id text PRIMARY KEY,
            account_id text NOT NULL REFERENCES ${this.t("accounts")}(id),
            amount_atomic numeric(39,0) NOT NULL CHECK (amount_atomic > 0),
            expires_at timestamptz NOT NULL
          );
          CREATE INDEX IF NOT EXISTS lyra_reservations_account ON ${this.t("reservations")} (account_id, expires_at);
          CREATE TABLE IF NOT EXISTS ${this.t("receipts")} (
            id text PRIMARY KEY,
            account_id text NOT NULL REFERENCES ${this.t("accounts")}(id),
            created_at timestamptz NOT NULL,
            amount_atomic numeric(39,0) NOT NULL,
            transaction text NOT NULL DEFAULT '',
            data jsonb NOT NULL
          );
          CREATE INDEX IF NOT EXISTS lyra_receipts_recent ON ${this.t("receipts")} (account_id, created_at DESC);
          CREATE UNIQUE INDEX IF NOT EXISTS lyra_receipts_transaction ON ${this.t("receipts")} (transaction) WHERE transaction <> '';
          CREATE TABLE IF NOT EXISTS ${this.t("settled_nonces")} (
            nonce text PRIMARY KEY,
            settled_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS ${this.t("inflight")} (
            key text PRIMARY KEY,
            expires_at timestamptz NOT NULL
          );
          CREATE TABLE IF NOT EXISTS ${this.t("demo_spend")} (
            day date NOT NULL,
            account text NOT NULL,
            spent_atomic numeric NOT NULL DEFAULT 0,
            PRIMARY KEY (day, account)
          );
          CREATE TABLE IF NOT EXISTS ${this.t("settled_payments")} (
            key text PRIMARY KEY,
            settled_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS ${this.t("listings")} (
            slug text PRIMARY KEY,
            owner_account text NOT NULL,
            data jsonb NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS lyra_listings_owner ON ${this.t("listings")} (owner_account);
          COMMIT;
        `);
      })();
      this.ready.catch(() => {
        this.ready = null;
      });
    }
    return this.ready;
  }

  private ensured = new Set<string>();

  /** Create the account row on first use; once per process per account. */
  private async ensureAccount(db: Queryable) {
    if (this.ensured.has(this.accountId)) return;
    await db.query(
      `INSERT INTO ${this.t("accounts")} (id, policy, spent_date, simulated_balance_atomic)
       VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
      [this.accountId, JSON.stringify(defaultPolicy()), todayUtc(), DEFAULT_SIMULATED_BALANCE],
    );
    this.ensured.add(this.accountId);
  }

  /** Run `fn` in a transaction holding this account's row lock. */
  private async locked<T>(fn: (db: Queryable, state: AccountState) => Promise<T>): Promise<T> {
    await this.init();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.ensureAccount(client);
      const state = await this.readState(client, true);
      const result = await fn(client, state);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async readState(db: Queryable, lock: boolean): Promise<AccountState> {
    const today = todayUtc();
    const { rows } = await db.query(
      `SELECT policy, spent_date::text AS spent_date, spent_today_atomic::text AS spent, simulated_balance_atomic::text AS balance
       FROM ${this.t("accounts")} WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
      [this.accountId],
    );
    const row = rows[0] as { policy: Policy; spent_date: string; spent: string; balance: string };
    if (lock && row.spent_date !== today) {
      await db.query(`UPDATE ${this.t("accounts")} SET spent_date = $2, spent_today_atomic = 0, updated_at = now() WHERE id = $1`, [
        this.accountId,
        today,
      ]);
      row.spent_date = today;
      row.spent = "0";
    }
    // Under the lock, sweep expired holds in the same round trip. The CTE's DELETE and the
    // SELECT share one snapshot, so the sum filters on expiry itself.
    const reserved = await db.query(
      `${lock ? `WITH swept AS (DELETE FROM ${this.t("reservations")} WHERE account_id = $1 AND expires_at < now()) ` : ""}
       SELECT COALESCE(SUM(amount_atomic), 0)::text AS total FROM ${this.t("reservations")} WHERE account_id = $1 AND expires_at >= now()`,
      [this.accountId],
    );
    return {
      policy: row.policy,
      spentDate: row.spent_date,
      spentTodayAtomic: row.spent_date === today ? row.spent : "0",
      reservedAtomic: (reserved.rows[0] as { total: string }).total,
      simulatedBalanceAtomic: row.balance,
    };
  }

  async account(): Promise<AccountState> {
    await this.init();
    await this.ensureAccount(this.pool);
    return this.readState(this.pool, false);
  }

  updatePolicy(change: (policy: Policy) => void): Promise<Policy> {
    return this.locked(async (db, state) => {
      const next = structuredClone(state.policy);
      change(next);
      await db.query(`UPDATE ${this.t("accounts")} SET policy = $2, updated_at = now() WHERE id = $1`, [this.accountId, JSON.stringify(next)]);
      return next;
    });
  }

  reserve(input: { id: string; amountAtomic: string; expiresAt: number; check: (state: AccountState) => Denial | null }) {
    return this.locked(async (db, state) => {
      const denial = input.check(state);
      if (denial) return denial;
      await db.query(
        `INSERT INTO ${this.t("reservations")} (id, account_id, amount_atomic, expires_at) VALUES ($1, $2, $3, to_timestamp($4))`,
        [input.id, this.accountId, input.amountAtomic, input.expiresAt],
      );
      return null;
    });
  }

  async release(id: string) {
    await this.init();
    await this.pool.query(`DELETE FROM ${this.t("reservations")} WHERE id = $1`, [id]);
  }

  async recordSettlement(receipt: Receipt) {
    await this.locked(async (db) => {
      await db.query(
        `UPDATE ${this.t("accounts")} SET spent_today_atomic = spent_today_atomic + $2, updated_at = now() WHERE id = $1`,
        [this.accountId, receipt.amountAtomic],
      );
      await db.query(
        `INSERT INTO ${this.t("receipts")} (id, account_id, created_at, amount_atomic, transaction, data) VALUES ($1, $2, $3, $4, $5, $6)`,
        [receipt.id, this.accountId, receipt.createdAt, receipt.amountAtomic, receipt.transaction, JSON.stringify(receipt)],
      );
    });
  }

  async claimDemo(input: { account: string; amountAtomic: string; walletAtomic: string; totalAtomic: string }): Promise<string | null> {
    await this.init();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // One lock per day serializes demo charges, so neither cap can be overshot.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`lyra_demo:${this.schema}:${todayUtc()}`]);
      const { rows } = await client.query(
        `SELECT COALESCE(SUM(spent_atomic), 0)::text AS total,
                COALESCE(SUM(spent_atomic) FILTER (WHERE account = $2), 0)::text AS wallet
           FROM ${this.t("demo_spend")} WHERE day = $1::date`,
        [todayUtc(), input.account],
      );
      const amount = BigInt(input.amountAtomic);
      let reason: string | null = null;
      if (BigInt(rows[0].wallet) + amount > BigInt(input.walletAtomic)) reason = "wallet";
      else if (BigInt(rows[0].total) + amount > BigInt(input.totalAtomic)) reason = "total";
      else {
        await client.query(
          `INSERT INTO ${this.t("demo_spend")} (day, account, spent_atomic) VALUES ($1::date, $2, $3)
           ON CONFLICT (day, account) DO UPDATE SET spent_atomic = ${this.t("demo_spend")}.spent_atomic + EXCLUDED.spent_atomic`,
          [todayUtc(), input.account, input.amountAtomic],
        );
      }
      await client.query("COMMIT");
      return reason;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async refundDemo(account: string, amountAtomic: string) {
    await this.init();
    await this.pool.query(
      `UPDATE ${this.t("demo_spend")} SET spent_atomic = GREATEST(spent_atomic - $3, 0) WHERE day = $1::date AND account = $2`,
      [todayUtc(), account, amountAtomic],
    );
  }

  async demoSpent(account: string) {
    await this.init();
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(spent_atomic), 0)::text AS total,
              COALESCE(SUM(spent_atomic) FILTER (WHERE account = $2), 0)::text AS wallet
         FROM ${this.t("demo_spend")} WHERE day = $1::date`,
      [todayUtc(), account],
    );
    return { walletAtomic: rows[0].wallet as string, totalAtomic: rows[0].total as string };
  }

  async recordSettledPayment(key: string) {
    await this.init();
    await this.pool.query(`INSERT INTO ${this.t("settled_payments")} (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`, [key]);
  }

  async paymentSettled(key: string): Promise<boolean> {
    await this.init();
    const { rowCount } = await this.pool.query(`SELECT 1 FROM ${this.t("settled_payments")} WHERE key = $1`, [key]);
    return (rowCount ?? 0) > 0;
  }

  async listings(): Promise<Listing[]> {
    await this.init();
    const { rows } = await this.pool.query(`SELECT data FROM ${this.t("listings")} ORDER BY created_at DESC LIMIT 1000`);
    return rows.map((row) => row.data as Listing);
  }

  async insertListing(listing: Listing): Promise<boolean> {
    await this.init();
    const { rowCount } = await this.pool.query(
      `INSERT INTO ${this.t("listings")} (slug, owner_account, data) VALUES ($1, $2, $3) ON CONFLICT (slug) DO NOTHING`,
      [listing.slug, listing.ownerAccount, JSON.stringify(listing)],
    );
    return rowCount === 1;
  }

  async updateListing(listing: Listing) {
    await this.init();
    await this.pool.query(`UPDATE ${this.t("listings")} SET data = $2, owner_account = $3 WHERE slug = $1`, [
      listing.slug,
      JSON.stringify(listing),
      listing.ownerAccount,
    ]);
  }

  async deleteListing(slug: string) {
    await this.init();
    await this.pool.query(`DELETE FROM ${this.t("listings")} WHERE slug = $1`, [slug]);
  }

  async receipts(limit: number): Promise<Receipt[]> {
    await this.init();
    const { rows } = await this.pool.query(
      `SELECT data FROM ${this.t("receipts")} WHERE account_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [this.accountId, Math.max(1, Math.min(500, Math.floor(limit) || 1))],
    );
    return rows.map((row) => row.data as Receipt);
  }

  async receipt(id: string): Promise<Receipt | null> {
    await this.init();
    const { rows } = await this.pool.query(`SELECT data FROM ${this.t("receipts")} WHERE id = $1 AND account_id = $2`, [id, this.accountId]);
    return (rows[0]?.data as Receipt | undefined) ?? null;
  }

  async holdPayment(key: string, seconds: number): Promise<boolean> {
    await this.init();
    await this.pool.query(`DELETE FROM ${this.t("inflight")} WHERE expires_at < now()`);
    const { rowCount } = await this.pool.query(
      `INSERT INTO ${this.t("inflight")} (key, expires_at) VALUES ($1, now() + make_interval(secs => $2)) ON CONFLICT (key) DO NOTHING`,
      [key, seconds],
    );
    return rowCount === 1;
  }

  async releasePayment(key: string) {
    await this.init();
    await this.pool.query(`DELETE FROM ${this.t("inflight")} WHERE key = $1`, [key]);
  }

  async simulatedState(nonce: string): Promise<SimulatedCheck> {
    const state = await this.account();
    const { rowCount } = await this.pool.query(`SELECT 1 FROM ${this.t("settled_nonces")} WHERE nonce = $1`, [nonce]);
    return { nonceUsed: rowCount === 1, balanceAtomic: state.simulatedBalanceAtomic };
  }

  simulatedSettle<T>(nonce: string, amountAtomic: string, check: (state: SimulatedCheck) => T | null) {
    return this.locked(async (db, state) => {
      const used = await db.query(`SELECT 1 FROM ${this.t("settled_nonces")} WHERE nonce = $1`, [nonce]);
      const refusal = check({ nonceUsed: used.rowCount === 1, balanceAtomic: state.simulatedBalanceAtomic });
      if (refusal) return refusal;
      await db.query(`INSERT INTO ${this.t("settled_nonces")} (nonce) VALUES ($1)`, [nonce]);
      await db.query(
        `UPDATE ${this.t("accounts")} SET simulated_balance_atomic = simulated_balance_atomic - $2, updated_at = now() WHERE id = $1`,
        [this.accountId, amountAtomic],
      );
      return null;
    });
  }
}

/**
 * Keep full certificate verification explicit. pg currently treats sslmode=require as
 * verify-full and will weaken it to libpq semantics in its next major version.
 */
export function strictTls(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    const mode = url.searchParams.get("sslmode");
    if (mode === "require" || mode === "prefer" || mode === "verify-ca") url.searchParams.set("sslmode", "verify-full");
    return url.toString();
  } catch {
    return connectionString;
  }
}
