import Link from "next/link";

export default function HelpPage() {
  return (
    <main className="page">
      <p className="kicker">Help</p>
      <h1>How a call settles.</h1>
      <ol className="steps">
        <li data-state="done">
          <span className="num">01</span>
          <div>
            <h3>Instruction</h3>
            <p>You ask for something concrete, such as the dollar against the naira, today and yesterday.</p>
          </div>
        </li>
        <li data-state="done">
          <span className="num">02</span>
          <div>
            <h3>Discovery</h3>
            <p>The agent searches names, tags, and capabilities across LYRA's own adapters and the x402 endpoints independent providers have listed. Every listing in the catalogue can be called and paid for.</p>
          </div>
        </li>
        <li data-state="done">
          <span className="num">03</span>
          <div>
            <h3>Pricing</h3>
            <p>Eligible APIs are the ones that cover the task and fit the spending policy: not paused, an allowed category, under the per-request cap and the day's remaining budget. The cheapest of those is chosen. If its price is above your confirmation line, the agent stops and asks you to approve the payment.</p>
          </div>
        </li>
        <li data-state="done">
          <span className="num">04</span>
          <div>
            <h3>Payment</h3>
            <p>
              The resource answers HTTP 402 with a base64 <code>PAYMENT-REQUIRED</code> header: scheme <code>exact</code>, network <code>stellar:testnet</code>, testnet USDC. LYRA checks the price and payee against the catalogue and reserves the amount against your policy, then the agent account signs a Soroban authorization for that exact USDC transfer and retries with it in a <code>PAYMENT-SIGNATURE</code> header.
            </p>
          </div>
        </li>
        <li data-state="done">
          <span className="num">05</span>
          <div>
            <h3>Execution</h3>
            <p>The facilitator verifies the signed Soroban authorization without moving funds, the adapter calls upstream, and only then does the facilitator submit the USDC transfer to Stellar. A failed upstream call is never charged.</p>
          </div>
        </li>
        <li data-state="done">
          <span className="num">06</span>
          <div>
            <h3>Receipt</h3>
            <p>You receive the data, the API that was used, and a receipt with the Stellar transaction hash and a link to verify it on Stellar Expert.</p>
          </div>
        </li>
      </ol>
      <p className="lede" style={{ marginTop: "1.6rem" }}>
        Agents can use the same tools over MCP at <code>POST /mcp</code> on the API, or over stdio with <code>npm run mcp -w @lyra/server</code> while the API is running.
      </p>
      <p>
        <Link className="btn" href="/agent">
          Run the agent
        </Link>
      </p>
    </main>
  );
}
