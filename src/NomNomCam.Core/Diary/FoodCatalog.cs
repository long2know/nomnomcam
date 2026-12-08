using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using NomNomCam.Core.Recipes;

namespace NomNomCam.Core.Diary;

public sealed record FoodServing(string Unit, string Label, long? MilligramsPerUnit);

public sealed record FoodAttribution(string Publisher, string Dataset, DateOnly? PublishedOn, string Url,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? License = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? LicenseUrl = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Revision = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? SnapshotUrl = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] DateOnly? RetrievedOn = null);

public sealed record FoodSnapshot(
    string FoodId, int Version, string Name, string Preparation, Nutrition? Per100Grams,
    IReadOnlyList<FoodServing> Servings, FoodAttribution Source,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Nutrition? NutritionPerServing = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Restaurant = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? NutritionServingWeightMg = null);

public static class FoodCatalog
{
    private const int MaxResults = 30;

    // Per-100 g values and preparation-specific portion weights from the linked USDA records.
    private static readonly (FoodSnapshot Food, string Aliases)[] LegacyFoods =
    [
        (Usda(172097, "Chili con carne with beans, canned entree", "Canned, ready to serve",
            new(107000, 13100, 5800, 3470), new FoodServing("cup", "Cup of canned chili", 242000)),
            "chilli mixed dish"),
        (Usda(173757, "Chickpeas (garbanzo beans), mature seeds, cooked, boiled, without salt",
            "Cooked, boiled without salt", new(164000, 27400, 8860, 2590),
            new FoodServing("cup_cooked", "Cup of cooked chickpeas", 164000)), "bengal gram chana legumes"),
        (Usda(172421, "Lentils, mature seeds, cooked, boiled, without salt",
            "Cooked, boiled without salt", new(116000, 20100, 9020, 380),
            new("cup_cooked", "Cup of cooked lentils", 198000),
            new("tbsp_cooked", "Tablespoon of cooked lentils", 12300)), "dal dhal legumes"),
        (Usda(168878, "Rice, white, long-grain, regular, enriched, cooked",
            "Cooked, enriched white long-grain", new(130000, 28200, 2690, 280),
            new FoodServing("cup_cooked", "Cup of cooked rice", 158000)), "cooked white rice"),
        (Usda(174530, "Soup, minestrone, canned, reduced sodium, ready-to-serve",
            "Canned, reduced sodium, ready to serve", new(50000, 9000, 2000, 800),
            new FoodServing("cup", "Cup of ready-to-serve soup", 245000)), "mixed dish")
    ];

    private static readonly Regex WordSeparator = new(@"[^\p{L}\p{M}\p{Nd}]+", RegexOptions.CultureInvariant);
    private static readonly SearchEntry[] Catalog =
        [.. LegacyFoods.Select(entry => Index(entry.Food, entry.Aliases)), .. FnddsCatalog.Read().Select(food => Index(food))];
    private static readonly Dictionary<(string Id, int Version), FoodSnapshot> Versions =
        Catalog.ToDictionary(entry => (entry.Food.FoodId, entry.Food.Version), entry => entry.Food);
    private static readonly SearchEntry[] Latest = Catalog.GroupBy(entry => entry.Food.FoodId, StringComparer.Ordinal)
        .Select(versions => versions.MaxBy(entry => entry.Food.Version)!).ToArray();

    public static FoodSnapshot[] Search(string query, int limit)
    {
        limit = Math.Min(limit, MaxResults);
        if (limit <= 0)
            return [];
        if (string.IsNullOrWhiteSpace(query))
            return LegacyFoods.Select(entry => entry.Food).OrderBy(food => food.Name, StringComparer.Ordinal).Take(limit).ToArray();

        var words = Words(query);
        if (words.Length == 0)
            return [];

        var text = query.Trim();
        var phrase = string.Join(' ', words);
        var terms = words.Distinct(StringComparer.Ordinal).ToArray();
        return Latest.Select(entry => (entry.Food, Rank: entry.Rank(text, phrase, terms)))
            .Where(match => match.Rank.Match < int.MaxValue)
            .OrderBy(match => match.Rank)
            .ThenBy(match => match.Food.Name, StringComparer.Ordinal)
            .ThenBy(match => match.Food.FoodId, StringComparer.Ordinal)
            .Take(limit)
            .Select(match => match.Food).ToArray();
    }

    internal static IEnumerable<FoodSnapshot> PreparedReferences => Latest.Select(entry => entry.Food);

    public static FoodSnapshot? Find(string foodId, int version) =>
        Versions.GetValueOrDefault((foodId, version)) ?? RecipeIngredientCatalog.Find(foodId, version) ??
        ManufacturerLabelCatalog.Find(foodId, version) ?? BrandedFoodCatalog.Find(foodId, version);

    private static SearchEntry Index(FoodSnapshot food, string? aliases = null)
    {
        var words = Words(food.Name);
        var legacyText = aliases is null ? null : $"{food.FoodId} {food.Name} {food.Preparation} {aliases}";
        return new(food, string.Join(' ', words), words, legacyText, legacyText is null ? [] : Words(legacyText));
    }

    private static string[] Words(string value) =>
        WordSeparator.Split(value.ToLowerInvariant()).Where(word => word.Length > 0)
            .Select(word => word == "fried" ? "fry" : word).ToArray();

    private sealed record SearchEntry(FoodSnapshot Food, string NamePhrase, string[] NameWords,
        string? LegacyText, string[] LegacyWords)
    {
        internal (int Match, int ExtraWords) Rank(string text, string phrase, string[] terms)
        {
            if (Food.FoodId.Equals(text, StringComparison.OrdinalIgnoreCase) || NamePhrase == phrase)
                return (0, 0);

            var matchesName = terms.All(term => NameWords.Contains(term, StringComparer.Ordinal));
            if (matchesName && NameWords.Length == terms.Length)
                return (1, 0);
            if (LegacyText is not null && terms.All(term => LegacyWords.Contains(term, StringComparer.Ordinal)))
                return (2, 0);
            if (matchesName)
                return (3, NameWords.Length - terms.Length);
            if (LegacyText is not null && terms.All(term => LegacyText.Contains(term, StringComparison.OrdinalIgnoreCase)))
                return (4, 0);
            return terms.All(term => NameWords.Any(word => word == term ||
                term.Length >= 3 && word.StartsWith(term, StringComparison.Ordinal)))
                ? (5, NameWords.Length) : (int.MaxValue, 0);
        }
    }

    private static FoodSnapshot Usda(int fdcId, string name, string preparation, Nutrition nutrition,
        params FoodServing[] servings) =>
        new($"fdc-{fdcId}", 1, name, preparation, nutrition,
            Array.AsReadOnly([new FoodServing("g", "Gram of this prepared food", 1000), .. servings]),
            new("USDA Agricultural Research Service", "FoodData Central SR Legacy", new(2019, 4, 1),
                $"https://fdc.nal.usda.gov/food-details/{fdcId}/nutrients"));
}
