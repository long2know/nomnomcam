import { Link } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Text } from "react-native";
import { usePalette } from "./appearance";
import type { CopilotStatusV1 } from "./generated/types.gen";
import { useSession } from "./session";
import { Action, ActionGroup, Body, Card, Heading, Message } from "./ui";
import { ApiError } from "./web-api";

const connectionPath = "/api/v1/account/copilot" as const;
const verificationUri = "https://github.com/login/device";
const revocationHelp = "https://docs.github.com/en/apps/using-github-apps/reviewing-and-revoking-authorization-of-github-apps";
const connectionChanged = "nomnomcam:copilot-connection-changed";

const reasons: Record<NonNullable<CopilotStatusV1["reason"]>, string> = {
  approval_in_another_session: "Approval was started in another signed-in browser session. Finish it there or disconnect here to start over.",
  authorization_invalid: "GitHub authorization could not be verified. Connect again to continue.",
  authorization_unavailable: "GitHub is temporarily unavailable. This approval will retry before its code expires.",
  configuration_changed: "This notebook’s GitHub App has changed. Connect again to continue.",
  configuration_missing: "GitHub Copilot is enabled but not configured. Ask the notebook operator to set NomNomCam__Copilot__ClientId to the GitHub App’s public Client ID (not its App ID) and restart.",
  connection_expired: "Your GitHub authorization expired. Connect again to continue.",
  denied: "GitHub approval was declined. You can connect again to get a new code.",
  expired: "The GitHub code expired. Connect again to get a new code.",
  sso_required: "GitHub requires organization sign-in. Start a GitHub SSO session for your organization and reconnect.",
};

type Operation = "status" | "connect" | "poll" | "cancel" | "disconnect";

export function CopilotConnectionSettings({ disabled }: { disabled: boolean }) {
  const { privateRequest } = useSession();
  const colors = usePalette();
  const [status, setStatus] = useState<CopilotStatusV1>();
  const [working, setWorking] = useState<Operation>();
  const [failure, setFailure] = useState<{ message: string; retryAt?: number }>();
  const current = useRef<CopilotStatusV1 | undefined>(undefined);
  const inFlight = useRef<AbortController | undefined>(undefined);
  const publish = useCallback((next: CopilotStatusV1, disconnected = false) => {
    const previous = current.current;
    current.current = next;
    setStatus(next);
    if (Platform.OS === "web" && typeof window !== "undefined" &&
        (disconnected || (previous && (previous.status === "connected") !== (next.status === "connected")))) {
      window.dispatchEvent(new Event(connectionChanged));
    }
  }, []);

  const run = useCallback(async (operation: Operation) => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const { signal } = controller;
    setWorking(operation);
    setFailure(undefined);
    try {
      if (operation === "disconnect" || operation === "cancel") {
        await privateRequest<void>(operation === "disconnect" ? connectionPath : `${connectionPath}/challenge`,
          { method: "DELETE", signal });
        const next = current.current?.status === "disabled" ? "disabled" : "not_connected";
        publish({ status: next, canDisconnect: false }, operation === "disconnect");
      }
      const state = operation === "connect" || operation === "poll"
        ? await privateRequest<CopilotStatusV1>(`${connectionPath}/${operation}`, { method: "POST", signal })
        : await privateRequest<CopilotStatusV1>(connectionPath, { signal });
      signal.throwIfAborted();
      publish(state);
    } catch (error) {
      if (!signal.aborted) {
        const retryAt = error instanceof ApiError ? error.retryAt : undefined;
        const message = error instanceof ApiError && error.status === 429
          ? "Too many GitHub connection requests. Wait before trying again."
          : operation === "poll"
            ? "Can’t check GitHub approval right now. We’ll retry while the code is valid."
            : "Can’t update the GitHub connection right now. Check the notebook’s setup or try again.";
        setFailure({ message, retryAt });
      }
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = undefined;
        setWorking(undefined);
      }
    }
  }, [privateRequest, publish]);

  useEffect(() => {
    void run("status");
    const refresh = () => { if (!inFlight.current) void run("status"); };
    if (Platform.OS === "web" && typeof window !== "undefined") window.addEventListener(connectionChanged, refresh);
    return () => {
      inFlight.current?.abort();
      inFlight.current = undefined;
      if (Platform.OS === "web" && typeof window !== "undefined") window.removeEventListener(connectionChanged, refresh);
    };
  }, [run]);

  useEffect(() => {
    if (status?.status !== "pending" || working || disabled) return;
    const wait = Math.max(1000 * (status.challenge?.pollAfterSeconds ?? 2), failure ? 5000 : 1000,
      (failure?.retryAt ?? 0) - Date.now());
    const poll = setTimeout(() => void run("poll"), wait);
    return () => clearTimeout(poll);
  }, [status, working, failure, disabled, run]);

  useEffect(() => {
    if (status?.status !== "pending" || !status.challenge) return;
    const expires = setTimeout(() => {
      if (current.current === status) publish({ status: "not_connected", canDisconnect: status.canDisconnect, reason: "expired" });
    }, status.challenge.expiresInSeconds * 1000);
    return () => clearTimeout(expires);
  }, [status, publish]);

  const busy = disabled || working === "connect" || working === "cancel" || working === "disconnect";
  const anotherSession = status?.reason === "approval_in_another_session";
  const displayChallenge = status?.status === "pending" && status.challenge?.verificationUri === verificationUri &&
    /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(status.challenge.userCode) ? status.challenge : null;

  return (
    <Card>
      <Heading level={2}>GitHub Copilot</Heading>
      <Body>Connecting does not send diary data. GitHub authorization stays on this notebook’s server. If you choose and approve a Copilot request, GitHub processes only the inputs listed for that action. The request may use Copilot credits or count toward your plan’s usage limits.</Body>
      {status?.status === "disabled" && status.reason !== "configuration_missing" && (
        <Message>GitHub Copilot isn’t enabled for this notebook. Your usual email sign-in and local options are unchanged.</Message>
      )}
      {status?.status === "connected" && <Message>GitHub authorization is connected.</Message>}
      {status?.status === "reconnect_required" && <Message>Reconnect GitHub Copilot to use it again.</Message>}
      {status?.status === "not_connected" && !status.reason && <Message>GitHub Copilot is not connected.</Message>}
      {working === "status" && !status && <Message>Checking connection…</Message>}
      {status?.reason && <Message error={status.reason !== "approval_in_another_session"}>{reasons[status.reason]}</Message>}
      {failure && <Message error>{failure.message}</Message>}
      {displayChallenge && (
        <>
          <Body>Enter this one-time code on GitHub in the new tab. Come back here after you approve.</Body>
          <Text selectable style={{ color: colors.neutralForeground1, fontSize: 22, fontWeight: "700" }}>
            {displayChallenge.userCode}
          </Text>
          <Link href={verificationUri} target="_blank" rel="noopener noreferrer"
            style={{ color: colors.brandForeground, textDecorationLine: "underline" }}>
            Open github.com/login/device
          </Link>
          <Message>Waiting for GitHub approval…</Message>
        </>
      )}
      <ActionGroup>
        {(status?.status === "not_connected" || status?.status === "reconnect_required") && !anotherSession && (
          <Action onPress={() => void run("connect")} disabled={busy}>
            {status.status === "reconnect_required" ? "Reconnect GitHub Copilot" : "Connect GitHub Copilot"}
          </Action>
        )}
        {status?.status === "pending" && (
          <Action variant="secondary" onPress={() => void run("cancel")} disabled={busy}>Cancel GitHub approval</Action>
        )}
        {status?.canDisconnect && status.status !== "pending" && (
          <Action variant="secondary" onPress={() => void run("disconnect")} disabled={busy}>Disconnect GitHub Copilot</Action>
        )}
        {!status && failure && (
          <Action variant="secondary" onPress={() => void run("status")} disabled={busy}>Check connection again</Action>
        )}
      </ActionGroup>
      {status && status.status !== "pending" && (status.status !== "disabled" || status.canDisconnect) && (
        <Body>
          Disconnect clears authorization in this notebook only. It does not erase prior backups. To revoke access at GitHub, see{" "}
          <Link href={revocationHelp} target="_blank" rel="noopener noreferrer"
            style={{ color: colors.brandForeground, textDecorationLine: "underline" }}>GitHub’s revocation instructions</Link>.
        </Body>
      )}
    </Card>
  );
}
