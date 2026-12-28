import { apiGet } from "@/lib/api";
import type { Provider } from "@/lib/types";
import { ProviderConsole } from "@/components/provider-console";

export const dynamic = "force-dynamic";

export default async function ProvidersPage() {
  const body = await apiGet<{ providers: Provider[] }>("/v1/providers");
  const providers = body?.providers ?? [];
  return (
    <main className="page">
      <p className="kicker">Providers</p>
      <h1>Sell to agents, per call.</h1>
      <p className="lede">
        LYRA lists its own adapters and x402 endpoints run by independent providers. Every listing can be called and paid for; nothing is listed without a verified price and payee.
      </p>
      <div className="columns-3">
        <article>
          <h2>Independent</h2>
          <p>A provider signs in with its Stellar wallet and lists its own x402 endpoint. LYRA checks the 402 terms first, and its agent later refuses to pay any other price or payee. Payments go straight to the provider.</p>
        </article>
        <article>
          <h2>Adapters</h2>
          <p>An existing REST service gets an x402 gate here: HTTP 402, a USDC requirement, then the original call. The provider does not have to rebuild billing.</p>
        </article>
        <article>
          <h2>Autonomy</h2>
          <p>Inside a daily budget, a per-request cap, and a category list, the agent can discover, pay, and execute without a person approving each call.</p>
        </article>
      </div>
      <div style={{ marginTop: "2.5rem" }}>
        <ProviderConsole />
      </div>
      <h2 style={{ marginTop: "3rem" }}>Who sells here</h2>
      <div style={{ marginTop: "1rem" }}>
        {providers.map((provider) => (
          <article key={provider.id} className="receipt" style={{ gridTemplateColumns: "1.2fr 0.5fr 1.4fr" }}>
            <div>
              <strong>{provider.legalName}</strong>
              <p className="quiet">{provider.status === "authorized"
                  ? `Authorized adapter since ${provider.authorizedAt ?? ""}`
                  : provider.status === "curated"
                    ? `Third party, listed by LYRA ${provider.authorizedAt ?? ""}`
                    : `Independent, listing since ${provider.authorizedAt ?? ""}`}</p>
            </div>
            <div className="quiet">{provider.model}</div>
            <p className="note" style={{ margin: 0 }}>
              {provider.resaleRights}
            </p>
          </article>
        ))}
      </div>
    </main>
  );
}
