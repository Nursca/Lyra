"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useSession } from "@/lib/session";
import { shortAccount } from "@/lib/wallet";
import type { Listing, ParamSpec } from "@/lib/types";

const CATEGORIES = ["finance", "weather", "research", "data", "maps", "commerce", "developer"];

type Terms = { priceUsdc: string; payTo: string; network: string; latencyMs: number };

const emptyParam = (): ParamSpec => ({ name: "", description: "", required: true, example: "" });

async function send(path: string, method: string, body?: unknown) {
  const response = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, json };
}

/** Sign in with a wallet, list an x402 endpoint, and manage your listings. */
export function ProviderConsole() {
  const { session, loaded, busy, error: signInError, signIn } = useSession();
  const [listings, setListings] = useState<Listing[]>([]);
  const [name, setName] = useState("");
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("data");
  const [tags, setTags] = useState("");
  const [url, setUrl] = useState("");
  const [params, setParams] = useState<ParamSpec[]>([]);
  const [terms, setTerms] = useState<Terms | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const refresh = useCallback(async () => {
    const { ok, json } = await send("/v1/provider/listings", "GET");
    if (ok) setListings(json.listings ?? []);
  }, []);

  useEffect(() => {
    if (session.account) void refresh();
    else setListings([]);
  }, [session.account, refresh]);

  if (!loaded) return null;

  if (!session.account) {
    return (
      <section className="note" style={{ display: "grid", gap: "0.8rem" }}>
        <h2 style={{ margin: 0 }}>List your API</h2>
        <p style={{ margin: 0 }}>
          Run an x402 endpoint on Stellar testnet? Sign in with the Stellar wallet that receives its payments. LYRA checks that the endpoint answers 402 asking for testnet USDC paid to that wallet, then lists it. Agents pay you directly; LYRA takes no cut.
        </p>
        <div>
          <button className="btn" type="button" disabled={busy} onClick={() => void signIn()}>
            {busy ? "Waiting for wallet" : "Sign in with wallet"}
          </button>
        </div>
        {signInError && <p style={{ margin: 0 }}>{signInError}</p>}
      </section>
    );
  }

  const input = { name, summary, description: description || summary, category, tags, url, params: params.filter((param) => param.name.trim()) };

  async function check() {
    setWorking(true);
    setMessage(null);
    setTerms(null);
    const { ok, json } = await send("/v1/provider/listings/check", "POST", input);
    setWorking(false);
    if (ok) setTerms(json.terms);
    else setMessage(json.message ?? "The check failed.");
  }

  async function list() {
    setWorking(true);
    setMessage(null);
    const { ok, json } = await send("/v1/provider/listings", "POST", input);
    setWorking(false);
    if (!ok) {
      setMessage(json.message ?? "Could not list it.");
      return;
    }
    setMessage(`Listed as ${json.listing.slug}.`);
    setTerms(null);
    setName("");
    setSummary("");
    setDescription("");
    setTags("");
    setUrl("");
    setParams([]);
    void refresh();
  }

  async function act(listing: Listing, action: "verify" | "pause" | "resume" | "delete") {
    if (action === "delete" && !window.confirm(`Remove ${listing.name} from the catalogue?`)) return;
    setMessage(null);
    const path = `/v1/provider/listings/${listing.slug}`;
    const result =
      action === "verify"
        ? await send(`${path}/verify`, "POST", {})
        : action === "delete"
          ? await send(path, "DELETE")
          : await send(path, "PATCH", { status: action === "pause" ? "paused" : "active" });
    if (!result.ok) setMessage(result.json.message ?? "That did not work.");
    else if (action === "verify") setMessage(`${listing.name}: terms re-checked at ${result.json.terms.priceUsdc} USDC.`);
    void refresh();
  }

  const setParam = (index: number, change: Partial<ParamSpec>) =>
    setParams((current) => current.map((param, i) => (i === index ? { ...param, ...change } : param)));

  return (
    <section style={{ display: "grid", gap: "2rem" }}>
      <div>
        <p className="kicker">Signed in as {shortAccount(session.account)}</p>
        <h2>Your listings</h2>
        {listings.length === 0 && <p className="quiet">Nothing listed yet.</p>}
        {listings.map((listing) => (
          <article key={listing.slug} className="receipt" style={{ gridTemplateColumns: "1.4fr 0.6fr 1.4fr" }}>
            <div>
              <strong>
                {listing.status === "active" ? <Link href={`/apis/${listing.slug}`}>{listing.name}</Link> : listing.name}
              </strong>
              <p className="quiet" style={{ wordBreak: "break-all" }}>
                {listing.url}
              </p>
            </div>
            <div className="quiet">
              {listing.priceUsdc} USDC · {listing.status}
            </div>
            <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "start" }}>
              <button className="btn" type="button" onClick={() => void act(listing, "verify")}>
                Re-check
              </button>
              <button className="btn" type="button" onClick={() => void act(listing, listing.status === "active" ? "pause" : "resume")}>
                {listing.status === "active" ? "Pause" : "Resume"}
              </button>
              <button className="btn" type="button" onClick={() => void act(listing, "delete")}>
                Remove
              </button>
            </div>
          </article>
        ))}
      </div>

      <form
        className="provider-form"
        onSubmit={(event) => {
          event.preventDefault();
          void (terms ? list() : check());
        }}
      >
        <h2>List an endpoint</h2>
        <p className="quiet" style={{ margin: 0 }}>
          The endpoint must answer GET without payment with HTTP 402 and x402 v2 terms: scheme exact on stellar:testnet, testnet USDC, at most 1 USDC, paid to {shortAccount(session.account)}. LYRA calls it with your examples to check.
        </p>
        <label>
          Endpoint URL
          <input value={url} onChange={(event) => { setUrl(event.target.value); setTerms(null); }} placeholder="https://api.example.com/v1/quote" required />
        </label>
        <label>
          Name
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={60} required />
        </label>
        <label>
          Summary
          <input value={summary} onChange={(event) => setSummary(event.target.value)} maxLength={160} placeholder="One sentence an agent can match on" required />
        </label>
        <label>
          Description (optional)
          <textarea value={description} onChange={(event) => setDescription(event.target.value)} maxLength={1000} rows={3} />
        </label>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: "1rem" }}>
          <label>
            Category
            <select value={category} onChange={(event) => setCategory(event.target.value)}>
              {CATEGORIES.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
          <label>
            Tags
            <input value={tags} onChange={(event) => setTags(event.target.value)} placeholder="quotes, stocks" />
          </label>
        </div>
        <fieldset style={{ display: "grid", gap: "0.6rem", border: 0, padding: 0 }}>
          <legend className="kicker">Query parameters</legend>
          {params.map((param, index) => (
            <div key={index} style={{ display: "grid", gridTemplateColumns: "1fr 2fr 1fr auto auto", gap: "0.6rem", alignItems: "end" }}>
              <label>
                Name
                <input value={param.name} onChange={(event) => { setParam(index, { name: event.target.value }); setTerms(null); }} />
              </label>
              <label>
                What it is
                <input value={param.description} onChange={(event) => setParam(index, { description: event.target.value })} />
              </label>
              <label>
                Example
                <input value={param.example} onChange={(event) => { setParam(index, { example: event.target.value }); setTerms(null); }} />
              </label>
              <label className="check">
                <input type="checkbox" checked={param.required} onChange={(event) => setParam(index, { required: event.target.checked })} />
                Required
              </label>
              <button className="btn" type="button" onClick={() => setParams((current) => current.filter((_, i) => i !== index))}>
                Remove
              </button>
            </div>
          ))}
          {params.length < 6 && (
            <div>
              <button className="btn" type="button" onClick={() => setParams((current) => [...current, emptyParam()])}>
                Add parameter
              </button>
            </div>
          )}
        </fieldset>
        {terms && (
          <p className="note" style={{ margin: 0 }}>
            The endpoint answered 402: {terms.priceUsdc} USDC per call on {terms.network}, paid to {shortAccount(terms.payTo)}, in {terms.latencyMs} ms.
          </p>
        )}
        <div>
          <button className="btn" type="submit" disabled={working}>
            {working ? "Checking" : terms ? `List at ${terms.priceUsdc} USDC` : "Check endpoint"}
          </button>
        </div>
        {message && <p className="note" style={{ margin: 0 }}>{message}</p>}
      </form>
    </section>
  );
}
