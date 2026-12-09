import type { DiaryDocumentV1 } from "./generated/types.gen";

const editWords = /\b(?:add|adjust|apply|change|correct|decrease|delete|drop|exclude|increase|include|instead|leave out|log|make|omit|reduce|remove|replace|save|set|should be|swap|take out|update)\b/;
const hypothetical = /\b(?:if|why|whether|without|not|never|instead|didn['’]t|don['’]t|isn['’]t|wouldn['’]t)\b/;
const mealNutrients = /^(?:(?:what about|what are|what is|what's|how much|how many) )?(?:(?:a|the|my|this|meal|food|total|estimated) )*(?:breakdown|calories|carbs|energy|fat|kcal|macros?|macronutrients?|nutrition(?:al)?|nutrients?|protein)(?:[ /,]+(?:and |the )?(?:breakdown|calories|carbs|energy|fat|kcal|macros?|nutrition|protein))*(?: (?:are |is )?(?:for |in |on )?(?:this|the|my) (?:meal|plate|photo|picture))?$/;

export function isNutritionLookupRequest(message: string) {
  const text = message.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
  const action = /^(?:(?:please|help me|can you|could you|would you)[,\s]+)*(?:calculate|estimate|work out|figure out|look up|find|check) (.+)$/.exec(text);
  return !!action && mealNutrients.test(action[1]);
}

export function isMealBreakdownRequest(message: string) {
  const text = message.toLowerCase().replaceAll("’", "'").replace(/\bbreak[\s-]*down\b/g, "breakdown")
    .replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
  if (editWords.test(text) || hypothetical.test(text)) return false;
  const query = text.replace(/^(?:please[ ,]+)?(?:(?:can|could|would) (?:you|i) )?(?:(?:give|show|tell) me |(?:see|list) )?(?:please[ ,]+)?/, "");
  return isNutritionLookupRequest(text) ||
    /^what(?:'s| is) (?:in|on) (?:this|the|my) (?:meal|plate|photo|picture)$/.test(query) ||
    /^what (?:foods? |items? )?(?:did|does) (?:the|this|my) (?:photo|picture|analysis) (?:find|show|detect)$/.test(query) ||
    /^what (?:foods?|items?) (?:are|were) (?:included|found|detected|on the plate)$/.test(query) ||
    /^(?:all )?(?:(?:a|the|this|my) )?(?:foods?|meal|photo|picture|items?)(?: (?:breakdown|in (?:the|this|my) (?:meal|photo|picture)))?$/.test(query) ||
    /^(?:(?:a|the) )?breakdown (?:this|the|my) (?:meal|photo|picture|plate)$/.test(query) || mealNutrients.test(query);
}

type SnapshotSource = "chat" | "photo" | "saved" | "original-photo" | "empty";

export function changedPortions(before: DiaryDocumentV1, after: DiaryDocumentV1) {
  const prior = new Map(before.items.map(item => [item.id, item]));
  return after.items.flatMap(item => {
    const old = prior.get(item.id);
    return old && (old.portion.quantity !== item.portion.quantity || old.portion.unit !== item.portion.unit)
      ? [{ old, item }] : [];
  });
}

export type MealSnapshot = {
  source: SnapshotSource;
  title: string;
  description: string;
  document?: DiaryDocumentV1;
};

export function mealSnapshot({ chat, photo, saved, original, dirty, stale }: {
  chat?: DiaryDocumentV1; photo?: DiaryDocumentV1; saved?: DiaryDocumentV1; original?: DiaryDocumentV1;
  dirty: boolean; stale: boolean;
}): MealSnapshot {
  if (chat) return {
    source: "chat", title: "Working chat preview totals", document: chat,
    description: "Not applied or logged. Portions marked estimated are still estimates.",
  };
  if (photo) return {
    source: "photo", title: "Working photo preview totals", document: photo,
    description: "Includes photo estimates. Not applied or logged.",
  };
  if (saved?.items.length) return {
    source: "saved", document: saved,
    title: stale ? "Last loaded draft totals" : dirty ? "Last saved draft totals" : "Current saved draft totals",
    description: stale ? "This copy may be out of date. Recent changes are not reflected here."
      : dirty ? "From the saved draft, not your unsaved edits."
        : "From the saved draft, including any estimates you applied.",
  };
  if (original) return {
    source: "original-photo", title: "Original photo review totals", document: original,
    description: "Estimated · Read-only. These are the original photo estimates, not the current saved draft.",
  };
  return {
    source: "empty", title: "No meal nutrition yet",
    description: "There are no analyzed or saved foods to show. Describe the meal in Chat, analyze a photo or add foods by hand.",
  };
}
