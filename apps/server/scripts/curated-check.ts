/**
 * Check every curated third-party listing against its live 402, without paying.
 * Exits non-zero if an endpoint is down or its price or payee no longer match the pinned terms.
 *
 *   npm run curated:check -w @lyra/server
 */
import { curated } from "../src/catalogue.data.js";
import { probeEndpoint } from "../src/listings.js";
import { formatUsdc } from "../src/stellar.js";

let failed = false;
for (const api of curated) {
  const endpoint = api.endpoint!;
  const pinned = api.operations[0].priceAtomic;
  try {
    const terms = await probeEndpoint({ url: endpoint.url, params: endpoint.params }, null);
    const problems = [
      terms.priceAtomic !== pinned && `price ${terms.priceUsdc} USDC, pinned ${formatUsdc(pinned)} USDC`,
      terms.payTo !== endpoint.payTo && `payee ${terms.payTo}, pinned ${endpoint.payTo}`,
    ].filter(Boolean);
    if (problems.length) failed = true;
    console.log(`${problems.length ? "CHANGED" : "ok     "} ${api.slug}  ${terms.priceUsdc} USDC to ${terms.payTo}  ${terms.latencyMs} ms${problems.length ? `  (${problems.join("; ")})` : ""}`);
  } catch (error) {
    failed = true;
    console.log(`FAILED  ${api.slug}  ${error instanceof Error ? error.message : error}`);
  }
}
process.exit(failed ? 1 : 0);
