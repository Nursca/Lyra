import { randomBytes } from "node:crypto";
import type { PaymentPayload, PaymentRequirements, Receipt, SettleResponse, VerifyResponse } from "./types.js";
import { STELLAR, formatUsdc } from "./stellar.js";
import { addReceipt, debit, release, rememberNonce, reserve, withLedger } from "./store.js";
import { payerPublicKey } from "./keys.js";
import { policyDenial } from "./policy.js";
import { requirementsMatch, verifyAuthorization } from "./x402.js";

/**
 * Local x402 facilitator.
 *
 * Verify is read-only. Settle records a USDC debit on the demo ledger.
 * The signature is ed25519 over the authorization payload. It is not a
 * Soroban auth entry, and nothing is broadcast. `transaction` stays empty,
 * which is what the x402 spec requires when no transaction was submitted.
 */
export async function verifyPayment(
  paymentPayload: PaymentPayload,
  paymentRequirements: PaymentRequirements,
): Promise<VerifyResponse> {
  const payer = payerPublicKey();
  return withLedger((state) => {
    const structural = inspect(payer, paymentPayload, paymentRequirements, state, "verify");
    if (structural) return structural;
    const policy = policyDenial(state, paymentRequirements);
    if (policy) return { ...policy, payer: paymentPayload.payload.authorization.from };
    return { isValid: true, payer: paymentPayload.payload.authorization.from };
  });
}

/**
 * Verify and hold in one atomic step: the nonce is marked in use and the amount
 * counts against the budget and balance until it settles, is released, or expires.
 * A second request carrying the same payment is refused before any upstream call.
 */
export async function reservePayment(
  paymentPayload: PaymentPayload,
  paymentRequirements: PaymentRequirements,
): Promise<VerifyResponse> {
  const payer = payerPublicKey();
  return withLedger((state) => {
    const structural = inspect(payer, paymentPayload, paymentRequirements, state, "verify");
    if (structural) return structural;
    const policy = policyDenial(state, paymentRequirements);
    if (policy) return { ...policy, payer: paymentPayload.payload.authorization.from };
    const authorization = paymentPayload.payload.authorization;
    reserve(state, authorization.nonce, paymentRequirements.amount, Number(authorization.validBefore));
    return { isValid: true, payer: authorization.from };
  });
}

export async function releasePayment(nonce: string): Promise<void> {
  await withLedger((state) => release(state, nonce));
}

export async function settlePayment(
  paymentPayload: PaymentPayload,
  paymentRequirements: PaymentRequirements,
  meta: { resourceUrl: string; description: string },
): Promise<SettleResponse> {
  const payer = payerPublicKey();
  return withLedger((state) => {
    const nonce = paymentPayload.payload.authorization?.nonce;
    const structural = inspect(payer, paymentPayload, paymentRequirements, state, "settle");
    // Whatever the outcome, this payment no longer holds funds.
    if (typeof nonce === "string") release(state, nonce);
    if (structural) {
      return {
        success: false,
        errorReason: structural.invalidReason,
        errorMessage: structural.invalidMessage,
        payer: paymentPayload.payload.authorization.from,
        transaction: "",
        network: "stellar:testnet",
      };
    }
    const policy = policyDenial(state, paymentRequirements, nonce);
    if (policy) {
      return {
        success: false,
        errorReason: policy.invalidReason,
        errorMessage: policy.invalidMessage,
        payer: paymentPayload.payload.authorization.from,
        transaction: "",
        network: "stellar:testnet",
      };
    }

    const amount = paymentRequirements.amount;
    debit(state, amount);
    rememberNonce(state, paymentPayload.payload.authorization.nonce);
    const receipt: Receipt = {
      id: `rec_${randomBytes(8).toString("hex")}`,
      createdAt: new Date().toISOString(),
      network: "stellar:testnet",
      scheme: "exact",
      x402Version: 2,
      asset: "USDC",
      assetContract: STELLAR.testnet.contract,
      issuer: STELLAR.testnet.issuer,
      amountAtomic: amount,
      amountUsdc: formatUsdc(amount),
      payer: paymentPayload.payload.authorization.from,
      payTo: paymentRequirements.payTo,
      nonce: paymentPayload.payload.authorization.nonce,
      resourceUrl: meta.resourceUrl,
      serviceName: paymentRequirements.extra.service,
      apiSlug: paymentRequirements.extra.slug,
      operation: paymentRequirements.extra.operation,
      category: paymentRequirements.extra.category,
      settlementMode: "local-facilitator",
      transaction: "",
      signature: paymentPayload.payload.signature,
      description: meta.description,
    };
    addReceipt(state, receipt);
    return {
      success: true,
      payer: receipt.payer,
      transaction: "",
      network: "stellar:testnet",
      amount,
      extensions: {
        lyra: {
          receiptId: receipt.id,
          settlementMode: "local-facilitator",
          note: "Recorded by the local facilitator. No Stellar transaction was broadcast. A production payer would replace this ed25519 demo signature with a Soroban authorization entry and settle through a Stellar facilitator.",
        },
      },
    };
  });
}

function inspect(
  payerPublic: string,
  paymentPayload: PaymentPayload,
  paymentRequirements: PaymentRequirements,
  state: { nonces: string[]; pending: Record<string, unknown> },
  stage: "verify" | "settle",
): VerifyResponse | null {
  if (paymentPayload?.x402Version !== 2) {
    return { isValid: false, invalidReason: "invalid_payload", invalidMessage: "x402Version must be 2." };
  }
  const mismatch = requirementsMatch(paymentPayload.accepted, paymentRequirements);
  if (mismatch) {
    return { isValid: false, invalidReason: "invalid_payload", invalidMessage: mismatch };
  }
  const authorization = paymentPayload.payload?.authorization;
  if (!authorization || typeof authorization.nonce !== "string") {
    return { isValid: false, invalidReason: "invalid_payload", invalidMessage: "Missing authorization." };
  }
  if (authorization.from !== payerPublic) {
    return { isValid: false, invalidReason: "invalid_payload", invalidMessage: "Payer is not the LYRA agent account." };
  }
  if (authorization.to !== paymentRequirements.payTo || authorization.value !== paymentRequirements.amount) {
    return { isValid: false, invalidReason: "invalid_payload", invalidMessage: "Authorization does not match the price." };
  }
  if (authorization.asset !== paymentRequirements.asset || authorization.network !== "stellar:testnet") {
    return { isValid: false, invalidReason: "invalid_payload", invalidMessage: "Asset or network is not testnet USDC." };
  }
  const now = Math.floor(Date.now() / 1000);
  if (Number(authorization.validBefore) < now || Number(authorization.validAfter) > now) {
    return { isValid: false, invalidReason: "expired", invalidMessage: "Authorization is outside its validity window." };
  }
  if (state.nonces.includes(authorization.nonce)) {
    return { isValid: false, invalidReason: "replay", invalidMessage: "This nonce was already settled." };
  }
  // At verify, a held nonce is another request in flight. At settle it is this one.
  if (stage === "verify" && authorization.nonce in state.pending) {
    return { isValid: false, invalidReason: "replay", invalidMessage: "This payment is already in use by another request." };
  }
  const valid = verifyAuthorization(payerPublic, authorization, paymentPayload.payload.signature);
  if (!valid) {
    return { isValid: false, invalidReason: "invalid_signature", invalidMessage: "Signature did not verify." };
  }
  return null;
}

export function supported() {
  return {
    kinds: [
      {
        x402Version: 2,
        scheme: "exact",
        network: "stellar:testnet",
        extra: {
          name: "USDC",
          decimals: 7,
          asset: STELLAR.testnet.contract,
          issuer: STELLAR.testnet.issuer,
          assetTransferMethod: "soroban-auth-entry",
          settlementMode: "local-facilitator",
          fee: "sponsored-in-production",
        },
      },
    ],
    extensions: [],
    signers: {},
  };
}
