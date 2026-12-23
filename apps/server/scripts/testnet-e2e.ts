/**
 * One real x402 payment on Stellar testnet, end to end.
 *
 *   npm run testnet:e2e -w @lyra/server
 *
 * Starts the API in testnet mode, asks the agent for the Lagos weather (0.001 USDC by
 * default), and prints the Stellar transaction hash with a Stellar Expert link.
 * Needs the keys from testnet:setup and a payer funded with testnet USDC.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
process.env.LYRA_SETTLEMENT = "testnet";
delete process.env.LYRA_OWNER_TOKEN; // local run; owner routes are open on 127.0.0.1

const { start } = await import("../src/app.js");
const server = await start(0);
const address = server.address();
const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

try {
  const wallet = (await (await fetch(`${base}/v1/wallet`)).json()) as Record<string, unknown>;
  console.log(`Payer ${wallet.accountId} holds ${wallet.balanceUsdc} USDC (${wallet.settlementMode})`);
  if (!wallet.hasUsdc) throw new Error("The payer has no testnet USDC trustline. Run testnet:setup first.");

  const instruction = process.argv.slice(2).join(" ") || "What's the weather in Lagos right now?";
  console.log(`Agent: ${instruction}`);
  const started = Date.now();
  const response = await fetch(`${base}/v1/agent/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ instruction }),
  });
  const { result } = (await response.json()) as {
    result: { status: string; answer: string; receipt: { amountUsdc: string; transaction: string; explorerUrl: string | null } | null };
  };
  console.log(`Status: ${result.status} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  console.log(`Answer: ${result.answer}`);
  if (result.status !== "completed" || !result.receipt?.transaction) process.exitCode = 1;
  else {
    console.log(`Paid ${result.receipt.amountUsdc} USDC`);
    console.log(`Transaction ${result.receipt.transaction}`);
    console.log(`Verify: ${result.receipt.explorerUrl}`);
  }
} finally {
  server.close();
}
