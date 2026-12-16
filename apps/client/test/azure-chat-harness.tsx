import { registerRootComponent } from "expo";
import { useState } from "react";
import { AppearanceProvider } from "../src/appearance";
import { DraftAssistant } from "../src/draft-assistant";
import { answersForDraft, useDraftInference, type InferenceTool } from "../src/draft-inference";
import type { DiaryDraftV1 } from "../src/generated/types.gen";
import { SessionProvider, useSession } from "../src/session";

const draft: DiaryDraftV1 = { draftId: "00000000-0000-4000-8000-000000000001", revision: 1, correction: null,
  expiresAtUtc: "2030-01-08T12:00:00Z", document: { title: "Synthetic lunch", entryTimeZone: "UTC", eatenAtUtc: "2030-01-01T12:00:00Z",
    diaryDate: "2030-01-01", items: [], questions: [], assumptions: [], totals: { kcalMilli: null, carbsMg: null, proteinMg: null, fatMg: null } } };

function Fixture() {
  const { session } = useSession();
  const inference = useDraftInference(draft);
  const [tool, choose] = useState<InferenceTool>("photo");
  const answers = answersForDraft(inference, draft);
  if (session.kind !== "signedIn") return null;
  return <main><button onClick={() => choose("chat")}>Open test draft chat</button>
    <DraftAssistant inference={inference} draft={draft} answers={answers} reviewing={answers.chat ? "chat" : undefined}
      range={{ from: "2030-01-01", to: "2030-01-01" }} dirty={false} locked={false} tool={tool} onToolChange={choose}
      prepareChatDraft={async () => draft} chatNeedsSave={false} launch={0} onApplied={() => { throw new Error("Unexpected Apply"); }}
      onPhotoChange={() => { throw new Error("Unexpected photo change"); }} onChooseVenue={() => { throw new Error("Unexpected venue selection"); }}
      onMenuReplace={() => false} onDescribe={() => { throw new Error("Unexpected handoff"); }} onManual={() => choose("photo")} />
  </main>;
}

registerRootComponent(function AzureChatFixture() {
  return <AppearanceProvider><SessionProvider connect><Fixture /></SessionProvider></AppearanceProvider>;
});
