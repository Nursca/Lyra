import { PolicyForm } from "@/components/policy-form";
import { apiGet } from "@/lib/api";
import type { Wallet } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function PolicyPage() {
  const wallet = await apiGet<Wallet>("/v1/wallet");
  return (
    <main className="page">
      <p className="kicker">Spending policy</p>
      <h1>Spending, bounded.</h1>
      <p className="lede">
        LYRA's agent account pays for API calls in testnet USDC. Before it signs any payment, LYRA checks the price and payee against the catalogue, then this policy: the daily budget, the per-request cap and the categories. Above the confirmation line the agent stops and asks you to approve. A refused payment is never signed, so the balance stays untouched.
      </p>
      {wallet ? <PolicyForm initial={wallet} /> : <p className="note">The wallet service is not reachable.</p>}
    </main>
  );
}
