import { DiaryNotice } from "../src/diary";
import { Action, Page, accountHref } from "../src/ui";

export default function History() {
  return (
    <Page title="History" eyebrow="Kitchen notebook" description="Only confirmed meals belong in your diary history.">
      <DiaryNotice
        kind="unavailable"
        detail="This preview isn’t connected to a diary, so it can’t show your meal history."
        action={<Action href={accountHref}>Sign in</Action>}
      />
      <Action href="/sample" variant="secondary">Try guest sample</Action>
    </Page>
  );
}
