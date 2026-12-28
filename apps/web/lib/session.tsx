"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { readSession, signInWithWallet, signOut as endSession, SIGNED_OUT, WalletError, type Session } from "./wallet";

type SessionState = {
  session: Session;
  loaded: boolean;
  busy: boolean;
  error: string | null;
  signIn: () => Promise<Session | null>;
  signOut: () => Promise<void>;
};

const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session>(SIGNED_OUT);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    readSession().then((value) => {
      if (cancelled) return;
      setSession(value);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const signIn = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const value = await signInWithWallet();
      setSession(value);
      return value;
    } catch (caught) {
      setError(caught instanceof WalletError ? caught.message : "Sign-in failed. Try again.");
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  const signOut = useCallback(async () => {
    setSession(await endSession());
  }, []);

  return <SessionContext.Provider value={{ session, loaded, busy, error, signIn, signOut }}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside SessionProvider.");
  return value;
}
