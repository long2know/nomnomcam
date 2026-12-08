import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  AccountPreferencesV1, AuthChallengeV1, AuthSessionV1, AuthVerificationV1,
  CodeRequestV1, CodeVerificationV1, CopilotStatusV1, CsrfToken,
} from "./generated/types.gen";
import { ApiError, privateChangeChannel, webApi, type ApiOptions, type ApiPath } from "./web-api";
import { connectionEvent, connectionFor, sameConnection } from "./inference-selection";

type Session =
  | { kind: "idle" | "loading" | "offline" }
  | { kind: "guest"; available: boolean }
  | { kind: "signedIn"; timeZone: string; available: boolean };

type SessionContextValue = {
  session: Session;
  privateEpoch: number;
  privateSignal: AbortSignal;
  notice: "signedOut" | "deleted" | null;
  refresh: () => Promise<Session>;
  requestCode: (body: CodeRequestV1) => Promise<AuthChallengeV1>;
  verifyCode: (body: CodeVerificationV1) => Promise<void>;
  savePreferences: (body: AccountPreferencesV1) => Promise<void>;
  signOut: () => Promise<void>;
  deleteAccount: (body: CodeVerificationV1) => Promise<void>;
  privateRequest: <T>(path: ApiPath, options?: ApiOptions) => Promise<T>;
  readCopilotStatus: (signal: AbortSignal) => Promise<CopilotStatusV1>;
};

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ connect, children }: { connect: boolean; children: ReactNode }) {
  const [session, setSession] = useState<Session>({ kind: "idle" });
  const [privateEpoch, setPrivateEpoch] = useState(0);
  const [notice, setNotice] = useState<SessionContextValue["notice"]>(null);
  const current = useRef(session);
  const csrf = useRef<CsrfToken | undefined>(undefined);
  const scope = useRef(new AbortController());
  const copilotOwner = useRef<string | undefined>(undefined);
  const bootstrap = useRef<Promise<Session> | null>(null);
  const changes = useRef<BroadcastChannel | null>(null);

  const publish = useCallback((next: Session) => {
    current.current = next;
    setSession(next);
  }, []);

  const purge = useCallback(() => {
    csrf.current = undefined;
    copilotOwner.current = undefined;
    scope.current.abort();
    scope.current = new AbortController();
    setPrivateEpoch((epoch) => epoch + 1);
  }, []);

  const refresh = useCallback((indicateLoading = true): Promise<Session> => {
    if (bootstrap.current) return bootstrap.current;
    if (current.current.kind === "signedIn") {
      purge();
      indicateLoading = true;
    }
    if (indicateLoading) publish({ kind: "loading" });
    csrf.current = undefined;
    const task = (async (): Promise<Session> => {
      try {
        const data = await webApi<AuthSessionV1>("/api/v1/auth/session");
        const next: Session = data.authenticated && data.timeZone
          ? { kind: "signedIn", timeZone: data.timeZone, available: data.available }
          : { kind: "guest", available: data.available && !!data.csrfToken };
        csrf.current = data.csrfToken ?? undefined;
        if (next.kind === "signedIn") setNotice(null);
        publish(next);
        return next;
      } catch {
        const offline = { kind: "offline" } as const;
        publish(offline);
        return offline;
      } finally {
        bootstrap.current = null;
      }
    })();
    bootstrap.current = task;
    return task;
  }, [publish, purge]);

  useEffect(() => {
    if (connect && (current.current.kind === "idle" || current.current.kind === "offline")) void refresh();
  }, [connect, refresh]);

  useEffect(() => {
    if (!privateChangeChannel || typeof window === "undefined" || typeof BroadcastChannel === "undefined") return;
    let channel: BroadcastChannel;
    try { channel = new BroadcastChannel(privateChangeChannel); } catch { return; }
    changes.current = channel;
    let receiving = false;
    const relay = () => { if (!receiving) channel.postMessage("connection"); };
    channel.onmessage = ({ data }) => {
      if (data === "identity" && current.current.kind === "signedIn") void refresh();
      if (data !== "connection") return;
      receiving = true;
      try { window.dispatchEvent(new Event(connectionEvent)); } finally { receiving = false; }
    };
    window.addEventListener(connectionEvent, relay);
    return () => { window.removeEventListener(connectionEvent, relay); changes.current = null; channel.close(); };
  }, [refresh]);

  const identityRequest = useCallback(async <T,>(path: ApiPath, options: ApiOptions): Promise<T> => {
    try {
      return await webApi<T>(path, options, csrf.current);
    } catch (error) {
      if (error instanceof ApiError && ["authentication_required", "invalid_csrf", "bootstrap_required"].includes(error.code)) {
        await refresh(false);
      }
      throw error;
    }
  }, [refresh]);

  const signedRequest = useCallback(async <T,>(path: ApiPath, options: ApiOptions = {}): Promise<T> => {
    if (current.current.kind !== "signedIn") throw new ApiError(401, "authentication_required");
    const signal = options.signal ? AbortSignal.any([options.signal, scope.current.signal]) : scope.current.signal;
    const result = await identityRequest<T>(path, { ...options, signal });
    signal.throwIfAborted();
    return result;
  }, [identityRequest]);

  const readCopilotStatus = useCallback(async (signal: AbortSignal) => {
    const status = await signedRequest<CopilotStatusV1>("/api/v1/account/copilot", { signal });
    const id = typeof status.accountId === "string" && /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(status.accountId)
      ? status.accountId : undefined;
    if (copilotOwner.current && copilotOwner.current !== id) {
      changes.current?.postMessage("identity");
      await refresh();
      throw new ApiError(409, "account_changed");
    }
    copilotOwner.current = id;
    return { ...status, accountId: id };
  }, [signedRequest, refresh]);

  const privateRequest = useCallback(async <T,>(path: ApiPath, options: ApiOptions = {}): Promise<T> => {
    const connection = options.inference?.provider === "github-copilot" ? options.inference : options.copilotConnection;
    if (options.method !== "POST" || !connection) return signedRequest<T>(path, options);
    // A server restart can change notebook funding while the browser is showing consent.
    // Check signed local status, never GitHub, before releasing the approved inputs.
    const signal = options.signal ? AbortSignal.any([options.signal, scope.current.signal]) : scope.current.signal;
    const status = await readCopilotStatus(signal);
    signal.throwIfAborted();
    if (!sameConnection(connection, connectionFor(status, connection.source))) {
      if (typeof window !== "undefined") window.dispatchEvent(new Event(connectionEvent));
      throw new ApiError(409, connection.source === "notebook" ? "copilot_notebook_unavailable" : "copilot_not_connected");
    }
    return signedRequest<T>(path, { ...options, signal });
  }, [readCopilotStatus, signedRequest]);

  const verifyCode = async (body: CodeVerificationV1) => {
    await identityRequest<AuthVerificationV1>("/api/v1/auth/verify", { method: "POST", body });
    changes.current?.postMessage("identity");
    if ((await refresh()).kind !== "signedIn") throw new ApiError(0, "session_not_confirmed");
  };

  const savePreferences = async (body: AccountPreferencesV1) => {
    const saved = await privateRequest<AccountPreferencesV1>("/api/v1/account/preferences", { method: "PATCH", body });
    if (current.current.kind === "signedIn") publish({ ...current.current, timeZone: saved.timeZone });
  };

  const endSession = async (reason: "signedOut" | "deleted", body?: CodeVerificationV1) => {
    if (reason === "deleted") {
      await privateRequest<void>("/api/v1/account", { method: "DELETE", body });
    } else {
      await privateRequest<void>("/api/v1/auth/sign-out", { method: "POST" });
    }
    // Discard the old cookie identity's UI and abort outstanding reads before rebootstrap.
    changes.current?.postMessage("identity");
    purge();
    publish({ kind: "loading" });
    setNotice(reason);
    await refresh();
  };

  return (
    <SessionContext.Provider value={{
      session, privateEpoch, privateSignal: scope.current.signal, notice, refresh, privateRequest, readCopilotStatus, verifyCode, savePreferences,
      requestCode: (body) => body.purpose === "delete_account"
        ? privateRequest<AuthChallengeV1>("/api/v1/auth/code", { method: "POST", body })
        : identityRequest<AuthChallengeV1>("/api/v1/auth/code", { method: "POST", body }),
      signOut: () => endSession("signedOut"),
      deleteAccount: (body) => endSession("deleted", body),
    }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error("Missing session provider.");
  return value;
}
