import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { isProduction } from "./config.js";

/**
 * Outbound requests to provider endpoints.
 *
 * A provider types in a URL and LYRA's server calls it, so that URL must never
 * reach LYRA's own network: loopback, private ranges, link-local (cloud metadata),
 * and the like are refused. The check runs on the address the connection actually
 * uses, so a hostname that resolves to a public address at listing time and a
 * private one later (DNS rebinding) is still refused. Redirects are not followed.
 */

export class EndpointError extends Error {}

// Separate lists: a BlockList checks IPv4 addresses against IPv4-mapped IPv6 rules too,
// so one shared list with ::ffff:0:0/96 would block every IPv4 address.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked6.addSubnet(network, prefix, "ipv6");
}

/** Local development and tests may call endpoints on this machine. Never in production. */
export function allowPrivateEndpoints(): boolean {
  return !isProduction() && process.env.LYRA_ALLOW_PRIVATE_ENDPOINTS === "1";
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked4.check(address, "ipv4");
  if (family === 6) {
    const embedded = embeddedIpv4(address);
    if (embedded) return isPublicAddress(embedded);
    return !blocked6.check(address, "ipv6");
  }
  return false;
}

/**
 * The IPv4 address inside an IPv6 address that only wraps one: IPv4-mapped (::ffff:a.b.c.d)
 * or NAT64 (64:ff9b::a.b.c.d, which DNS64 resolvers return for IPv4-only hosts). The wrapped
 * address is what the connection reaches, so it is what gets checked. Null for any other address.
 */
function embeddedIpv4(address: string): string | null {
  const match = /^(::ffff|64:ff9b:):(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(address.toLowerCase());
  if (!match) return null;
  if (match[2]) return match[2];
  const high = parseInt(match[3], 16);
  const low = parseInt(match[4], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** Check the shape of a provider URL without calling it. */
export function checkEndpointUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EndpointError("The endpoint must be a full URL, such as https://api.example.com/v1/quote.");
  }
  const local = allowPrivateEndpoints();
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new EndpointError("The endpoint must use https.");
  if (url.username || url.password) throw new EndpointError("The endpoint URL must not contain credentials.");
  if (url.hash) throw new EndpointError("The endpoint URL must not contain a #fragment.");
  if (url.port && !local && url.port !== "443") throw new EndpointError("The endpoint must be on the standard https port.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !local && !isPublicAddress(host)) throw new EndpointError("The endpoint must be on the public internet.");
  if (!local && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local"))) {
    throw new EndpointError("The endpoint must be on the public internet.");
  }
  if (raw.length > 500) throw new EndpointError("The endpoint URL is too long.");
  return url;
}

function guardedLookup(
  hostname: string,
  options: LookupAllOptions | Record<string, unknown>,
  callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) {
  const wantAll = Boolean((options as { all?: boolean }).all);
  dnsLookup(hostname, { ...(options as object), all: true }, (error, addresses) => {
    if (error) return callback(error, wantAll ? [] : "");
    const list = addresses as LookupAddress[];
    if (!allowPrivateEndpoints() && list.some((item) => !isPublicAddress(item.address))) {
      return callback(Object.assign(new Error(`${hostname} resolves to a private address.`), { code: "EPRIVATE" }), wantAll ? [] : "");
    }
    if (wantAll) return callback(null, list);
    if (!list[0]) return callback(Object.assign(new Error(`${hostname} did not resolve.`), { code: "ENOTFOUND" }), "");
    callback(null, list[0].address, list[0].family);
  });
}

export type EndpointResponse = {
  status: number;
  header: (name: string) => string | null;
  text: string;
  json: unknown;
  latencyMs: number;
};

/** GET a provider endpoint. Never follows redirects; caps time and size. */
export function endpointGet(
  url: URL,
  headers: Record<string, string> = {},
  options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<EndpointResponse> {
  checkEndpointUrl(url.toString());
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? 512 * 1024;
  const client = url.protocol === "https:" ? https : http;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const request = client.request(
      url,
      {
        method: "GET",
        headers: { accept: "application/json", "user-agent": "LYRA-agent/1 (+x402)", ...headers },
        lookup: guardedLookup as never,
        timeout: timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            request.destroy(new EndpointError(`The endpoint answered more than ${Math.round(maxBytes / 1024)} KB.`));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({
            status: response.statusCode ?? 0,
            header: (name) => {
              const value = response.headers[name.toLowerCase()];
              return Array.isArray(value) ? value.join(", ") : (value ?? null);
            },
            text,
            json,
            latencyMs: Date.now() - started,
          });
        });
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(new EndpointError(`The endpoint did not answer within ${timeoutMs / 1000} seconds.`)));
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (error instanceof EndpointError) return reject(error);
      if (error.code === "EPRIVATE") return reject(new EndpointError("The endpoint must be on the public internet."));
      reject(new EndpointError(`Could not reach the endpoint: ${error.code ?? error.message}.`));
    });
    request.end();
  });
}
