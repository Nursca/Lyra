export function settlementLabel(mode: string): string {
  if (mode === "testnet") return "Stellar testnet, settled on-chain";
  if (mode === "simulated") return "Simulated (local development, nothing broadcast)";
  return mode;
}
