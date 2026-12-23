import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Category, LedgerState, Policy, Receipt } from "./types.js";
import { addAtomic, subAtomic, todayUtc } from "./stellar.js";
import { adoptLegacyDevKeys } from "./keys.js";

export function dataDir(): string {
  return (
    process.env.LYRA_DATA_DIR ??
    (process.env.VERCEL
      ? path.join("/tmp", "lyra")
      : path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data"))
  );
}

function ledgerFile(): string {
  return path.join(dataDir(), "ledger.json");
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

function freshState(): LedgerState {
  return {
    balanceAtomic: "250000000",
    spentTodayAtomic: "0",
    spentDate: todayUtc(),
    policy: defaultPolicy(),
    nonces: [],
    pending: {},
    receipts: [],
  };
}

let memory: LedgerState | null = null;
let chain: Promise<unknown> = Promise.resolve();

function load(): LedgerState {
  if (memory) return memory;
  try {
    const parsed = JSON.parse(readFileSync(ledgerFile(), "utf8")) as LedgerState & Legacy;
    memory = migrate(parsed);
    return memory;
  } catch {
    memory = freshState();
    persist(memory);
    return memory;
  }
}

type Legacy = { payerSecret?: string; payerPublic?: string; merchantPublic?: string };

/** Older ledgers stored the payer secret inline. Move it out and drop it. */
function migrate(state: LedgerState & Legacy): LedgerState {
  const { payerSecret, payerPublic: _payer, merchantPublic, ...rest } = state;
  if (payerSecret && merchantPublic) adoptLegacyDevKeys({ payerSecret, payTo: merchantPublic });
  const clean: LedgerState = { ...rest, pending: rest.pending ?? {} };
  if (payerSecret) persist(clean);
  return clean;
}

function persist(state: LedgerState) {
  const file = ledgerFile();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2));
}

export function withLedger<T>(fn: (state: LedgerState) => T): Promise<T> {
  const run = chain.then(() => {
    const state = load();
    rollDay(state);
    pruneReservations(state);
    const result = fn(state);
    persist(state);
    return result;
  });
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function rollDay(state: LedgerState) {
  const today = todayUtc();
  if (state.spentDate !== today) {
    state.spentDate = today;
    state.spentTodayAtomic = "0";
  }
}

/** Reservations expire with the authorization they hold, so a crashed request cannot lock funds. */
function pruneReservations(state: LedgerState) {
  const now = Math.floor(Date.now() / 1000);
  for (const [nonce, held] of Object.entries(state.pending)) {
    if (held.expiresAt < now) delete state.pending[nonce];
  }
}

export function reservedAtomic(state: LedgerState): string {
  let total = 0n;
  for (const held of Object.values(state.pending)) total += BigInt(held.amountAtomic);
  return total.toString();
}

export function reserve(state: LedgerState, nonce: string, amountAtomic: string, expiresAt: number) {
  state.pending[nonce] = { amountAtomic, expiresAt };
}

export function release(state: LedgerState, nonce: string) {
  delete state.pending[nonce];
}

/** Simulated mode only: move the simulated balance. */
export function debit(state: LedgerState, amountAtomic: string) {
  state.balanceAtomic = subAtomic(state.balanceAtomic, amountAtomic);
}

/** Count a settled payment against today's budget. */
export function recordSpend(state: LedgerState, amountAtomic: string) {
  state.spentTodayAtomic = addAtomic(state.spentTodayAtomic, amountAtomic);
}

export function rememberNonce(state: LedgerState, nonce: string) {
  state.nonces.push(nonce);
  if (state.nonces.length > 5000) state.nonces.splice(0, state.nonces.length - 5000);
}

export function addReceipt(state: LedgerState, receipt: Receipt) {
  state.receipts.unshift(receipt);
  if (state.receipts.length > 200) state.receipts.length = 200;
}
