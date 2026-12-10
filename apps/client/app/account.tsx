import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { AccountCode, useAccountTask } from "../src/account-code";
import { CopilotConnectionSettings } from "../src/copilot-connection";
import { diaryHref, mealPhotoIntent } from "../src/diary-routes";
import { Field } from "../src/fields";
import { useSession } from "../src/session";
import { Action, ActionGroup, Body, Callout, Card, Heading, Message, NotebookGrid, Page } from "../src/ui";

export default function Account() {
  const { session, notice, refresh, verifyCode } = useSession();
  const { next } = useLocalSearchParams<{ next?: string }>();
  const router = useRouter();
  const wantsPhoto = next === mealPhotoIntent;
  return (
    <Page title="Account" eyebrow="Private diary">
      {notice && <Message>{notice === "deleted" ? "Your account was deleted." : "You’ve signed out."}</Message>}
      {session.kind === "signedIn" ? (
        <AccountSettings timeZone={session.timeZone} canSendCode={session.available} wantsPhoto={wantsPhoto} />
      ) :
        session.kind === "guest" && session.available ? (
          <NotebookGrid summary={<PreviewPrivacy />} detail={(
            <Card>
              <Heading level={2}>Sign in with email</Heading>
              <Body>We use a one-time email code instead of a password.</Body>
              {wantsPhoto && <Body>After sign-in you can take or upload a photo in Add Meal.</Body>}
              <AccountCode purpose="sign_in" onVerified={async (body) => {
                await verifyCode(body);
                if (wantsPhoto) router.replace(diaryHref("/add-meal"));
              }} />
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

function AccountSettings({ timeZone, canSendCode, wantsPhoto }: { timeZone: string; canSendCode: boolean; wantsPhoto: boolean }) {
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
          {wantsPhoto && <Action href={diaryHref("/add-meal")}>Continue to meal photos</Action>}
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
            <Body>Suggestions are optional. By default, Analyze uses this notebook’s local Ollama model without keeping the photo. There is no automatic cloud fallback. In Add Meal → Meal photo → Photo model, you can choose GitHub Copilot or the operator’s image-capable Azure OpenAI deployment. Each hosted photo request needs your approval before the selected provider receives one sanitized photo; an advisory also includes differences between the two estimates. The notebook operator pays for Azure.</Body>
            <Body>Photos aren’t kept by default. If you choose Keep photo with logged meal and then Log meal, or save a photo on a confirmed meal, your private server keeps a sanitized copy. You can remove it from meal detail.</Body>
            <Body>Chat shows recent messages only in the open editor. A follow-up uses your new note and relevant fields from the working meal, not the photo or transcript. Chat follows this meal’s verified photo model unless you choose another. Hosted Chat needs its own approval. Only changes you apply or enter by hand are saved in the draft. Your diary changes only when you log the meal or save a correction.</Body>
          </Card>
          <CopilotConnectionSettings disabled={pending || deleting} />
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
