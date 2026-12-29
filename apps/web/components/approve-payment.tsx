"use client";

import Link from "next/link";
import { useState } from "react";
import type { Confirmation } from "@/lib/types";
import { authProblem, SignInPrompt, type AuthProblem } from "./sign-in-prompt";
import { announcePayment } from "@/lib/payments";
import { useSession } from "@/lib/session";

/**
 * Shown when a price is above the confirmation line: the agent stopped before paying.
 * Approving sends the same call with confirmed: true. Every other limit still applies.
 */
export function ApprovePayment({ confirmation }: { confirmation: Confirmation }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const [auth, setAuth] = useState<AuthProblem>(null);
  const { session } = useSession();

  async function approve() {
    setPending(true);
    setMessage(null);
    const response = await fetch("/api/v1/execute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: confirmation.slug, operation: confirmation.operation, params: confirmation.params, confirmed: true }),
    });
    const body = await response.json().catch(() => ({}));
    setPending(false);
    announcePayment();
    setAuth(authProblem(response.status));
    if (authProblem(response.status)) return;
    if (body.status === "completed") {
      const data = body.data ?? {};
      setMessage(typeof data.text === "string" ? data.text : data.response !== undefined ? JSON.stringify(data.response).slice(0, 600) : "Paid and returned.");
      setReceiptId(body.receipt?.id ?? null);
      return;
    }
    setMessage(body.message ?? body.error ?? "The payment did not settle.");
  }

  if (receiptId) {
    return (
      <div className="note">
        <p style={{ margin: 0 }}>{message}</p>
        <Link href={`/receipts/${receiptId}`}>Open receipt {receiptId}</Link>
      </div>
    );
  }
  if (session.account && !session.owner) {
    return (
      <p className="note">
        {confirmation.name} costs {confirmation.amountUsdc} USDC, above the confirmation line, so only the account owner can approve it. The agent did not pay.
      </p>
    );
  }
  return (
    <div className="note" style={{ display: "grid", gap: "0.6rem" }}>
      <p style={{ margin: 0 }}>
        {confirmation.name} costs {confirmation.amountUsdc} USDC, above your confirmation line. The agent did not pay.
      </p>
      <div>
        <button className="btn" type="button" disabled={pending} onClick={() => void approve()}>
          {pending ? "Settling" : `Approve and pay ${confirmation.amountUsdc} USDC`}
        </button>
      </div>
      {message && <p style={{ margin: 0 }}>{message}</p>}
      <SignInPrompt problem={auth} onSignedIn={() => { setAuth(null); void approve(); }} />
    </div>
  );
}
