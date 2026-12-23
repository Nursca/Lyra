"use client";

const KEY = "lyra.ownerKey";

/** The owner key lives in this tab's sessionStorage only and is sent as a bearer token. */
export function getOwnerKey(): string {
  if (typeof window === "undefined") return "";
  return window.sessionStorage.getItem(KEY) ?? "";
}

export function setOwnerKey(value: string) {
  const trimmed = value.trim();
  if (trimmed) window.sessionStorage.setItem(KEY, trimmed);
  else window.sessionStorage.removeItem(KEY);
}

export function ownerHeaders(): Record<string, string> {
  const key = getOwnerKey();
  return key ? { authorization: `Bearer ${key}` } : {};
}
