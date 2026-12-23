/**
 * Runtime configuration read from the environment.
 *
 * "Production" means any deployed environment (Vercel or NODE_ENV=production).
 * In production every secret must come from the environment, and anything
 * missing fails closed. Locally, development fallbacks keep `npm run dev` working.
 */
export function isProduction(): boolean {
  return Boolean(process.env.VERCEL) || process.env.NODE_ENV === "production";
}

export function ownerToken(): string | null {
  const value = process.env.LYRA_OWNER_TOKEN?.trim();
  return value ? value : null;
}

const DEV_ORIGINS = ["http://localhost:3000", "http://127.0.0.1:3000"];

/**
 * Browser origins allowed to call the API cross-origin. The site reaches the API
 * through its own /api proxy (same origin), so production needs no entries unless
 * another site must call LYRA from a browser.
 */
export function allowedOrigins(): string[] {
  const raw = process.env.LYRA_ALLOWED_ORIGINS;
  if (raw !== undefined) {
    return raw
      .split(",")
      .map((item) => item.trim().replace(/\/+$/, ""))
      .filter(Boolean);
  }
  return isProduction() ? [] : DEV_ORIGINS;
}
