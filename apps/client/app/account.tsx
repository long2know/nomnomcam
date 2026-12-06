import { useState } from "react";
import { AccountCode, useAccountTask } from "../src/account-code";
import { diaryHref } from "../src/diary-routes";
import { Field } from "../src/fields";
import { useSession } from "../src/session";
import { Action, ActionGroup, Body, Callout, Card, Heading, Message, NotebookGrid, Page } from "../src/ui";

export default function Account() {
  const { session, notice, refresh, verifyCode } = useSession();
  return (
    <Page title="Account" eyebrow="Private diary">
      {notice && <Message>{notice === "deleted" ? "Your account was deleted." : "You’ve signed out."}</Message>}
      {session.kind === "signedIn" ? <AccountSettings timeZone={session.timeZone} canSendCode={session.available} /> :
        session.kind === "guest" && session.available ? (
          <NotebookGrid summary={<PreviewPrivacy />} detail={(
            <Card>
              <Heading level={2}>Sign in with email</Heading>
              <Body>We use a one-time email code instead of a password.</Body>
              <AccountCode purpose="sign_in" onVerified={verifyCode} />
            </Card>
          )} />
        ) : session.kind === "offline" ? (
          <>
            <Callout heading="Can’t connect to sign-in" action={<Action onPress={() => void refresh()}>Try again</Action>}>
              Check your connection. The guest sample still works without an account.
            </Callout>
            <PreviewPrivacy />
          </>
        ) : session.kind === "guest" ? (
          <>
            <Callout heading="Sign-in is unavailable">Email sign-in isn’t configured for this notebook.</Callout>
            <PreviewPrivacy />
          </>
        ) : (
          <Message>Checking sign-in availability…</Message>
        )}
    </Page>
  );
}

function PreviewPrivacy() {
  return (
    <Card>
      <Heading level={2}>Browse without an account</Heading>
      <Body>The practice tray doesn’t send or save changes. Photo and edit suggestions are for the private diary only.</Body>
      <Action href="/sample" variant="secondary">Try guest sample</Action>
    </Card>
  );
}

function AccountSettings({ timeZone, canSendCode }: { timeZone: string; canSendCode: boolean }) {
  const { savePreferences, signOut, deleteAccount } = useSession();
  const { pending, error, run } = useAccountTask();
  const [zone, setZone] = useState(timeZone);
  const [saved, setSaved] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const save = () => {
    setSaved(false);
    void run(async () => {
      await savePreferences({ timeZone: zone.trim() });
      setSaved(true);
    });
  };

  return (
    <NotebookGrid
      summary={(
        <Card>
          <Heading level={2}>Signed in</Heading>
          <Body>Your account details belong to this session.</Body>
          <Action href={diaryHref("/")}>Open diary</Action>
          <Action variant="secondary" onPress={() => void run(signOut)} disabled={pending || deleting}>Sign out</Action>
        </Card>
      )}
      detail={(
        <>
          <Card>
            <Heading level={2}>Diary time zone</Heading>
            <Body>Current time zone: {timeZone}</Body>
            <Field label="IANA time zone" hint="For example, America/New_York." value={zone} onChangeText={setZone} maxLength={128} editable={!pending && !deleting} />
            <ActionGroup>
              <Action onPress={save} disabled={pending || deleting || !zone.trim() || zone.trim() === timeZone}>Save time zone</Action>
              <Action
                variant="secondary"
                onPress={() => setZone(Intl.DateTimeFormat().resolvedOptions().timeZone || "Etc/UTC")}
                disabled={pending || deleting}
              >
                Use device time zone
              </Action>
            </ActionGroup>
            {saved && <Message>Time zone saved.</Message>}
            {error && <Message error>{error}</Message>}
            {pending && <Message>Waiting for the server…</Message>}
          </Card>
          <Card>
            <Heading level={2}>Photo and edit privacy</Heading>
            <Body>Suggestions are optional. A selected photo stays in this tab until you choose Analyze. The server sends a processed copy to the notebook’s local model, with no cloud fallback, and doesn’t store the image.</Body>
            <Body>Edit notes aren’t kept as a chat history. Only the changes you apply or enter by hand are saved in the draft. Your diary changes only when you log the meal or save a correction.</Body>
          </Card>
          <Card>
            <Heading level={2}>Delete account</Heading>
            <Body>Deletion permanently removes your diary and signs out all devices. A fresh code must verify your account email first.</Body>
            {!canSendCode && <Message error>Email verification is unavailable right now.</Message>}
            {deleting ? (
              <AccountCode purpose="delete_account" onVerified={deleteAccount} onCancel={() => setDeleting(false)} />
            ) : (
              <Action onPress={() => setDeleting(true)} variant="danger" disabled={pending || !canSendCode}>Begin account deletion</Action>
            )}
          </Card>
        </>
      )}
    />
  );
}
