/** Fired after any payment attempt finishes, so views that show spend can refresh. */
export const PAYMENT_EVENT = "lyra:payment";

export function announcePayment() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PAYMENT_EVENT));
}
