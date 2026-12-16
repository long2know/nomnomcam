import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { formatStoredDiaryDate } from "./date-time";
import { diaryError, queryPath, useDiaryAction, useDiaryRead } from "./diary-requests";
import { diaryHref } from "./diary-routes";
import type { ListDiaryDraftsData, ListDiaryDraftsResponse } from "./generated/types.gen";
import { usePrivateDraftPage, watchDraftDeadline } from "./private-draft-page";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, Caption, Message } from "./ui";

const draftsPath = (cursor?: string) => queryPath("/api/v1/drafts", { limit: 5, cursor } satisfies ListDiaryDraftsData["query"]);

export function ResumeDrafts() {
  usePrivateDraftPage();
  const read = useDiaryRead<ListDiaryDraftsResponse>(draftsPath());
  if (read.error) return <View>
    <Message error>Couldn’t load saved drafts. {diaryError(read.error)}</Message>
    <Action variant="nav" onPress={read.reload}>Retry loading drafts</Action>
  </View>;
  return read.value?.drafts.length ? <DraftLinks first={read.value} /> : null;
}

function DraftLinks({ first }: { first: ListDiaryDraftsResponse }) {
  const { privateRequest } = useSession();
  const { pending, failure, run } = useDiaryAction();
  const [page, setPage] = useState(first);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!page.drafts.length) return;
    const nextExpiry = Math.min(...page.drafts.map(draft => Date.parse(draft.expiresAtUtc)));
    return watchDraftDeadline(nextExpiry, () => setPage(previous => ({
      ...previous, drafts: previous.drafts.filter(draft => Date.parse(draft.expiresAtUtc) > Date.now()),
    })));
  }, [page]);

  const more = () => {
    const cursor = page.nextCursor;
    if (!cursor) return;
    void run(async () => {
      const next = await privateRequest<ListDiaryDraftsResponse>(draftsPath(cursor));
      setPage(previous => ({
        drafts: [...new Map([...previous.drafts, ...next.drafts].map(draft => [draft.draftId, draft])).values()],
        nextCursor: next.nextCursor,
      }));
    });
  };

  if (!page.drafts.length) return null;
  const multiple = page.drafts.length > 1 || !!page.nextCursor;
  return <View style={styles.group} role="group" accessibilityLabel="Saved drafts">
    {multiple && <Action variant="nav" expanded={expanded} onPress={() => setExpanded(!expanded)}>
      {`${expanded ? "Hide" : "Resume"} saved drafts (${page.drafts.length}${page.nextCursor ? "+" : ""})`}
    </Action>}
    {(!multiple || expanded) && <>
      <View role="list" accessibilityLabel="Drafts to resume" style={styles.group}>
        {page.drafts.map(draft => (
          <View key={draft.draftId} role="listitem">
            <Action variant="entry" href={diaryHref("/add-meal", { draft: draft.draftId })}>
              {`${draft.isCorrection ? "Resume correction" : "Resume unlogged meal"}: ${draft.title}`}
            </Action>
            <Caption>{`${formatStoredDiaryDate(draft.diaryDate)} · Expires ${new Date(draft.expiresAtUtc).toLocaleDateString()}`}</Caption>
          </View>
        ))}
      </View>
      {failure ? <Message error>{diaryError(failure)}</Message> : null}
      {page.nextCursor && <Action variant="nav" disabled={pending} onPress={more}>{pending ? "Loading drafts…" : "More drafts"}</Action>}
    </>}
  </View>;
}

const styles = StyleSheet.create({ group: { gap: space.s } });
