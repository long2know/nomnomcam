import { useEffect, useRef, useState } from "react";
import { Field } from "./fields";
import type { AuthChallengeV1, CodeRequestV1, CodeVerificationV1 } from "./generated/types.gen";
import { useSession } from "./session";
import { Action, ActionGroup, Caption, Message } from "./ui";
import { ApiError } from "./web-api";

type RequestedCode = Pick<AuthChallengeV1, "challengeId"> & { expiresAt: number };

export function useAccountTask() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  const run = async (task: () => Promise<void>, onError?: (error: unknown) => void) => {
    if (active.current) return;
    active.current = true;
    setPending(true);
    setError("");
    try {
      await task();
    } catch (failure) {
      onError?.(failure);
      setError(accountError(failure));
    } finally {
      active.current = false;
      setPending(false);
    }
  };
  return { pending, error, run };
}

export function AccountCode({ purpose, onVerified, onCancel }: {
  purpose: NonNullable<CodeRequestV1["purpose"]>;
  onVerified: (body: CodeVerificationV1) => Promise<void>;
  onCancel?: () => void;
}) {
  const { requestCode } = useSession();
  const { pending, error, run } = useAccountTask();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<RequestedCode | null>(null);
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const deleting = purpose === "delete_account";
  const expiresAt = challenge?.expiresAt ?? 0;
  const wait = remainingSeconds(retryAt, now);
  const lifetime = remainingSeconds(expiresAt, now);
  const validEmail = /^[^\s@]+@[^\s@]+$/.test(email.trim());

  useEffect(() => {
    if (Math.max(retryAt, expiresAt) <= Date.now()) return;
    const timer = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= Math.max(retryAt, expiresAt)) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAt, expiresAt]);

  const send = () => {
    if (!validEmail || Date.now() < retryAt) return;
    void run(async () => {
      const started = Date.now();
      const result = await requestCode({ email: email.trim(), ...(deleting ? { purpose } : {}) });
      setChallenge({ challengeId: result.challengeId, expiresAt: started + result.expiresInSeconds * 1000 });
      setCode("");
      setNow(Date.now());
      setRetryAt(Date.now() + 60_000);
    }, (failure) => {
      if (failure instanceof ApiError && failure.status === 429) {
        setNow(Date.now());
        setRetryAt(failure.retryAt ?? Date.now() + 60_000);
      }
    });
  };

  const verify = () => {
    if (!challenge || !/^[0-9]{6}$/.test(code) || Date.now() >= challenge.expiresAt) return;
    void run(() => onVerified({ challengeId: challenge.challengeId, code }));
  };

  return (
    <>
      <Field
        label={deleting ? "Account email" : "Email address"}
        inputMode="email"
        autoComplete="email"
        maxLength={320}
        editable={!pending && !challenge}
        value={email}
        onChangeText={setEmail}
      />
      {challenge && (
        <>
          <Message>Code requested. Check your email for six digits.</Message>
          <Field
            key={challenge.challengeId}
            label="Six-digit code"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            maxLength={6}
            editable={!pending && lifetime > 0}
            value={code}
            onChangeText={(text) => setCode(text.replace(/[^0-9]/g, ""))}
          />
          <Caption>{lifetime > 0 ? `Code expires in ${timerText(lifetime)}.` : "This code has expired. Request a new one."}</Caption>
        </>
      )}
      {wait > 0 && <Caption>Request another code in {timerText(wait)}.</Caption>}
      {error && <Message error>{error}</Message>}
      <ActionGroup>
        {challenge && (
          <Action
            onPress={verify}
            variant={deleting ? "danger" : "primary"}
            disabled={pending || code.length !== 6 || lifetime === 0}
          >
            {deleting ? "Permanently delete account" : "Verify and sign in"}
          </Action>
        )}
        <Action variant={challenge ? "secondary" : "primary"} onPress={send} disabled={!validEmail || pending || wait > 0}>
          {challenge ? "Request another code" : "Request email code"}
        </Action>
        {challenge && !deleting && (
          <Action variant="nav" onPress={() => { setChallenge(null); setCode(""); }} disabled={pending}>Change email</Action>
        )}
        {onCancel && <Action variant="secondary" onPress={onCancel} disabled={pending}>Cancel deletion</Action>}
      </ActionGroup>
      {pending && <Message>Waiting for the server…</Message>}
    </>
  );
}

function accountError(error: unknown) {
  const code = error instanceof ApiError ? error.code : "";
  switch (code) {
    case "invalid_challenge": return "This code couldn’t be verified. Check it or request a new code.";
    case "invalid_time_zone": return "Use a recognized IANA time zone, such as America/New_York.";
    case "rate_limited": return "Too many code requests. Wait before trying again.";
    case "authentication_required": return "Your session ended. Sign in again to continue.";
    case "auth_unavailable": return "Email sign-in is unavailable right now. You can still try the guest sample.";
    case "invalid_origin": return "Open the notebook at its original address and try again.";
    case "invalid_csrf":
    case "bootstrap_required": return "The connection changed. Try again after reconnecting.";
    case "offline": return "Couldn’t reach the notebook. Check your connection and try again.";
    case "session_not_confirmed": return "The code was accepted, but the session couldn’t be confirmed. Reconnect to check.";
    case "invalid_request": return "Check the information you entered and try again.";
    default: return "The request didn’t complete. Please try again.";
  }
}

function remainingSeconds(deadline: number, now: number) {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

function timerText(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes ? `${minutes}m ${rest}s` : `${rest}s`;
}
