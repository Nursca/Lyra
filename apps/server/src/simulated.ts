import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import type {
  PaymentPayload,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { store } from "./store.js";
import { cmpAtomic, formatUsdc } from "./stellar.js";

/**
 * Simulated settlement, for local development and tests only.
 *
 * The client signs an ed25519 authorization (not a Soroban auth entry) and the
 * facilitator debits an internal ledger. Nothing touches the network and the
 * transaction hash is empty. Production refuses this mode: see settlement.ts.
 *
 * Both halves implement the standard x402 scheme interfaces, so the resource
 * gate and the agent run the same code in simulated and testnet modes.
 */

type Authorization = {
  from: string;
  to: string;
  value: string;
  asset: string;
  network: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
};

type SimulatedPayload = {
  signatureScheme: "ed25519-simulated";
  authorization: Authorization;
  signature: string;
};

function canonical(authorization: Authorization): Buffer {
  const ordered = Object.fromEntries(Object.entries(authorization).sort(([a], [b]) => a.localeCompare(b)));
  return Buffer.from(JSON.stringify(ordered), "utf8");
}

export class SimulatedClientScheme implements SchemeNetworkClient {
  readonly scheme = "exact";
  constructor(private readonly secret: string) {}

  async createPaymentPayload(x402Version: number, requirements: PaymentRequirements): Promise<PaymentPayloadResult> {
    const keypair = Keypair.fromSecret(this.secret);
    const now = Math.floor(Date.now() / 1000);
    const authorization: Authorization = {
      from: keypair.publicKey(),
      to: requirements.payTo,
      value: requirements.amount,
      asset: requirements.asset,
      network: requirements.network,
      validAfter: String(now - 5),
      validBefore: String(now + requirements.maxTimeoutSeconds),
      nonce: `0x${randomBytes(32).toString("hex")}`,
    };
    const payload: SimulatedPayload = {
      signatureScheme: "ed25519-simulated",
      authorization,
      signature: Buffer.from(keypair.sign(canonical(authorization))).toString("hex"),
    };
    return { x402Version, payload };
  }
}

export class SimulatedFacilitatorScheme implements SchemeNetworkFacilitator {
  readonly scheme = "exact";
  readonly caipFamily = "stellar:*";

  getExtra() {
    return { areFeesSponsored: true, simulated: true };
  }

  getSigners() {
    return [];
  }

  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    const nonce = (payload.payload as Partial<SimulatedPayload>).authorization?.nonce ?? "";
    const state = await (await store()).simulatedState(nonce);
    return inspect(payload, requirements, state);
  }

  async settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse> {
    const auth = (payload.payload as Partial<SimulatedPayload>).authorization;
    const payer = auth?.from;
    const refusal = await (await store()).simulatedSettle(auth?.nonce ?? "", requirements.amount, (state) => {
      const checked = inspect(payload, requirements, state);
      return checked.isValid ? null : checked;
    });
    if (refusal) {
      return {
        success: false,
        errorReason: refusal.invalidReason,
        errorMessage: refusal.invalidMessage,
        payer,
        transaction: "",
        network: requirements.network,
      };
    }
    return { success: true, payer, transaction: "", network: requirements.network, amount: requirements.amount };
  }
}

function inspect(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  state: { nonceUsed: boolean; balanceAtomic: string },
): VerifyResponse {
  const body = payload.payload as Partial<SimulatedPayload>;
  const auth = body.authorization;
  const invalid = (invalidReason: string, invalidMessage: string): VerifyResponse => ({
    isValid: false,
    invalidReason,
    invalidMessage,
    payer: auth?.from,
  });
  if (body.signatureScheme !== "ed25519-simulated" || !auth || typeof body.signature !== "string") {
    return invalid("invalid_payload", "Not a simulated-scheme payment.");
  }
  if (auth.to !== requirements.payTo || auth.value !== requirements.amount) {
    return invalid("invalid_payload", "Authorization does not match the price or recipient.");
  }
  if (auth.asset !== requirements.asset || auth.network !== requirements.network) {
    return invalid("invalid_payload", "Authorization is for a different asset or network.");
  }
  const now = Math.floor(Date.now() / 1000);
  if (Number(auth.validBefore) < now || Number(auth.validAfter) > now) {
    return invalid("expired", "Authorization is outside its validity window.");
  }
  if (state.nonceUsed) {
    return invalid("replay", "This authorization was already settled.");
  }
  let valid = false;
  try {
    valid = Keypair.fromPublicKey(auth.from).verify(canonical(auth), Buffer.from(body.signature, "hex"));
  } catch {
    valid = false;
  }
  if (!valid) return invalid("invalid_signature", "Signature did not verify.");
  if (cmpAtomic(requirements.amount, state.balanceAtomic) > 0) {
    return invalid("insufficient_funds", `Simulated balance is ${formatUsdc(state.balanceAtomic)} USDC.`);
  }
  return { isValid: true, payer: auth.from };
}
