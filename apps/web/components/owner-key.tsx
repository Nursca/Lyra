"use client";

import { useState } from "react";
import { setOwnerKey } from "@/lib/owner";

/** Shown when the API answers 401: spending and policy changes need the account owner's key. */
export function OwnerKeyPrompt({ onSaved }: { onSaved: () => void }) {
  const [value, setValue] = useState("");
  return (
    <form
      className="note"
      style={{ display: "grid", gap: "0.6rem" }}
      onSubmit={(event) => {
        event.preventDefault();
        setOwnerKey(value);
        onSaved();
      }}
    >
      <label>
        Only the account owner can spend or change the policy. Enter the owner key to continue.
        <input type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)} />
      </label>
      <button className="btn" type="submit" disabled={!value.trim()}>
        Use key for this tab
      </button>
    </form>
  );
}
