namespace NomNomCam.Core.Diary;

public sealed record FoodServing(string Unit, string Label, long MilligramsPerUnit);

public sealed record FoodAttribution(string Publisher, string Dataset, DateOnly PublishedOn, string Url);

public sealed record FoodSnapshot(
    string FoodId, int Version, string Name, string Preparation, Nutrition Per100Grams,
    IReadOnlyList<FoodServing> Servings, FoodAttribution Source);

public static class FoodCatalog
{
    // Per-100 g values and preparation-specific portion weights from the linked USDA records.
    private static readonly (FoodSnapshot Food, string Aliases)[] Foods =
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

    public static FoodSnapshot[] Search(string query, int limit)
    {
        var terms = query.Split([' ', '\t', ',', '-', '(', ')'], StringSplitOptions.RemoveEmptyEntries);
        return Foods.GroupBy(entry => entry.Food.FoodId, StringComparer.Ordinal)
            .Select(versions => versions.MaxBy(entry => entry.Food.Version))
            .Where(entry => terms.All(term =>
                $"{entry.Food.FoodId} {entry.Food.Name} {entry.Food.Preparation} {entry.Aliases}"
                    .Contains(term, StringComparison.OrdinalIgnoreCase)))
            .OrderBy(entry => entry.Food.Name, StringComparer.Ordinal)
            .Take(limit)
            .Select(entry => entry.Food)
            .ToArray();
    }

    public static FoodSnapshot? Find(string foodId, int version) =>
        Foods.FirstOrDefault(entry => entry.Food.FoodId == foodId && entry.Food.Version == version).Food;

    private static FoodSnapshot Usda(int fdcId, string name, string preparation, Nutrition nutrition,
        params FoodServing[] servings) =>
        new($"fdc-{fdcId}", 1, name, preparation, nutrition,
            Array.AsReadOnly([new FoodServing("g", "Gram of this prepared food", 1000), .. servings]),
            new("USDA Agricultural Research Service", "FoodData Central SR Legacy", new(2019, 4, 1),
                $"https://fdc.nal.usda.gov/food-details/{fdcId}/nutrients"));
}
