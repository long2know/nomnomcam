import type { FoodReferenceMatchV1 } from "./generated/types.gen";

const fold = (text: string) => text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const fillingWords = /\b(pork|chicken|beef|duck|lamb|turkey|shrimp|prawn|crab|tofu|vegan|vegetarian)\b/gi;
const fillings = (text: string) => new Set((text.match(fillingWords) ?? []).map(word => word.toLowerCase().replace("prawn", "shrimp")));

// Model wording is a suggestion, not authority to replace an expressly named filling.
export function searchTerms(suggested: string[], original: string, modelInput: string) {
  const wanted = fillings(original), publicFillings = fillings(modelInput);
  if (wanted.size && [...publicFillings].some(word => !wanted.has(word))) return [];
  const required = wanted.size ? wanted : publicFillings;
  const seen = new Set([fold(original), fold(modelInput)]);
  const terms: string[] = [];
  for (const raw of suggested.slice(0, 3)) {
    if (typeof raw !== "string" || raw.length > 60 || !/^[\p{L}\p{M}]+(?:[ '’-][\p{L}\p{M}]+){0,7}$/u.test(raw)) continue;
    const named = fillings(raw);
    if (required.size && [...named].some(word => !required.has(word))) continue;
    const term = [...[...required].filter(word => !named.has(word)), raw.trim()].join(" ");
    const key = fold(term);
    if (!seen.has(key) && term.length <= 120) { terms.push(term); seen.add(key); }
  }
  return terms;
}

export type AliasHit = { hit: FoodReferenceMatchV1; term: string };
const relevance = { name: 0, dishAlias: 1, terms: 2, broader: 3, default: 4 };

export function aliasHits(pages: { term: string; matches: FoodReferenceMatchV1[] }[], original: string, modelInput: string,
  existing: FoodReferenceMatchV1[], limit: number): AliasHit[] {
  const required = fillings(`${original} ${modelInput}`);
  const seen = new Set(existing.map(hit => `${hit.food.foodId}:${hit.food.version}`));
  return pages.flatMap(({ term, matches }) => matches.map((hit, rank) => ({ hit, term, rank })))
    .sort((a, b) => relevance[a.hit.basis] - relevance[b.hit.basis] || a.rank - b.rank)
    .filter(({ hit }) => {
      const key = `${hit.food.foodId}:${hit.food.version}`;
      if (seen.has(key) || required.size && [...fillings(`${hit.food.name} ${hit.food.preparation}`)].some(word => !required.has(word))) return false;
      seen.add(key); return true;
    }).slice(0, limit);
}
