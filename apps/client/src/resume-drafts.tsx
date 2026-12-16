import { useEffect, useLayoutEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { diaryError, queryPath, useDiaryRead } from "./diary-requests";
import { diaryHref } from "./diary-routes";
import type { ListDiaryDraftsData, ListDiaryDraftsResponse } from "./generated/types.gen";
import { usePrivateDraftPage, watchDraftDeadline } from "./private-draft-page";
import { space } from "./tokens";
import { Action, Caption, Message } from "./ui";

const draftsPath = (cursor?: string) => queryPath("/api/v1/drafts", { limit: 5, cursor } satisfies ListDiaryDraftsData["query"]);
const diaryDay = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });
const expiryDay = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function ResumeDrafts({ refreshKey }: { refreshKey: number }) {
  usePrivateDraftPage();
  const read = useDiaryRead<ListDiaryDraftsResponse>(draftsPath(), { refreshKey, background: true });
  if (read.error) return <View>
    <Message error>Couldn’t load saved drafts. {diaryError(read.error)}</Message>
    <Action variant="nav" onPress={read.reload}>Retry loading drafts</Action>
  </View>;
  return read.value?.drafts.length ? <DraftLinks first={read.value} refreshing={read.loading} /> : null;
}

function DraftLinks({ first, refreshing }: { first: ListDiaryDraftsResponse; refreshing: boolean }) {
  const [page, setPage] = useState(first);
  const [expanded, setExpanded] = useState(false);
  const [moreFor, setMoreFor] = useState<ListDiaryDraftsResponse>();
  // A cursor belongs to one snapshot. Cancel a pending continuation on wake, without remounting focused links.
  const more = useDiaryRead<ListDiaryDraftsResponse>(
    !refreshing && moreFor === first && page.nextCursor ? draftsPath(page.nextCursor) : null);
  useLayoutEffect(() => {
    setPage(first);
    setMoreFor(undefined);
  }, [first]);
  useEffect(() => {
    const next = more.value;
    if (!next) return;
    setPage(previous => ({
      drafts: [...new Map([...previous.drafts, ...next.drafts].map(draft => [draft.draftId, draft])).values()],
      nextCursor: next.nextCursor,
    }));
    setMoreFor(undefined);
  }, [more.value]);
  useEffect(() => {
    if (!page.drafts.length) return;
    const nextExpiry = Math.min(...page.drafts.map(draft => Date.parse(draft.expiresAtUtc)));
    return watchDraftDeadline(nextExpiry, () => setPage(previous => ({
      ...previous, drafts: previous.drafts.filter(draft => Date.parse(draft.expiresAtUtc) > Date.now()),
    })));
  }, [page]);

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
            <Caption>{`${diaryDay.format(new Date(draft.diaryDate))} · Expires ${expiryDay.format(new Date(draft.expiresAtUtc))}`}</Caption>
          </View>
        ))}
      </View>
      {more.error ? <Message error>{diaryError(more.error)}</Message> : null}
      {page.nextCursor && <Action variant="nav" disabled={refreshing || more.loading}
        onPress={() => more.error ? more.reload() : setMoreFor(first)}>
        {more.loading ? "Loading drafts…" : more.error ? "Retry more drafts" : "More drafts"}
      </Action>}
    </>}
  </View>;
}

const styles = StyleSheet.create({ group: { gap: space.s } });
