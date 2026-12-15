import {
  createContext,
  use,
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from "react";

import { ApiError, get, type ServerTimed } from "@/lib/api";
import { forgetAccount, recallMe, rememberMe } from "@/lib/last-known";

/**
 * Who the browser is, as far as the server is concerned.
 *
 * `authenticated` with a null handle is a real, ordinary state and not an
 * error: an account exists from the moment its email is verified, before its
 * owner has picked a handle. Such a user is signed in but appears nowhere
 * public, and every screen that leads somewhere public has to send them to
 * claim one first.
 */
export type Auth =
  | { status: "loading" }
  | { status: "anonymous" }
  | { status: "authenticated"; handle: string | null };

export type AuthValue = Auth & {
  /** Re-ask the server. Called after signing in, out, or claiming a handle. */
  refresh: () => Promise<void>;
};

const AuthContext = createContext<AuthValue | null>(null);

export function useAuth(): AuthValue {
  const value = use(AuthContext);
  if (!value) throw new Error("useAuth must be used inside <AuthProvider>");
  return value;
}

/**
 * Fetches the session once at mount and hands it down.
 *
 * `value` exists so a test can render a route at a chosen auth state without
 * standing up a fake server — the states worth testing are mostly the ones
 * that are awkward to reach, `loading` above all.
 */
export function AuthProvider({
  children,
  value,
}: {
  children: ReactNode;
  value?: AuthValue;
}) {
  const fetched = useFetchedAuth(value !== undefined);
  return <AuthContext value={value ?? fetched}>{children}</AuthContext>;
}

/** The first wait before asking again after a read that did not get through. */
export const RETRY_FIRST_MS = 2_000;
export const RETRY_MAX_MS = 60_000;

function useFetchedAuth(disabled: boolean): AuthValue {
  const [auth, setAuth] = useState<Auth>({ status: "loading" });

  /**
   * Asks the server, and reports whether the answer was a real one.
   *
   * Only a 401 means nobody is signed in. A request that never arrived, or a
   * server having a bad moment, says nothing about who this is — so the last
   * answer stands, and the caller keeps asking.
   */
  const check = useCallback(async (): Promise<boolean> => {
    try {
      const me = await get<ServerTimed & { handle: string | null }>("/api/me");
      rememberMe({ handle: me.handle });
      setAuth({ status: "authenticated", handle: me.handle });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        forgetAccount();
        setAuth({ status: "anonymous" });
        return true;
      }
      const known = recallMe();
      setAuth(
        known ? { status: "authenticated", handle: known.handle } : { status: "anonymous" },
      );
      return false;
    }
  }, []);

  const refresh = useCallback(async () => {
    await check();
  }, [check]);

  // Asked at mount, and again — backing off — until a real answer arrives.
  // The connection coming back is the best moment, so it is also asked then.
  useEffect(() => {
    if (disabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = RETRY_FIRST_MS;

    const attempt = async () => {
      clearTimeout(timer);
      const settled = await check();
      if (cancelled || settled) return;
      timer = setTimeout(() => void attempt(), wait);
      wait = Math.min(wait * 2, RETRY_MAX_MS);
    };
    const online = () => {
      wait = RETRY_FIRST_MS;
      void attempt();
    };

    void attempt();
    window.addEventListener("online", online);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("online", online);
    };
  }, [disabled, check]);

  return { ...auth, refresh };
}
