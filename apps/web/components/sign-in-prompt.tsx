"use client";

import { useSession } from "@/lib/session";
import { shortAccount } from "@/lib/wallet";

/** HTTP status of a refused owner-only call: 401 signed out, 403 signed in with another wallet. */
export type AuthProblem = 401 | 403 | null;

export function authProblem(status: number): AuthProblem {
  return status === 401 || status === 403 ? status : null;
}

/** Shown when spending or a policy change needs the account owner's wallet. */
export function SignInPrompt({ problem, onSignedIn }: { problem: AuthProblem; onSignedIn: () => void }) {
  const { session, busy, error, signIn, signOut } = useSession();
  if (!problem) return null;
  const wrongWallet = problem === 403 && session.account && !session.owner;
  return (
    <div className="note" style={{ display: "grid", gap: "0.6rem" }}>
      <p style={{ margin: 0 }}>
        {wrongWallet
          ? `${shortAccount(session.account!)} is signed in, but only the account owner's wallet can spend or change the policy.`
          : "Sign in with a Stellar wallet to pay. The owner spends within the policy; any other wallet pays from a small daily demo allowance."}
      </p>
      <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap" }}>
        {wrongWallet && (
          <button className="btn" type="button" onClick={() => void signOut()}>
            Sign out
          </button>
        )}
        <button
          className="btn"
          type="button"
          disabled={busy}
          onClick={async () => {
            const value = await signIn();
            if (value?.account) onSignedIn();
          }}
        >
          {busy ? "Waiting for wallet" : wrongWallet ? "Use another wallet" : "Sign in with wallet"}
        </button>
      </div>
      {error && <p style={{ margin: 0 }}>{error}</p>}
    </div>
  );
}
