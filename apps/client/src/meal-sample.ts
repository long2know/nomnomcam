import fixtureData from "../../../contracts/examples/rice-correction.v1.json";
import type { Nutrition, RiceCorrectionFixture } from "./generated/types.gen";
export type { Nutrition } from "./generated/types.gen";

export const fixture: RiceCorrectionFixture = {
  ...fixtureData,
  correction: {
    ...fixtureData.correction,
    operations: fixtureData.correction.operations.map((operation) => {
      if (operation.kind !== "setPortion") {
        throw new Error(`Unknown sample correction: ${operation.kind}`);
      }
      return { ...operation, kind: operation.kind };
    }),
  },
};

export function getSampleTray(corrected: boolean) {
  const operations = corrected ? fixture.correction.operations : [];
  const total: Nutrition = { kcalMilli: 0, carbsMg: 0, proteinMg: 0, fatMg: 0 };
  const items = fixture.components.map((component) => {
    const operation = operations.find(({ itemId }) => itemId === component.id);
    const quantity = operation?.quantity ?? component.quantity;
    const unit = operation?.unit ?? component.unit;
    const nutrition: Nutrition = {
      kcalMilli: Math.round(component.perUnit.kcalMilli * quantity),
      carbsMg: Math.round(component.perUnit.carbsMg * quantity),
      proteinMg: Math.round(component.perUnit.proteinMg * quantity),
      fatMg: Math.round(component.perUnit.fatMg * quantity),
    };
    total.kcalMilli += nutrition.kcalMilli;
    total.carbsMg += nutrition.carbsMg;
    total.proteinMg += nutrition.proteinMg;
    total.fatMg += nutrition.fatMg;
    return { ...component, quantity, unit, nutrition };
  });
  return { items, total };
}

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });

export function formatPortion(quantity: number, unit: string) {
  const name = unit.replaceAll("_", " ");
  const suffix = quantity > 1 ? "s" : "";
  const label = unit === "cup_cooked" ? `cup${suffix} cooked`
    : unit === "cup" || unit === "tablespoon" ? `${name}${suffix}` : name;
  return `${number.format(quantity)} ${label}`;
}

export function formatNutrition(value: number, unit: "g" | "kcal") {
  return `${number.format(value / 1000)} ${unit}`;
}
