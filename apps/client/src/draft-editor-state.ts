import { diaryDateAndTime, resolveDiaryTime, type EatenAtFields } from "./date-time";
import { decimalValue } from "./fields";
import type {
  DiaryDocumentInputV1, DiaryDocumentV1, DiaryItemInputV1, DiaryItemV1, DiaryManualNutritionInputV1, FoodV1, MealMetadataV1,
} from "./generated/types.gen";
import type { ManualItemFields } from "./meal-editor";
import { hasAiNutrition } from "./nutrition";

type PortionFields = { quantity: string; unit: string };
export type ItemFields = {
  key: string;
  id?: string;
  included: boolean;
  mode: "manual" | "lookup";
  manual: ManualItemFields & PortionFields;
  catalog: PortionFields & { food: FoodV1 | null };
  original?: DiaryItemV1;
  groupId?: DiaryItemInputV1["groupId"];
  groupRole?: DiaryItemInputV1["groupRole"];
};
export type DraftFields = {
  title: string;
  eatenAt: EatenAtFields;
  occurrence: "first" | "last" | null;
  items: ItemFields[];
  metadata?: MealMetadataV1 | null;
  original?: Pick<DiaryDocumentV1, "eatenAtUtc" | "assumptions" | "questions">;
};

const emptyManual = { name: "", calories: "", carbs: "", protein: "", fat: "", quantity: "1", unit: "portion" };
let key = 0;
const asField = (value: number | null | undefined) => value == null ? "" : String(value / 1000);

export function newDiaryItem(): ItemFields {
  return {
    key: `new-${++key}`, included: true, mode: "manual",
    manual: { ...emptyManual }, catalog: { food: null, quantity: "1", unit: "" },
  };
}

export function blankDiaryDraft(timeZone: string): DraftFields {
  return { title: "", eatenAt: diaryDateAndTime(new Date(), timeZone), occurrence: null, items: [newDiaryItem()] };
}

export function hasOnlyBlankItems(fields: DraftFields) {
  const [item] = fields.items;
  return !item || (fields.items.length === 1 && isUntouchedItem(item));
}

export function isUntouchedItem(item: ItemFields) {
  return item.included && item.mode === "manual" && !item.id && !item.catalog.food &&
    item.catalog.quantity === "1" && item.catalog.unit === "" &&
    (Object.keys(emptyManual) as (keyof typeof emptyManual)[]).every((key) => item.manual[key] === emptyManual[key]);
}

export function editDiaryDraft(document: DiaryDocumentV1): DraftFields {
  const instant = new Date(document.eatenAtUtc);
  const eatenAt = diaryDateAndTime(instant, document.entryTimeZone);
  const resolved = resolveDiaryTime(eatenAt, document.entryTimeZone);
  const occurrence = resolved.kind === "ambiguous"
    ? (instant.getTime() < resolved.last.getTime() ? "first" : "last")
    : null;
  return {
    title: document.title, eatenAt, occurrence,
    items: document.items.map(readItem),
    metadata: document.metadata,
    original: { eatenAtUtc: document.eatenAtUtc, assumptions: document.assumptions, questions: document.questions },
  };
}

function readItem(item: DiaryItemV1): ItemFields {
  const portion = { quantity: String(item.portion.quantity), unit: item.portion.unit };
  return {
    key: item.id, id: item.id, original: item, included: item.included, mode: item.food ? "lookup" : "manual",
    manual: item.food ? { ...emptyManual } : {
      ...portion, name: item.name, calories: asField(item.manualPerUnit?.kcalMilli), carbs: asField(item.manualPerUnit?.carbsMg),
      protein: asField(item.manualPerUnit?.proteinMg), fat: asField(item.manualPerUnit?.fatMg),
    },
    catalog: { food: item.food, ...(item.food ? portion : { quantity: "1", unit: "" }) },
    groupId: item.groupId, groupRole: item.groupRole,
  };
}

export class DraftInputError extends Error {}

export function diaryDocumentInput(fields: DraftFields, timeZone: string, confirming: boolean): DiaryDocumentInputV1 {
  const title = fields.title.trim();
  if (!title) throw new DraftInputError("Enter a meal name.");
  if (confirming && !fields.items.some(({ included }) => included)) throw new DraftInputError("Include at least one item to log the meal.");

  const clock = resolveDiaryTime(fields.eatenAt, timeZone);
  let date: Date;
  if (clock.kind === "unique") date = clock.instant;
  else if (clock.kind === "ambiguous" && fields.occurrence) date = clock[fields.occurrence];
  else throw new DraftInputError(clock.kind === "gap" ? "This time doesn’t exist in the diary’s time zone. Choose another time."
    : clock.kind === "ambiguous" ? "Choose which occurrence of the repeated time you ate." : "Enter a valid eaten date and time.");

  // Changing another field must not round an unchanged meal timestamp down to a minute.
  const original = fields.original?.eatenAtUtc;
  const secondsIntoMinute = original ? Date.parse(original) - date.getTime() : Number.NaN;
  const keepInstant = original && secondsIntoMinute >= 0 && secondsIntoMinute < 60_000;
  return {
    title, eatenAtUtc: keepInstant ? original : date.toISOString(), diaryDate: fields.eatenAt.date,
    items: fields.items.map((item, index) => writeItem(item, index + 1, confirming)),
    assumptions: fields.original?.assumptions,
    questions: fields.original?.questions,
    metadata: fields.metadata,
  };
}

function writeItem(item: ItemFields, number: number, confirming: boolean): DiaryItemInputV1 {
  const choice = item.mode === "manual" ? item.manual : item.catalog;
  const quantity = portionQuantity(choice.quantity);
  const unit = choice.unit.trim();
  if (quantity === undefined) {
    throw new DraftInputError(`Item ${number} needs a positive quantity up to 10,000 with no more than three decimal places.`);
  }
  if (!unit) throw new DraftInputError(`Choose a unit for item ${number}.`);
  const common = {
    id: item.id, included: item.included, portion: { quantity, unit }, groupId: item.groupId, groupRole: item.groupRole,
  };
  if (item.mode === "lookup") {
    const food = item.catalog.food;
    if (!food || !food.servings.some((serving) => serving.unit === unit)) {
      throw new DraftInputError(`Choose a catalog food and listed unit for item ${number}.`);
    }
    return { ...common, foodId: food.foodId, foodVersion: food.version };
  }
  const name = item.manual.name.trim();
  if (!name) throw new DraftInputError(`Enter a food name for item ${number}.`);
  const nutrition: DiaryManualNutritionInputV1 = {
    kcalMilli: scaled(item.manual.calories, number),
    carbsMg: scaled(item.manual.carbs, number),
    proteinMg: scaled(item.manual.protein, number),
    fatMg: scaled(item.manual.fat, number),
  };
  const original = item.original?.name === name && !item.original.food ? item.original : undefined;
  const blank = Object.values(nutrition).every((value) => value === null);
  // A signed estimate belongs to the saved row. Never copy its projected values into manual input.
  const retainEstimate = blank && original && hasAiNutrition(original) && original.portion.unit === unit;
  if (confirming && item.included && !retainEstimate && Object.values(nutrition).some((value) => value === null)) {
    throw new DraftInputError(`Enter all nutrition values for included item ${number} before logging. Use 0 only for a known zero.`);
  }
  return { ...common, name, preparation: original?.preparation, manualPerUnit: blank ? null : nutrition };
}

function scaled(text: string, item: number): number | null {
  if (text.trim() === "") return null;
  const value = decimalValue(text);
  if (value === undefined || value > 100_000 || !hasScale(value)) {
    throw new DraftInputError(`Item ${item} nutrition must be between 0 and 100,000 with no more than three decimal places.`);
  }
  return Math.round(value * 1000);
}

function hasScale(value: number) {
  return Math.abs(value * 1000 - Math.round(value * 1000)) < 0.000001;
}

export function portionQuantity(text: string) {
  const value = decimalValue(text);
  return value !== undefined && value > 0 && value <= 10_000 && hasScale(value) ? value : undefined;
}
