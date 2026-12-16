using System.Text.Json.Serialization;
using NomNomCam.Core.Recipes;

namespace NomNomCam.Core.Diary;

public sealed record FoodReferenceMatch(FoodSnapshot Food, string Match, string Kind, string Basis,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Brand = null);

// For human selection only. Do not use a ranked alternative as a verified dish or model-generated fact.
public static class FoodReferenceSearch
{
    public static FoodReferenceMatch[] Search(string query, int limit)
    {
        limit = Math.Clamp(limit, 0, 30);
        if (limit == 0 || query.Length > 120) return [];
        if (string.IsNullOrWhiteSpace(query))
            return FoodCatalog.Search("", limit).Select(food => new FoodReferenceMatch(food, "similar", "prepared", "default")).ToArray();

        var plan = FoodWords.Parse(query);
        if (plan.Terms.Length == 0) return [];
        var ranked = new Dictionary<string, (FoodReferenceMatch Result, int Rank)>(StringComparer.Ordinal);
        var full = string.Join(' ', plan.Terms);
        var dish = string.Join(' ', plan.Dish);
        var ordered = plan.Alias?.Ordered == true;
        var required = FoodWords.RequiredPhrase(plan.Literal);

        void Offer(FoodSnapshot food, string kind, string? brand, int rank, bool related = false)
        {
            var title = FoodWords.Literal(food.Name);
            if (required is not null && !required.IsMatch(title)) return;
            var exact = brand is null || kind == "manufacturer" ? title == plan.Literal :
                $"{FoodWords.Literal(brand)} {title}" == plan.Literal || $"{title} {FoodWords.Literal(brand)}" == plan.Literal;
            if (exact) rank = 0;
            if (!ranked.TryGetValue(food.FoodId, out var before) || rank < before.Rank)
                ranked[food.FoodId] = (new(food, exact ? "exactName" : "similar", kind,
                    exact ? "name" : related ? "broader" : plan.Alias is not null ? "dishAlias" : "terms", brand), rank);
        }

        void Prepared(string terms, int start, bool broader = false, bool genericHead = false)
        {
            var i = 0;
            foreach (var food in FoodCatalog.Search(terms, 30))
            {
                // The generic FNDDS entries use “food, description”; named chains qualify the head itself.
                if (genericHead && !food.Name.StartsWith(terms + ",", StringComparison.OrdinalIgnoreCase)) continue;
                var words = FoodWords.Terms(food.Name);
                if (ordered && !broader && !HasPhrase(words, dish)) continue;
                var missing = broader ? 0 : plan.Terms.Count(term => !words.Contains(term));
                Offer(food, "prepared", null, start + (terms == query ? 0 : missing * 6) + (i < 6 ? i : 60 + i),
                    broader || terms == dish && dish != full && missing > 0);
                i++;
            }
        }

        Prepared(query, 10);
        if (full != plan.Literal) Prepared(full, 17);
        if (dish.Length > 0 && dish != full) Prepared(dish, 45);
        if (plan.Alias?.Broader is { } broader) Prepared(broader, 130, broader: true);
        if (!ordered)
        {
            var i = 0;
            // The ingredient index uses its own plurals and needs “fries”, not the posting stem “fry”.
            foreach (var ingredient in RecipeIngredientCatalog.SearchIngredients(required is null ? full : plan.Literal, 6))
                Offer(ingredient, "ingredient", null, 25 + i++);
        }

        void Product(BrandedFoodMatch product, string kind)
        {
            var food = product.Food;
            var title = FoodWords.Terms(kind == "manufacturer" ? food.Name + " " + food.Preparation : food.Name);
            if (ordered && !HasPhrase(title, dish)) return;
            var words = title.Concat(FoodWords.Terms(product.Brand)).ToArray();
            var missing = plan.Terms.Count(term => !words.Contains(term));
            if (missing > 0 && (plan.Dish.Length == 0 || !plan.Dish.All(words.Contains))) return;
            var otherFilling = plan.Terms.Any(term => !words.Contains(term) && term is
                "pork" or "chicken" or "beef" or "shrimp" or "crab" or "vegetable" or
                "tofu" or "vegan" or "vegetarian" or "lamb" or "duck");
            var rank = 33 + Math.Min(18, words.Distinct().Count() - (plan.Terms.Length - missing)) + missing * 25 + (otherFilling ? 40 : 0);
            Offer(food, kind, product.Brand, rank, related: missing > 0 && !plan.Terms.All(term =>
                words.Contains(term) || ordered && term == "steamed"));
        }

        foreach (var label in ManufacturerLabelCatalog.Latest) Product(label, "manufacturer");
        var offsets = BrandedNameIndex.Candidates(plan.Terms);
        if (plan.Dish.Length > 0 && dish != full)
            offsets = offsets.Concat(BrandedNameIndex.Candidates(plan.Dish)).Distinct();
        foreach (var offset in offsets) Product(BrandedFoodCatalog.At(offset), "packaged");

        if (ranked.Count == 0 && plan.Terms is [_, "burger"])
            Prepared("hamburger", 130, broader: true, genericHead: true);

        // Some GTINs repeat the same brand/name across package sizes. Do not crowd out distinct choices.
        return ranked.Values.OrderBy(hit => hit.Rank).ThenBy(hit => hit.Result.Kind == "prepared" ? 0 : 1)
            .ThenBy(hit => hit.Result.Food.Name, StringComparer.Ordinal)
            .ThenBy(hit => hit.Result.Food.FoodId, StringComparer.Ordinal)
            .DistinctBy(hit => (hit.Result.Kind, hit.Result.Brand, hit.Result.Food.Name))
            .Take(limit).Select(hit => hit.Result).ToArray();
    }

    private static bool HasPhrase(string[] words, string phrase) =>
        (" " + string.Join(' ', words) + " ").Contains(" " + phrase + " ", StringComparison.Ordinal);
}
