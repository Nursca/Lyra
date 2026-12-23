import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Local runs read apps/server/.env when present. Deployed environments set variables directly.
const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const { start } = await import("./app.js");

const port = Number(process.env.PORT ?? 4020);
const server = await start(port);
const address = server.address();
const actual = typeof address === "object" && address ? address.port : port;
console.log(`LYRA API listening on http://127.0.0.1:${actual}`);
