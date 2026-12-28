"use client";

export type Session = { account: string | null; owner: boolean; ownerConfigured: boolean };

export const SIGNED_OUT: Session = { account: null, owner: false, ownerConfigured: false };

/** Thrown with a message that can be shown to the person as is. */
export class WalletError extends Error {}

/**
 * Sign in with a Stellar wallet (SEP-10).
 *
 * The server hands out a challenge transaction, the wallet signs it on testnet,
 * and the server answers with an HttpOnly session cookie. The challenge is never
 * submitted to the network and moves no funds.
 */
export async function signInWithWallet(): Promise<Session> {
  const freighter = await import("@stellar/freighter-api");
  const connected = await freighter.isConnected();
  if (!connected.isConnected) {
    throw new WalletError("No Stellar wallet found. Install the Freighter extension, then try again.");
  }
  const access = await freighter.requestAccess();
  if (access.error || !access.address) throw new WalletError(access.error?.message ?? "The wallet did not share an address.");

  const challengeResponse = await fetch(`/api/v1/auth/challenge?account=${encodeURIComponent(access.address)}`, { cache: "no-store" });
  const challenge = (await challengeResponse.json()) as { transaction?: string; networkPassphrase?: string; message?: string };
  if (!challengeResponse.ok || !challenge.transaction || !challenge.networkPassphrase) {
    throw new WalletError(challenge.message ?? "LYRA could not start sign-in.");
  }

  const signed = await freighter.signTransaction(challenge.transaction, {
    networkPassphrase: challenge.networkPassphrase,
    address: access.address,
  });
  if (signed.error || !signed.signedTxXdr) throw new WalletError(signed.error?.message ?? "The wallet did not sign.");

  const sessionResponse = await fetch("/api/v1/auth/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ transaction: signed.signedTxXdr }),
  });
  const session = (await sessionResponse.json()) as Session & { message?: string };
  if (!sessionResponse.ok) throw new WalletError(session.message ?? "Sign-in was refused.");
  return session;
}

export async function readSession(): Promise<Session> {
  try {
    const response = await fetch("/api/v1/auth/session", { cache: "no-store" });
    if (!response.ok) return SIGNED_OUT;
    return (await response.json()) as Session;
  } catch {
    return SIGNED_OUT;
  }
}

export async function signOut(): Promise<Session> {
  await fetch("/api/v1/auth/session", { method: "DELETE" }).catch(() => undefined);
  return SIGNED_OUT;
}

export function shortAccount(account: string): string {
  return `${account.slice(0, 4)}…${account.slice(-4)}`;
}
