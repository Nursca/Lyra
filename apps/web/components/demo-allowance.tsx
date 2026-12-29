"use client";

import { useEffect, useState } from "react";
import { useSession } from "@/lib/session";
import { PAYMENT_EVENT } from "@/lib/payments";

type Demo = { enabled: boolean; walletDailyUsdc: string | null; spentTodayUsdc: string | null };

/**
 * Tells a visitor how to make a real payment: any signed-in wallet that is not the owner
 * spends from a small daily allowance of the agent account's testnet USDC.
 */
export function DemoAllowance() {
  const { session, loaded, busy, signIn } = useSession();
  const [demo, setDemo] = useState<Demo | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetch("/api/v1/demo", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((value) => !cancelled && setDemo(value))
        .catch(() => undefined);
    void load();
    // Refresh the spend after every payment attempt on the page.
    window.addEventListener(PAYMENT_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(PAYMENT_EVENT, load);
    };
  }, [session.account]);

  if (!loaded || !demo?.enabled || session.owner) return null;
  if (!session.account) {
    return (
      <div className="note" style={{ display: "grid", gap: "0.6rem" }}>
        <p style={{ margin: 0 }}>
          <strong>Try a real payment.</strong> Sign in with any Stellar wallet (Freighter, on testnet) and the agent pays from a {demo.walletDailyUsdc} USDC daily demo allowance on LYRA's agent account. Every payment settles on Stellar testnet and comes with a receipt you can check on Stellar Expert. Signing in moves no funds.
        </p>
        <div>
          <button className="btn" type="button" disabled={busy} onClick={() => void signIn()}>
            {busy ? "Waiting for wallet" : "Sign in with wallet"}
          </button>
        </div>
      </div>
    );
  }
  return (
    <p className="note">
      Demo allowance: {demo.spentTodayUsdc ?? "0.000"} of {demo.walletDailyUsdc} USDC spent today. Payments settle for real on Stellar testnet, within the owner's spending policy. Prices above the confirmation line need the owner's approval.
    </p>
  );
}
