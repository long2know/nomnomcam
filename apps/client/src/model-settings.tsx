import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { ChoiceField } from "./choice-field";
import { ConfirmationDialog } from "./confirmation-dialog";
import type { CopilotModelV1, GetAzureChatStatusResponse, GetCopilotModelsResponse } from "./generated/types.gen";
import { checkedModels, connectionEvent, connectionFor, connectionHelp, connectionLabel, consentLifetime, copilotGuidance, localModel, sameConnection, sameModel, selectionLabel, sourceNames, validLocalTag, validModelId,
  type Connection, type CopilotSource, type HostedSelection, type InferenceSelection, type PhotoModelBasis, type ReasoningEffort } from "./inference-selection";
import type { ModelPreference } from "./model-preferences";
import { useSession } from "./session";
import { space } from "./tokens";
import { Action, ActionGroup, Caption, Message, accountHref } from "./ui";
import { ApiError } from "./web-api";

const operations = {
  photo: { title: "Photo", image: true, input: "one sanitized copy of this meal photo" },
  second: { title: "Second opinion", image: true, input: "one sanitized copy of the same meal photo; not the first review" },
  reviewer: { title: "Reviewer", image: true, input: "one sanitized copy of this photo and differing structured food estimates from both candidates; no chat or diary history" },
  chat: { title: "Chat", image: false, input: "your typed statement (including any dish, restaurant or locality you type) and relevant food fields; no photo, transcript or saved history, and no capture GPS" },
  menu: { title: "Menu", image: true, input: "one sanitized copy of this menu photo" },
  recipePhoto: { title: "Recipe photo", image: true, input: "one sanitized copy of this recipe photo" },
  recipeText: { title: "Recipe text", image: false, input: "only the recipe text in the field; no photo or diary history" },
  aliases: { title: "Search terms", image: false, input: "only the public food query you enter separately; no previous search, photo, draft or diary history" },
} as const;
type Operation = keyof typeof operations;
const allowsAzure = (slot: Operation) => slot === "photo" || slot === "second" || slot === "reviewer" || slot === "chat";
type Source = CopilotSource | "azure-openai";
type Sources = Partial<Record<Operation, Source>>;
type Catalog = { status: "idle" | "loading" | "ready" | "error"; models: CopilotModelV1[]; connection?: Connection; accountId?: string; deployment?: string; owner?: AbortSignal; message?: string };
const emptyCatalog: Catalog = { status: "idle", models: [] };
type Offer = { slot: Operation; selection: HostedSelection; owner: AbortSignal; expires: number; action: () => void; detail?: string };

export function useModelSettings(onConnectionChange?: (provider: HostedSelection["provider"]) => void, onSelectionChange?: () => void,
  chat?: { photo?: PhotoModelBasis | "unavailable"; localTag?: string }) {
  const { privateRequest, readCopilotStatus, privateSignal, modelPreferences } = useSession();
  const [sources, setSources] = useState<Sources>({});
  const [catalogs, setCatalogs] = useState<Partial<Record<Source, Catalog>>>({});
  const [offer, setOffer] = useState<Offer>();
  const liveOffer = useRef<Offer | undefined>(undefined);
  const approved = useRef<Offer | undefined>(undefined);
  const active = useRef<{ source: Source; controller: AbortController } | null>(null);
  const clearConsent = useCallback((slot?: Operation) => {
    if (!slot || approved.current?.slot === slot) approved.current = undefined;
    if (!slot || liveOffer.current?.slot === slot) liveOffer.current = undefined;
    setOffer((o) => !slot || o?.slot === slot ? undefined : o);
  }, []);
  useEffect(() => {
    if (!offer) return;
    const timer = setTimeout(() => { if (liveOffer.current === offer) clearConsent(); }, Math.max(0, offer.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [offer, clearConsent]);
  const stopOtherDiscovery = (next?: Source) => {
    if (active.current && active.current.source !== next) {
      const { source, controller } = active.current;
      controller.abort();
      active.current = null;
      setCatalogs(old => ({ ...old, [source]: emptyCatalog }));
    }
  };
  const change = (slot: Operation, source?: Source) => {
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
  const clearPhoto = () => {
    clearConsent();
    stopOtherDiscovery(sources.chat);
    setCatalogs(old => sources.chat ? { [sources.chat]: old[sources.chat] } : {});
    setSources(old => Object.hasOwn(old, "chat") ? { chat: old.chat } : {});
  };
  const connectionChanged = useEffectEvent(() => {
    stopOtherDiscovery("azure-openai");
    clearConsent();
    setCatalogs(old => ({ "azure-openai": old["azure-openai"] }));
    onConnectionChange?.("github-copilot");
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
  const discover = async (source: Source) => {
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
      if (source === "azure-openai") {
        const status = await privateRequest<GetAzureChatStatusResponse>("/api/v1/inference/azure-chat", { signal });
        signal.throwIfAborted();
        if (typeof status?.guidance !== "string" || !status.guidance.trim() || status.guidance.length > 360)
          throw new Error("invalid_status");
        if (status.code === "ready" && validModelId(status.deployment))
          publish({ status: "ready", models: [], deployment: status.deployment, message: status.guidance, owner: privateSignal });
        else if (status.code === "azure_not_configured" || status.code === "azure_misconfigured")
          publish({ status: "error", models: [], message: status.guidance });
        else throw new Error("invalid_status");
        return;
      }
      const account = await readCopilotStatus(signal);
      signal.throwIfAborted();
      const other = source === "personal" ? "notebook" : "personal";
      const cached = catalogs[other]?.connection;
      const current = connectionFor(account, other);
      if (cached && !sameConnection(cached, current)) {
        clearConsent();
        setCatalogs(old => ({ ...old, [other]: emptyCatalog }));
        onConnectionChange?.("github-copilot");
      }
      const connection = connectionFor(account, source);
      if (!connection) {
        if (catalogs[source]?.status === "ready") onConnectionChange?.("github-copilot");
        publish({ status: "error", models: [], message: connectionHelp(account, source) });
        return;
      }
      const result = await privateRequest<GetCopilotModelsResponse>("/api/v1/account/copilot/models", { signal, copilotSource: source });
      signal.throwIfAborted();
      publish({ status: "ready", models: checkedModels(result, source), connection, accountId: account.accountId });
    } catch (error) {
      if (!signal.aborted) {
        if (source === "azure-openai") {
          publish({ status: "error", models: [], message: "Couldn’t check the notebook’s Azure OpenAI deployment. Check again or ask the operator about configuration." });
          return;
        }
        if (error instanceof ApiError && (error.code === "copilot_not_connected" || error.code === "copilot_notebook_unavailable")) {
          if (error.status === 403 || error.status === 409) modelPreferences.forget(source);
          onConnectionChange?.("github-copilot");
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
    // An explicit Local choice has its own (undefined-valued) slot too. An
    // inherited choice never changes that slot or the tab's model preferences.
    const explicit = Object.hasOwn(sources, slot);
    const inherited = slot === "chat" && !explicit ? chat?.photo : undefined;
    const basis = inherited === "unavailable" ? undefined : inherited;
    const photoModel = basis?.selection;
    const copilot = photoModel?.provider === "github-copilot" ? photoModel : undefined;
    const azureBasis = photoModel?.provider === "azure-openai" ? photoModel : undefined;
    const source = azureBasis?.provider ?? copilot?.source ?? sources[slot];
    const catalog = source && catalogs[source] || emptyCatalog;
    let choice: ModelPreference | undefined;
    if (copilot) {
      if (basis?.owner === privateSignal && basis.accountId && catalog.accountId === basis.accountId && sameConnection(copilot, catalog.connection))
        choice = { id: copilot.model, effort: copilot.reasoningEffort };
    } else if (catalog.connection) choice = modelPreferences.get(slot, catalog.connection);
    const models = catalog.models.filter((m) => m.supportsCompletion && (!image || m.supportsVision) &&
      !(exclude?.provider === "github-copilot" && exclude.model === m.id));
    const model = models.find((m) => m.id === choice?.id);
    const effort = choice?.effort && model?.reasoningEfforts.includes(choice.effort) ? choice.effort : undefined;
    const unavailableChoice = !!choice && (!model || !!choice.effort && !effort);
    let selection: InferenceSelection | undefined;
    if (!source) {
      if (!inherited) selection = localModel;
      else if (photoModel?.provider === "ollama" && validLocalTag(photoModel.model) && photoModel.model === chat?.localTag) selection = photoModel;
    } else if (source === "azure-openai") {
      if (allowsAzure(slot) && catalog.owner === privateSignal && catalog.deployment &&
          (!azureBasis || basis?.owner === privateSignal && azureBasis.model === catalog.deployment))
        selection = { provider: source, model: catalog.deployment };
    } else if (model && catalog.connection && !unavailableChoice) {
      selection = { provider: "github-copilot", ...catalog.connection, model: model.id, ...(effort ? { reasoningEffort: effort } : {}) };
    }
    const ready = !privateSignal.aborted && !!selection && (!exclude || !sameModel(exclude, selection));
    const remember = (value?: ModelPreference) => {
      if (!source || !catalog.connection || privateSignal.aborted) return;
      modelPreferences.set(slot, catalog.connection, value);
      change(slot, source);
    };
    const matches = (intent?: Offer) => !!intent && intent.expires > Date.now() && intent.slot === slot && intent.owner === privateSignal && !intent.owner.aborted &&
      !!selection && intent.selection.model === selection.model && (selection.provider === "azure-openai" ? intent.selection.provider === "azure-openai" :
        selection.provider === "github-copilot" && intent.selection.provider === "github-copilot" && sameConnection(intent.selection, selection) &&
        intent.selection.reasoningEffort === effort);
    return {
      slot, title, input, image, hosted: !!source, source, models, model, effort, inherited, explicit, unavailableChoice, confirming: matches(offer), detail: offer?.detail, selection, ready, catalog,
      local: () => change(slot),
      select: (next: Source) => {
        if (next === "azure-openai" && !allowsAzure(slot)) return;
        if (next === source && catalog.status === "ready") {
          if (inherited) {
            if (selection && model) remember({ id: model.id, ...(effort ? { effort } : {}) });
            else change(slot, next);
          }
          return;
        }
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
          liveOffer.current = { slot, selection, owner: privateSignal, expires: Date.now() + consentLifetime, action, detail };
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
  const invalidateAzure = (permissionLost: boolean) => {
    clearConsent();
    setCatalogs(old => ({ ...old, "azure-openai": emptyCatalog }));
    if (permissionLost) onConnectionChange?.("azure-openai");
  };
  return { forOperation, reset, clearPhoto, clearConsent, invalidateAzure };
}

export type ModelControl = ReturnType<ReturnType<typeof useModelSettings>["forOperation"]>;
export function HostedConfirmation({ control: c, retry = false }: {
  control: ModelControl; retry?: boolean;
}) {
  if (!c.confirming || !c.selection || c.selection.provider === "ollama") return null;
  if (c.selection.provider === "azure-openai") return <ConfirmationDialog open title="Send once to Azure OpenAI?"
    confirmLabel="Send once to Azure OpenAI" confirmVariant="primary" onCancel={c.cancel} onConfirm={c.confirm}
    description={`${retry ? "Last manual retry. " : ""}Microsoft Azure OpenAI will process ${c.input} using deployment ${c.selection.model}. ${c.image ? "This sanitized image leaves the notebook. " : ""}${c.detail ?? ""} The notebook operator pays for any Azure usage. No tools or stored conversation; nothing is applied or logged. Cancel sends nothing.`} />;
  return <ConfirmationDialog open title="Send once to GitHub?" confirmLabel="Send once to GitHub" confirmVariant="primary"
    description={`${retry ? "Last manual retry. " : ""}Send ${c.input} to ${selectionLabel(c.selection)}.${c.detail ? ` ${c.detail}` : ""} ${retry
      ? "This is another request and may use additional Copilot credits." : "This single request may use Copilot credits."} Cancel sends nothing.`}
    onCancel={c.cancel} onConfirm={c.confirm} />;
}
export function ModelSettings({ control: c, disabled, expanded = false }: {
  control: ModelControl; disabled: boolean; expanded?: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  const azure = c.source === "azure-openai";
  const label = c.selection ? selectionLabel(c.selection) + (c.selection.provider === "ollama" && c.selection.model ? ` · ${c.selection.model}` : "")
    : c.inherited ? "Photo model unavailable" : azure ? "Azure OpenAI · Check deployment" : `${sourceNames[c.source!]} · Choose a model`;
  return (
    <View style={styles.group} role="group" accessibilityLabel={`${c.title} model settings`}>
      <Action variant="nav" disabled={disabled} selected={open} expanded={open} onPress={() => { c.cancel(); setOpen(!open); }}>{`${c.title} model · ${label}`}</Action>
      {c.inherited && (c.selection ? <Caption>From this meal’s photo estimate. Choose a different Chat model here if you prefer.</Caption> :
        <Message>Can’t verify the photo model for Chat with its original settings. Choose a Chat model before sending.</Message>)}
      {open && <>
        <Caption>Ollama runs locally. Choosing a Copilot connection checks its available models with GitHub; no meal data is sent. This tab can remember your model and reasoning for each task and payer, never your approval.</Caption>
        <ActionGroup>
          <Action variant="secondary" selected={c.selection?.provider === "ollama"} disabled={disabled} onPress={c.local}>Local · Ollama</Action>
          {(["notebook", "personal"] as const).map(source =>
            <Action key={source} variant="secondary" selected={c.source === source} disabled={disabled} onPress={() => c.select(source)}>{sourceNames[source]}</Action>)}
          {allowsAzure(c.slot) && <Action variant="secondary" selected={azure} disabled={disabled} onPress={() => c.select("azure-openai")}>Azure OpenAI</Action>}
        </ActionGroup>
        {azure && <>
          <Caption>Checking the operator’s Azure deployment sends no meal data and doesn’t contact Microsoft or GitHub. Meal photos require an image-capable deployment.</Caption>
          {c.catalog.deployment && <Caption>{`Configured deployment: ${c.catalog.deployment}`}</Caption>}
          {c.catalog.status === "loading" && <Caption>Checking the notebook configuration…</Caption>}
          {c.catalog.status === "idle" && <Message>Check the Azure deployment again before sending anything.</Message>}
          {c.catalog.message && <Message>{c.catalog.message}</Message>}
          <Action variant="nav" disabled={disabled || c.catalog.status === "loading"} onPress={c.refresh}>Check Azure deployment again</Action>
        </>}
        {c.hosted && !azure && <>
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
      {c.selection?.provider === "azure-openai" && <>
        <Caption>{`Sending to ${label} requires your approval each time. The notebook operator pays. No automatic upload, retry or fallback.`}</Caption>
        <HostedConfirmation control={c} />
      </>}
    </View>
  );
}
const styles = StyleSheet.create({ group: { gap: space.s, minWidth: 0 } });
