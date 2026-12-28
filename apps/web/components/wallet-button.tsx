"use client";

import { useSession } from "@/lib/session";
import { shortAccount } from "@/lib/wallet";

/** Header control: sign in with a Stellar wallet, or show who is signed in. */
export function WalletButton() {
  const { session, loaded, busy, error, signIn, signOut } = useSession();
  if (!loaded) return null;
  if (!session.account) {
    return (
      <span className="wallet">
        <button className="btn wallet-btn" type="button" onClick={() => void signIn()} disabled={busy}>
          {busy ? "Waiting" : "Sign in"}
        </button>
        {error && (
          <span className="wallet-error" role="status">
            {error}
          </span>
        )}
      </span>
    );
  }
  return (
    <button
      className="btn wallet-btn"
      type="button"
      onClick={() => void signOut()}
      title={`${session.account}${session.owner ? " (account owner)" : ""}. Click to sign out.`}
    >
      {shortAccount(session.account)}
      {session.owner ? " · owner" : ""}
    </button>
  );
}
