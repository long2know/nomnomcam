import { Link } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Text } from "react-native";
import { usePalette } from "./appearance";
import { diaryHref } from "./diary-routes";
import type { CopilotStatusV1 } from "./generated/types.gen";
import { connectionEvent, connectionFor, connectionLabel, notebookUnavailable, notifyConnectionChange, personalSetup } from "./inference-selection";
import { useSession } from "./session";
import { Action, ActionGroup, Body, Card, Heading, Message } from "./ui";
import { ApiError } from "./web-api";

const connectionPath = "/api/v1/account/copilot" as const;
const verificationUri = "https://github.com/login/device";
const revocationHelp = "https://docs.github.com/en/apps/using-github-apps/reviewing-and-revoking-authorization-of-github-apps";
const notebookGuide = "https://github.com/long2know/nomnomcam/blob/main/docs/github-copilot-connection.md#set-up-notebook-copilot";

const reasons: Record<NonNullable<CopilotStatusV1["reason"]>, string> = {
  approval_in_another_session: "Approval was started in another signed-in browser session. Finish it there or disconnect here to start over.",
  authorization_invalid: "GitHub authorization could not be verified. Connect again to continue.",
  authorization_unavailable: "GitHub is temporarily unavailable. This approval will retry before its code expires.",
  configuration_changed: "This notebook’s GitHub App has changed. Connect again to continue.",
  configuration_missing: `My Copilot was enabled without a valid public Client ID. ${personalSetup}`,
  connection_expired: "Your GitHub authorization expired. Connect again to continue.",
  denied: "GitHub approval was declined. You can connect again to get a new code.",
  expired: "The GitHub code expired. Connect again to get a new code.",
  sso_required: "GitHub requires organization sign-in. Start a GitHub SSO session for your organization and reconnect.",
};

type Operation = "status" | "connect" | "poll" | "cancel" | "disconnect";

export function CopilotConnectionSettings({ disabled }: { disabled: boolean }) {
  const { privateRequest, readCopilotStatus } = useSession();
  const colors = usePalette();
  const [status, setStatus] = useState<CopilotStatusV1>();
  const [working, setWorking] = useState<Operation>();
  const [setup, setSetup] = useState(false);
  const [polling, setPolling] = useState(false);
  const [failure, setFailure] = useState<{ message: string; retryAt?: number }>();
  const current = useRef<CopilotStatusV1 | undefined>(undefined);
  const inFlight = useRef<AbortController | undefined>(undefined);
  const publish = useCallback((state: CopilotStatusV1, personalOnly = false, disconnected = false) => {
    const previous = current.current;
    const next = personalOnly ? { ...state, notebook: previous?.notebook, accountId: previous?.accountId } : state;
    current.current = next;
    setStatus(next);
    if (next.status !== "pending") setPolling(false);
    const personalChanged = disconnected || previous && (previous.status === "connected") !== (next.status === "connected");
    const notebookChanged = previous && (previous.notebook?.available !== next.notebook?.available || previous.notebook?.billing !== next.notebook?.billing);
    if (personalChanged || notebookChanged) notifyConnectionChange(personalChanged && notebookChanged ? undefined : personalChanged ? "personal" : "notebook");
  }, []);

  const run = useCallback(async (operation: Operation) => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const { signal } = controller;
    setWorking(operation);
    setFailure(undefined);
    if (operation === "poll") setPolling(true);
    if (operation === "cancel" || operation === "disconnect") setPolling(false);
    try {
      if (operation === "disconnect" || operation === "cancel") {
        await privateRequest<void>(operation === "disconnect" ? connectionPath : `${connectionPath}/challenge`,
          { method: "DELETE", signal });
        signal.throwIfAborted();
        const next = current.current?.status === "disabled" ? "disabled" : "not_connected";
        publish({ status: next, canDisconnect: false }, true, operation === "disconnect");
      }
      const personalOnly = operation === "connect" || operation === "poll";
      const state = personalOnly
        ? await privateRequest<CopilotStatusV1>(`${connectionPath}/${operation}`, { method: "POST", signal })
        : await readCopilotStatus(signal);
      signal.throwIfAborted();
      if (personalOnly) setPolling(state.status === "pending");
      publish(state, personalOnly);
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
  }, [privateRequest, readCopilotStatus, publish]);

  useEffect(() => {
    void run("status");
    const refresh = () => { if (!inFlight.current) void run("status"); };
    if (Platform.OS === "web" && typeof window !== "undefined") window.addEventListener(connectionEvent, refresh);
    return () => {
      inFlight.current?.abort();
      inFlight.current = undefined;
      if (Platform.OS === "web" && typeof window !== "undefined") window.removeEventListener(connectionEvent, refresh);
    };
  }, [run]);

  useEffect(() => {
    if (!polling || status?.status !== "pending" || working || disabled) return;
    const wait = Math.max(1000 * (status.challenge?.pollAfterSeconds ?? 2), failure ? 5000 : 1000,
      (failure?.retryAt ?? 0) - Date.now());
    const poll = setTimeout(() => void run("poll"), wait);
    return () => clearTimeout(poll);
  }, [status, working, failure, disabled, polling, run]);

  useEffect(() => {
    if (status?.status !== "pending" || !status.challenge) return;
    const expires = setTimeout(() => {
      if (current.current === status) publish({ status: "not_connected", canDisconnect: status.canDisconnect, reason: "expired" }, true);
    }, status.challenge.expiresInSeconds * 1000);
    return () => clearTimeout(expires);
  }, [status, publish]);

  const busy = disabled || working === "connect" || working === "cancel" || working === "disconnect";
  const anotherSession = status?.reason === "approval_in_another_session";
  const displayChallenge = status?.status === "pending" && status.challenge?.verificationUri === verificationUri &&
    /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(status.challenge.userCode) ? status.challenge : null;
  const notebook = status && connectionFor(status, "notebook");

  return (
    <Card>
      <Heading level={2}>GitHub Copilot</Heading>
      <Body>Local · Ollama is the default. Signing in or connecting does not send diary data. If you choose a Copilot connection, select a model and approve a request, GitHub processes only the inputs listed for that action. The request may use Copilot credits on the indicated plan.</Body>
      <Body>In Add Meal, open Photo model, Chat model or another tool’s model settings to choose a connection and check its models.</Body>
      <Action href={diaryHref("/add-meal")} variant="nav">Choose models in Add Meal</Action>
      <Heading level={3}>Notebook Copilot</Heading>
      <Body>The notebook operator can authorize your NomNomCam account to use a server-managed connection. This is separate from connecting your GitHub account.</Body>
      {status && <Message>{notebook ? `${connectionLabel(notebook)}. Available for you to check models.` : notebookUnavailable}</Message>}
      {status && <Action variant="nav" expanded={setup} onPress={() => setSetup(!setup)}>Notebook operator setup</Action>}
      {status && setup && <>
        {status.accountId && <Body>Your own NomNomCam account ID (non-secret, for the operator): <Text selectable>{status.accountId}</Text></Body>}
        <Body>For your own seat, use deploy/compose.copilot-owner.yaml with your own ID. It needs no GitHub App registration and does not share a personal seat.</Body>
        <Body>For an eligible organization’s GitHub App installation, use deploy/compose.copilot-org.yaml and set NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS to fund selected accounts.</Body>
        <Body>To fund all verified signed-in accounts instead, use only deploy/compose.copilot-org-all.yaml with the base Compose file. Leave the account list unset, not empty. Every current and future verified signup can spend the organization’s credits, even if they aren’t an organization member.</Body>
        <Body>Follow the operator guide to provision the required secret file on the server. Never paste a token or private key here.</Body>
        <Link href={notebookGuide} target="_blank" rel="noopener noreferrer"
          style={{ color: colors.brandForeground, textDecorationLine: "underline" }}>Notebook Copilot operator guide</Link>
      </>}
      <Heading level={3}>My Copilot</Heading>
      <Body>The operator or publisher registers one device-flow GitHub App for the deployment, not one per person. Each user approves a device code at GitHub to use their own plan. One person’s approval never connects anyone else. There’s no chat credential to paste, and the server won’t use a GitHub CLI login. Disconnecting affects only My Copilot.</Body>
      {status?.status === "disabled" && status.reason !== "configuration_missing" && (
        <Message>{`My Copilot isn’t enabled. ${personalSetup} Your email sign-in and local options are unchanged.`}</Message>
      )}
      {status?.status === "connected" && <Message>Your GitHub account is connected to My Copilot.</Message>}
      {status?.status === "reconnect_required" && <Message>Reconnect your GitHub account to use My Copilot again.</Message>}
      {status?.status === "not_connected" && !status.reason && <Message>My Copilot is not connected.</Message>}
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
            {status.status === "reconnect_required" ? "Reconnect my GitHub account" : "Connect my GitHub account"}
          </Action>
        )}
        {status?.status === "pending" && (
          <Action variant="secondary" onPress={() => void run("cancel")} disabled={busy}>Cancel GitHub approval</Action>
        )}
        {displayChallenge && !polling && <Action variant="secondary" onPress={() => void run("poll")} disabled={disabled || !!working}>Check GitHub approval</Action>}
        {status?.canDisconnect && status.status !== "pending" && (
          <Action variant="secondary" onPress={() => void run("disconnect")} disabled={busy}>Disconnect My Copilot</Action>
        )}
        {failure && working !== "poll" && (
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
