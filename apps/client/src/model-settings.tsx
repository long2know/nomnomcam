import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { ChoiceField } from "./choice-field";
import { ConfirmationDialog } from "./confirmation-dialog";
import type { CopilotModelV1, GetCopilotConnectionResponse, GetCopilotModelsResponse } from "./generated/types.gen";
import { connectionEvent, copilotGuidance, localModel, selectionLabel, validEffort, validModelId, type InferenceSelection, type ReasoningEffort } from "./inference-selection";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Caption, Message, accountHref } from "./ui";
import { ApiError } from "./web-api";

const connectionHelp = {
  disabled: copilotGuidance("copilot_disabled")!,
  not_connected: copilotGuidance("copilot_not_connected")!,
  pending: "Connection isn’t complete. Finish connecting in Account, then check models again.",
  reconnect_required: "Your GitHub connection needs attention. Reconnect in Account, then check models again.",
};
const operations = {
  photo: { title: "Photo", image: true, input: "one sanitized copy of this meal photo" },
  second: { title: "Second opinion", image: true, input: "one sanitized copy of the same meal photo; not the first review" },
  reviewer: { title: "Reviewer", image: true, input: "one sanitized copy of this photo and structured food estimates from both candidates; no chat or diary history" },
  chat: { title: "Chat", image: false, input: "your new message and relevant food fields (up to six candidate food labels to interpret it); no photo, transcript or saved history" },
  menu: { title: "Menu", image: true, input: "one sanitized copy of this menu photo" },
  recipePhoto: { title: "Recipe photo", image: true, input: "one sanitized copy of this recipe photo" },
  recipeText: { title: "Recipe text", image: false, input: "only the recipe text in the field; no photo or diary history" },
  aliases: { title: "Search terms", image: false, input: "only the public food query you enter separately; no previous search, photo, draft or diary history" },
} as const;
type Operation = keyof typeof operations;
type Choice = { id?: string; effort?: ReasoningEffort };
type Choices = Partial<Record<Operation, Choice>>; // No entry means local; an empty entry means hosted, not yet configured.
type Catalog = { status: "idle" | "loading" | "ready" | "error"; models: CopilotModelV1[]; message?: string };
const emptyCatalog: Catalog = { status: "idle", models: [] };
type Offer = { slot: Operation; model: string; effort?: ReasoningEffort; action: () => void };

export function useModelSettings(onConnectionChange?: () => void, onSelectionChange?: () => void) {
  const { privateRequest } = useSession();
  const [choices, setChoices] = useState<Choices>({});
  const [catalog, setCatalog] = useState<Catalog>(emptyCatalog);
  const [offer, setOffer] = useState<Offer>();
  const liveOffer = useRef<Offer | undefined>(undefined);
  const approved = useRef<Offer | undefined>(undefined);
  const active = useRef<AbortController | null>(null);
  const clearConsent = useCallback((slot?: Operation) => {
    if (!slot || approved.current?.slot === slot) approved.current = undefined;
    if (!slot || liveOffer.current?.slot === slot) liveOffer.current = undefined;
    setOffer((o) => !slot || o?.slot === slot ? undefined : o);
  }, []);
  const change = (slot: Operation, choice?: Choice) => {
    onSelectionChange?.();
    clearConsent(slot);
    setChoices((old) => ({ ...old, [slot]: choice }));
  };
  const reset = useCallback(() => {
    active.current?.abort();
    active.current = null;
    clearConsent();
    setCatalog(emptyCatalog);
    setChoices({});
  }, [clearConsent]);
  const connectionChanged = useEffectEvent(() => {
    reset();
    onConnectionChange?.();
  });
  useEffect(() => {
    const changed = () => connectionChanged();
    if (typeof window !== "undefined") window.addEventListener(connectionEvent, changed);
    return () => {
      active.current?.abort();
      if (typeof window !== "undefined") window.removeEventListener(connectionEvent, changed);
    };
  }, []);
  const discover = async () => {
    if (active.current) return;
    onSelectionChange?.();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    clearConsent();
    setCatalog({ status: "loading", models: [] });
    try {
      const { status, reason } = await privateRequest<GetCopilotConnectionResponse>("/api/v1/account/copilot", { signal });
      signal.throwIfAborted();
      if (status !== "connected") {
        if (catalog.status === "ready") onConnectionChange?.();
        setCatalog({ status: "error", models: [], message: reason === "configuration_missing" ?
          "GitHub Copilot is enabled but not configured. Ask the notebook operator to finish GitHub App setup." :
          reason === "sso_required" ? "GitHub requires organization sign-in. Complete SSO and reconnect in Account." :
            Object.hasOwn(connectionHelp, status) ? connectionHelp[status] : "Couldn’t verify this account’s GitHub connection." });
        return;
      }
      const { models } = await privateRequest<GetCopilotModelsResponse>("/api/v1/account/copilot/models", { signal });
      signal.throwIfAborted();
      if (!Array.isArray(models) || !models.every((m) => m && validModelId(m.id) &&
          typeof m.name === "string" && m.name.trim() && m.name.length <= 120 && typeof m.supportsCompletion === "boolean" && typeof m.supportsVision === "boolean" &&
          Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.every(validEffort))) {
        throw new ApiError(0, "invalid_response");
      }
      setCatalog({ status: "ready", models });
    } catch (error) {
      if (!signal.aborted) setCatalog({ status: "error", models: [], message:
        (error instanceof ApiError && copilotGuidance(error.code)) || "Couldn’t check GitHub models. Check the connection in Account, then try again." });
    } finally {
      if (active.current === controller) active.current = null;
    }
  };
  const forOperation = (slot: Operation, exclude?: InferenceSelection) => {
    const { title, input, image } = operations[slot];
    const choice = choices[slot];
    const models = catalog.models.filter((m) => m.supportsCompletion && (!image || m.supportsVision) &&
      !(exclude?.provider === "github-copilot" && exclude.model === m.id));
    const model = models.find((m) => m.id === choice?.id);
    const effort = choice?.effort && model?.reasoningEfforts.includes(choice.effort) ? choice.effort : undefined;
    const selection: InferenceSelection | undefined = !choice ? localModel : model && (!choice.effort || effort) ?
      { provider: "github-copilot", model: model.id, ...(effort ? { reasoningEffort: effort } : {}) } : undefined;
    const ready = !!selection && (!!choice || exclude?.provider !== "ollama");
    const matches = (intent?: Offer) => !!intent && intent.slot === slot && intent.model === model?.id && intent.effort === effort;
    return {
      title, input, image, hosted: !!choice, models, model, effort, confirming: matches(offer), selection, ready, catalog,
      local: () => change(slot),
      github: () => {
        change(slot, {});
        if (catalog.status !== "ready") void discover();
      },
      refresh: () => void discover(),
      choose: (id?: string) => change(slot, { id: models.find((m) => m.id === id)?.id }),
      reason: (value?: ReasoningEffort) => change(slot, { id: model?.id, effort: model?.reasoningEfforts.find((e) => e === value) }),
      request: (action: () => void) => {
        if (!ready || !selection) return;
        if (selection.provider === "ollama") action();
        else {
          liveOffer.current = { slot, model: selection.model, effort: selection.reasoningEffort, action };
          setOffer(liveOffer.current);
        }
      },
      cancel: () => clearConsent(slot),
      confirm: () => {
        if (!ready || !matches(offer) || !offer || liveOffer.current !== offer) return clearConsent(slot);
        liveOffer.current = undefined;
        setOffer(undefined);
        approved.current = offer;
        try { offer.action(); } finally { approved.current = undefined; }
      },
      take: () => {
        if (!ready || choice && !matches(approved.current)) return;
        approved.current = undefined;
        return selection;
      },
    };
  };
  return { forOperation, reset, clearConsent };
}

export type ModelControl = ReturnType<ReturnType<typeof useModelSettings>["forOperation"]>;
export function HostedConfirmation({ control: c, retry = false, publicQuery }: {
  control: ModelControl; retry?: boolean; publicQuery?: string;
}) {
  if (!c.confirming || !c.selection || c.selection.provider !== "github-copilot") return null;
  return <ConfirmationDialog open title="Send once to GitHub?" confirmLabel="Send once to GitHub" confirmVariant="primary"
    description={`${retry ? "Last manual retry. " : ""}Send ${c.input} to ${selectionLabel(c.selection)}.${publicQuery ? ` Public query: “${publicQuery}”.` : ""} ${retry
      ? "This is another request and may use additional Copilot credits." : "This single request may use Copilot credits."} Cancel sends nothing.`}
    onCancel={c.cancel} onConfirm={c.confirm} />;
}
export function ModelSettings({ control: c, disabled, expanded = false, publicQuery }: {
  control: ModelControl; disabled: boolean; expanded?: boolean; publicQuery?: string;
}) {
  const [open, setOpen] = useState(expanded);
  const label = c.selection ? selectionLabel(c.selection) : "GitHub-hosted · Choose a model";
  return (
    <View style={styles.group} role="group" accessibilityLabel={`${c.title} model settings`}>
      <Action variant="nav" disabled={disabled} selected={open} onPress={() => setOpen(!open)}>{`${c.title} model · ${label}`}</Action>
      {open && <>
        <ActionGroup>
          <Action variant="secondary" selected={!c.hosted} disabled={disabled} onPress={c.local}>Local · Ollama</Action>
          <Action variant="secondary" selected={c.hosted} disabled={disabled || c.catalog.status === "loading"} onPress={c.github}>GitHub Copilot</Action>
        </ActionGroup>
        {c.hosted && <>
          {c.catalog.status === "loading" && <Caption>Checking this account’s connection and available models… No meal data is sent.</Caption>}
          {c.catalog.message && <Message>{c.catalog.message}</Message>}
          {c.catalog.status === "ready" && (c.models.length ? <>
            <ChoiceField label={`${c.title} GitHub model`} disabled={disabled} value={c.model?.id} placeholder="Choose an available model"
              onChange={c.choose} options={c.models.map(({ id, name }) => ({ value: id, label: name === id ? id : `${name} (${id})` }))} />
            {!!c.model?.reasoningEfforts.length && <ChoiceField label={`${c.title} reasoning effort`} value={c.effort} disabled={disabled}
              placeholder="Model default" onChange={c.reason}
              options={c.model.reasoningEfforts.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }))} />}
          </> : <Message>{`No ${c.title === "Second opinion" ? "different " : ""}${c.image ? "vision" : "text"} model is available for this account and task.`}</Message>)}
          <ActionGroup>
            <Action variant="nav" disabled={disabled || c.catalog.status === "loading"} onPress={c.refresh}>Check GitHub models again</Action>
            {c.catalog.message && <Action variant="nav" href={accountHref}>Open Account</Action>}
          </ActionGroup>
        </>}
      </>}
      {c.hosted && c.model && <>
        <Caption>{`GitHub-hosted: sends ${c.input} to ${c.model.name}. This may use Copilot credits. No automatic retry or fallback.`}</Caption>
        <HostedConfirmation control={c} publicQuery={publicQuery} />
      </>}
    </View>
  );
}
const styles = StyleSheet.create({ group: { gap: space.s, minWidth: 0 } });
