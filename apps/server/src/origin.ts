import { ConfigError } from "./keys.js";

/** Path prefix under which vercel.json routes public traffic to the server service. */
const VERCEL_API_PREFIX = "/api";

/**
 * The origin the agent uses to reach LYRA's own paid resources over HTTP.
 *
 * 1. The address this process is listening on (local `npm run dev`, tests).
 * 2. LYRA_ORIGIN, when set explicitly.
 * 3. On Vercel, the project's own URL from Vercel's system environment variables,
 *    plus the /api prefix. The request's Host header is never used: a client could forge it.
 * 4. The local default.
 */
export function serviceOrigin(configured?: unknown): string {
  if (typeof configured === "string" && configured.length > 0) return configured;
  const explicit = process.env.LYRA_ORIGIN?.trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  if (process.env.VERCEL) {
    const host =
      process.env.VERCEL_ENV === "production"
        ? process.env.VERCEL_PROJECT_PRODUCTION_URL
        : (process.env.VERCEL_BRANCH_URL ?? process.env.VERCEL_URL);
    if (!host) {
      throw new ConfigError("Cannot tell this deployment's URL. Set LYRA_ORIGIN, e.g. https://your-domain/api.");
    }
    return `https://${host.replace(/\/+$/, "")}${VERCEL_API_PREFIX}`;
  }
  return `http://127.0.0.1:${process.env.PORT ?? 4020}`;
}
