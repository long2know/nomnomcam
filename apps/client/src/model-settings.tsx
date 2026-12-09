import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { ChoiceField } from "./choice-field";
import { ConfirmationDialog } from "./confirmation-dialog";
import type { CopilotModelV1, GetCopilotModelsResponse } from "./generated/types.gen";
import { checkedModels, connectionEvent, connectionFor, connectionHelp, connectionLabel, copilotGuidance, localModel, sameConnection, selectionLabel, sourceNames,
  type Connection, type CopilotSource, type HostedSelection, type InferenceSelection, type ReasoningEffort } from "./inference-selection";
import type { ModelPreference } from "./model-preferences";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Caption, Message, accountHref } from "./ui";
import { ApiError } from "./web-api";

const operations = {
  photo: { title: "Photo", image: true, input: "one sanitized copy of this meal photo" },
  second: { title: "Second opinion", image: true, input: "one sanitized copy of the same meal photo; not the first review" },
  reviewer: { title: "Reviewer", image: true, input: "one sanitized copy of this photo and structured food estimates from both candidates; no chat or diary history" },
  chat: { title: "Chat", image: false, input: "your typed statement (including any dish, restaurant or locality you type) and relevant food fields; no photo, transcript or saved history, and no capture GPS" },
  menu: { title: "Menu", image: true, input: "one sanitized copy of this menu photo" },
  recipePhoto: { title: "Recipe photo", image: true, input: "one sanitized copy of this recipe photo" },
  recipeText: { title: "Recipe text", image: false, input: "only the recipe text in the field; no photo or diary history" },
  aliases: { title: "Search terms", image: false, input: "only the public food query you enter separately; no previous search, photo, draft or diary history" },
} as const;
type Operation = keyof typeof operations;
type Sources = Partial<Record<Operation, CopilotSource>>; // No active hosted source means Ollama, regardless of remembered models.
type Catalog = { status: "idle" | "loading" | "ready" | "error"; models: CopilotModelV1[]; connection?: Connection; message?: string };
const emptyCatalog: Catalog = { status: "idle", models: [] };
type Offer = { slot: Operation; selection: HostedSelection; owner: AbortSignal; action: () => void; detail?: string };

export function useModelSettings(onConnectionChange?: () => void, onSelectionChange?: () => void) {
  const { privateRequest, readCopilotStatus, privateSignal, modelPreferences } = useSession();
  const [sources, setSources] = useState<Sources>({});
  const [catalogs, setCatalogs] = useState<Partial<Record<CopilotSource, Catalog>>>({});
  const [offer, setOffer] = useState<Offer>();
  const liveOffer = useRef<Offer | undefined>(undefined);
  const approved = useRef<Offer | undefined>(undefined);
  const active = useRef<{ source: CopilotSource; controller: AbortController } | null>(null);
  const clearConsent = useCallback((slot?: Operation) => {
    if (!slot || approved.current?.slot === slot) approved.current = undefined;
    if (!slot || liveOffer.current?.slot === slot) liveOffer.current = undefined;
    setOffer((o) => !slot || o?.slot === slot ? undefined : o);
  }, []);
  const stopOtherDiscovery = (next?: CopilotSource) => {
    if (active.current && active.current.source !== next) {
      const { source, controller } = active.current;
      controller.abort();
      active.current = null;
      setCatalogs(old => ({ ...old, [source]: emptyCatalog }));
    }
  };
  const change = (slot: Operation, source?: CopilotSource) => {
    onSelectionChange?.();
    clearConsent();
    stopOtherDiscovery(source);
    setSources((old) => ({ ...old, [slot]: source }));
  };
  const reset = useCallback(() => {
    active.current?.controller.abort();
    active.current = null;
    clearConsent();
    setCatalogs({});
    setSources({});
  }, [clearConsent]);
  const connectionChanged = useEffectEvent(() => {
    active.current?.controller.abort();
    active.current = null;
    clearConsent();
    setCatalogs({});
    onConnectionChange?.();
  });
  useEffect(() => {
    const changed = () => connectionChanged();
    if (typeof window !== "undefined") window.addEventListener(connectionEvent, changed);
    return () => {
      active.current?.controller.abort();
      liveOffer.current = approved.current = undefined;
      if (typeof window !== "undefined") window.removeEventListener(connectionEvent, changed);
    };
  }, []);
  const discover = async (source: CopilotSource) => {
    if (active.current?.source === source || privateSignal.aborted) return;
    onSelectionChange?.();
    stopOtherDiscovery(source);
    const controller = new AbortController();
    active.current = { source, controller };
    const { signal } = controller;
    const publish = (next: Catalog) => setCatalogs(old => ({ ...old, [source]: next }));
    clearConsent();
    publish({ status: "loading", models: [] });
    try {
      const account = await readCopilotStatus(signal);
      signal.throwIfAborted();
      const other = source === "personal" ? "notebook" : "personal";
      const cached = catalogs[other]?.connection;
      const current = connectionFor(account, other);
      if (cached && !sameConnection(cached, current)) {
        clearConsent();
        setCatalogs(old => ({ ...old, [other]: emptyCatalog }));
        onConnectionChange?.();
      }
      const connection = connectionFor(account, source);
      if (!connection) {
        if (catalogs[source]?.status === "ready") onConnectionChange?.();
        publish({ status: "error", models: [], message: connectionHelp(account, source) });
        return;
      }
      const result = await privateRequest<GetCopilotModelsResponse>("/api/v1/account/copilot/models", { signal, copilotSource: source });
      signal.throwIfAborted();
      publish({ status: "ready", models: checkedModels(result, source), connection });
    } catch (error) {
      if (!signal.aborted) {
        if (error instanceof ApiError && (error.code === "copilot_not_connected" || error.code === "copilot_notebook_unavailable")) {
          if (error.status === 403 || error.status === 409) modelPreferences.forget(source);
          onConnectionChange?.();
        }
        publish({ status: "error", models: [], message:
          (error instanceof ApiError && copilotGuidance(error.code, source)) || `Couldn’t verify models for ${sourceNames[source]}. Check the connection in Account, then try again.` });
      }
    } finally {
      if (active.current?.controller === controller) active.current = null;
    }
  };
  const forOperation = (slot: Operation, exclude?: InferenceSelection) => {
    const { title, input, image } = operations[slot];
    const source = sources[slot];
    const catalog = source && catalogs[source] || emptyCatalog;
    const choice = catalog.connection && modelPreferences.get(slot, catalog.connection);
    const models = catalog.models.filter((m) => m.supportsCompletion && (!image || m.supportsVision) &&
      !(exclude?.provider === "github-copilot" && exclude.model === m.id));
    const model = models.find((m) => m.id === choice?.id);
    const effort = choice?.effort && model?.reasoningEfforts.includes(choice.effort) ? choice.effort : undefined;
    const unavailableChoice = !!choice && (!model || !!choice.effort && !effort);
    const selection: InferenceSelection | undefined = !source ? localModel : model && catalog.connection && !unavailableChoice ?
      { provider: "github-copilot", ...catalog.connection, model: model.id, ...(effort ? { reasoningEffort: effort } : {}) } : undefined;
    const ready = !!selection && (!!source || exclude?.provider !== "ollama");
    const remember = (value?: ModelPreference) => {
      if (!source || !catalog.connection || privateSignal.aborted) return;
      modelPreferences.set(slot, catalog.connection, value);
      change(slot, source);
    };
    const matches = (intent?: Offer) => !!intent && intent.slot === slot && intent.owner === privateSignal && !intent.owner.aborted &&
      selection?.provider === "github-copilot" && intent.selection.model === selection.model && sameConnection(intent.selection, selection) &&
      intent.selection.reasoningEffort === effort;
    return {
      title, input, image, hosted: !!source, source, models, model, effort, unavailableChoice, confirming: matches(offer), detail: offer?.detail, selection, ready, catalog,
      local: () => change(slot),
      github: (next: CopilotSource) => {
        if (next === source && catalog.status === "ready") return;
        change(slot, next);
        void discover(next);
      },
      refresh: () => source && void discover(source),
      choose: (id?: string) => {
        if (id === undefined) remember();
        else if (models.some(m => m.id === id)) remember({ id });
      },
      reason: (value?: ReasoningEffort) => {
        if (model && (!value || model.reasoningEfforts.includes(value))) remember({ id: model.id, ...(value ? { effort: value } : {}) });
      },
      request: (action: () => void, detail?: string) => {
        if (!ready || !selection || privateSignal.aborted) return;
        if (selection.provider === "ollama") action();
        else {
          liveOffer.current = { slot, selection, owner: privateSignal, action, detail };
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
        if (!ready || privateSignal.aborted || source && !matches(approved.current)) return;
        approved.current = undefined;
        return selection;
      },
    };
  };
  return { forOperation, reset, clearConsent };
}

export type ModelControl = ReturnType<ReturnType<typeof useModelSettings>["forOperation"]>;
export function HostedConfirmation({ control: c, retry = false }: {
  control: ModelControl; retry?: boolean;
}) {
  if (!c.confirming || !c.selection || c.selection.provider !== "github-copilot") return null;
  return <ConfirmationDialog open title="Send once to GitHub?" confirmLabel="Send once to GitHub" confirmVariant="primary"
    description={`${retry ? "Last manual retry. " : ""}Send ${c.input} to ${selectionLabel(c.selection)}.${c.detail ? ` ${c.detail}` : ""} ${retry
      ? "This is another request and may use additional Copilot credits." : "This single request may use Copilot credits."} Cancel sends nothing.`}
    onCancel={c.cancel} onConfirm={c.confirm} />;
}
export function ModelSettings({ control: c, disabled, expanded = false }: {
  control: ModelControl; disabled: boolean; expanded?: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  const label = c.selection ? selectionLabel(c.selection) : `${sourceNames[c.source!]} · Choose a model`;
  return (
    <View style={styles.group} role="group" accessibilityLabel={`${c.title} model settings`}>
      <Action variant="nav" disabled={disabled} selected={open} expanded={open} onPress={() => setOpen(!open)}>{`${c.title} model · ${label}`}</Action>
      {open && <>
        <Caption>Ollama runs locally. Choosing a Copilot connection checks its available models with GitHub; no meal data is sent. This tab can remember your model and reasoning for each task and payer, never your approval.</Caption>
        <ActionGroup>
          <Action variant="secondary" selected={!c.hosted} disabled={disabled} onPress={c.local}>Local · Ollama</Action>
          {(["notebook", "personal"] as const).map(source =>
            <Action key={source} variant="secondary" selected={c.source === source} disabled={disabled} onPress={() => c.github(source)}>{sourceNames[source]}</Action>)}
        </ActionGroup>
        {c.hosted && <>
          {c.catalog.connection && <Caption>{connectionLabel(c.catalog.connection)}</Caption>}
          {c.catalog.status === "loading" && <Caption>Checking this connection’s available models… No meal data is sent.</Caption>}
          {c.catalog.status === "idle" && <Message>Check this connection’s models again before sending anything.</Message>}
          {c.catalog.message && <Message>{c.catalog.message}</Message>}
          {c.unavailableChoice && <>
            <Message>Your last model or reasoning effort isn’t available for this connection and task. Choose again; nothing else was selected.</Message>
            {c.model ? <Action variant="nav" disabled={disabled} onPress={() => c.reason()}>Use model default reasoning</Action> :
              <Action variant="nav" disabled={disabled} onPress={() => c.choose()}>Clear unavailable choice</Action>}
          </>}
          {c.catalog.status === "ready" && (c.models.length ? <>
            <ChoiceField label={`${c.title} GitHub model`} disabled={disabled} value={c.model?.id} placeholder="Choose an available model"
              onChange={c.choose} options={c.models.map(({ id, name }) => ({ value: id, label: name === id ? id : `${name} (${id})` }))} />
            {!!c.model?.reasoningEfforts.length && <ChoiceField label={`${c.title} reasoning effort`} value={c.effort} disabled={disabled}
              placeholder={c.unavailableChoice ? "Choose an available effort" : "Model default"} onChange={c.reason}
              options={c.model.reasoningEfforts.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }))} />}
          </> : <Message>{`No ${c.title === "Second opinion" ? "different " : ""}${c.image ? "vision" : "text"} model is available for this account and task.`}</Message>)}
          <ActionGroup>
            <Action variant="nav" disabled={disabled || c.catalog.status === "loading"} onPress={c.refresh}>Check GitHub models again</Action>
            {c.catalog.message && <Action variant="nav" href={accountHref}>Open Account</Action>}
          </ActionGroup>
        </>}
      </>}
      {c.hosted && c.selection && c.model && <>
        <Caption>{`GitHub receives ${c.input} using ${label}. This may use Copilot credits. No automatic retry or fallback.`}</Caption>
        <HostedConfirmation control={c} />
      </>}
    </View>
  );
}
const styles = StyleSheet.create({ group: { gap: space.s, minWidth: 0 } });
