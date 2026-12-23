import assert from "node:assert/strict";
import { test } from "node:test";
import { interpret } from "../src/intent.js";

test("weather place ignores trailing time phrases", () => {
  for (const [text, place] of [
    ["What's the weather in Lagos right now?", "Lagos"],
    ["weather in Nairobi today", "Nairobi"],
    ["What is the temperature in Abuja at the moment?", "Abuja"],
    ["forecast for Port Harcourt", "Port Harcourt"],
  ] as const) {
    const intent = interpret(text);
    assert.equal(intent.kind, "weather", text);
    assert.equal(intent.kind === "weather" ? intent.place : "", place, text);
  }
});
