import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { serviceOrigin } from "../src/origin.js";

const KEYS = ["LYRA_ORIGIN", "VERCEL", "VERCEL_ENV", "VERCEL_PROJECT_PRODUCTION_URL", "VERCEL_URL", "VERCEL_BRANCH_URL"];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test("on Vercel production the origin is the production domain plus /api", () => {
  delete process.env.LYRA_ORIGIN;
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "production";
  process.env.VERCEL_PROJECT_PRODUCTION_URL = "lyra.example.com";
  process.env.VERCEL_URL = "lyra-abc123.vercel.app";
  assert.equal(serviceOrigin(undefined), "https://lyra.example.com/api");
});

test("on a Vercel preview the origin is the branch URL plus /api", () => {
  delete process.env.LYRA_ORIGIN;
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "preview";
  process.env.VERCEL_BRANCH_URL = "lyra-git-feature.vercel.app";
  assert.equal(serviceOrigin(undefined), "https://lyra-git-feature.vercel.app/api");
});

test("an explicit LYRA_ORIGIN wins over Vercel's URLs", () => {
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "production";
  process.env.VERCEL_PROJECT_PRODUCTION_URL = "lyra.example.com";
  process.env.LYRA_ORIGIN = "https://api.lyra.example/";
  assert.equal(serviceOrigin(undefined), "https://api.lyra.example");
});

test("on Vercel without any URL the origin is a configuration error", () => {
  delete process.env.LYRA_ORIGIN;
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "production";
  delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
  assert.throws(() => serviceOrigin(undefined), /LYRA_ORIGIN/);
});

test("service origin prefers the listening server over the binding", () => {
  process.env.LYRA_ORIGIN = "https://server.internal/";
  assert.equal(serviceOrigin("http://127.0.0.1:9999"), "http://127.0.0.1:9999");
});

test("service origin uses the self binding when the process is not listening", () => {
  process.env.LYRA_ORIGIN = "https://server.internal/";
  assert.equal(serviceOrigin(undefined), "https://server.internal");
  assert.equal(serviceOrigin(""), "https://server.internal");
});

test("service origin falls back to the local API when no binding is set", () => {
  delete process.env.LYRA_ORIGIN;
  delete process.env.VERCEL;
  const port = process.env.PORT;
  delete process.env.PORT;
  try {
    assert.equal(serviceOrigin(undefined), "http://127.0.0.1:4020");
  } finally {
    if (port === undefined) delete process.env.PORT;
    else process.env.PORT = port;
  }
});

test("a protected or misrouted self-call explains what to fix", async () => {
  const { selfCallProblem } = await import("../src/agent.js");
  const url = new URL("https://lyra-team.vercel.app/api/v1/resources/weather/current?place=Lagos");
  assert.match(selfCallProblem(302, url), /Deployment Protection.*LYRA_ORIGIN/);
  assert.match(selfCallProblem(401, url), /LYRA_ORIGIN/);
  assert.match(selfCallProblem(404, url), /404/);
  assert.ok(!selfCallProblem(302, url).includes("place=Lagos"));
});

test("resource URLs keep the /api path of the origin", async () => {
  const { resourceUrl } = await import("../src/agent.js");
  assert.equal(
    resourceUrl("https://lyra-sage.vercel.app/api", "/v1/resources/weather/current").toString(),
    "https://lyra-sage.vercel.app/api/v1/resources/weather/current",
  );
  assert.equal(resourceUrl("https://lyra-sage.vercel.app/api/", "v1/resources/fees").pathname, "/api/v1/resources/fees");
  assert.equal(resourceUrl("http://127.0.0.1:4020", "/v1/resources/fees").toString(), "http://127.0.0.1:4020/v1/resources/fees");
});
