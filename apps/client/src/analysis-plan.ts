import type { PhotoAnswer } from "./draft-inference";
import type { DiaryDraftV1 } from "./generated/types.gen";
import { connectionLabel, selectionLabel, type InferenceSelection } from "./inference-selection";
import type { PhotoAttachment } from "./photo-picker";

export const stepNames = { photo: "Estimate A", second: "Estimate B", reviewer: "Advisory" } as const;
export type AnalysisSlot = keyof typeof stepNames;
export type AnalysisStep = { slot: AnalysisSlot; selection: Exclude<InferenceSelection, { provider: "azure-openai" }>; input: string };
export type PreparePhotoDraft = (signal: AbortSignal) => Promise<DiaryDraftV1>;
export type AnalysisPlan = {
  scope: AbortSignal; owner: AbortSignal; photo: PhotoAttachment; draft?: DiaryDraftV1; prepare: PreparePhotoDraft;
  first?: PhotoAnswer; second?: PhotoAnswer; steps: AnalysisStep[];
};

export function planModel(selection: InferenceSelection) {
  return selection.provider === "ollama" ? `Local · Ollama · ${selection.model ?? "operator-configured model"} · reasoning off`
    : selection.provider === "azure-openai" ? selectionLabel(selection)
    : `${connectionLabel(selection)} · ${selection.model} · ${selection.reasoningEffort ?? "model default"} reasoning`;
}
