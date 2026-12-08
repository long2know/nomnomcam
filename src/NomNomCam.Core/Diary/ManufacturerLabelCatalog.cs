namespace NomNomCam.Core.Diary;

internal static class ManufacturerLabelCatalog
{
    // Append versions rather than replacing a label. Piece size is derived only from a documented count.
    private static readonly BrandedFoodMatch[] Labels =
    [
        Label("label-mila-classic-pork-xlb", 1, "MìLà", "Classic Pork Xiao Long Bao", "Pork soup dumplings",
            3, 75000, new(150000, 14000, 7000, 7000), new(2026, 12, 7),
            "https://eatmila.com/products/classic-pork-xiao-long-bao")
    ];

    internal static readonly BrandedFoodMatch[] Latest = Labels.GroupBy(label => label.Food.FoodId, StringComparer.Ordinal)
        .Select(versions => versions.MaxBy(label => label.Food.Version)!).ToArray();

    internal static FoodSnapshot? Find(string foodId, int version) =>
        Labels.FirstOrDefault(entry => entry.Food.FoodId == foodId && entry.Food.Version == version)?.Food;

    private static BrandedFoodMatch Label(string id, int version, string brand, string product, string description,
        int pieces, int servingMg, Nutrition perServing, DateOnly retrieved, string url)
    {
        if (servingMg <= 0 || pieces <= 0 || servingMg % pieces != 0)
            throw new InvalidDataException("A counted label needs a documented weight per piece in whole milligrams.");
        var grams = servingMg / 1000m;
        return new(brand, new(id, version, $"{brand} {product}", description,
            perServing.Scale(100000m / servingMg), Array.AsReadOnly([
                new FoodServing("g", "Gram of this product", 1000),
                new FoodServing("piece", FormattableString.Invariant($"Piece ({grams / pieces:0.###} g)"), servingMg / pieces),
                new FoodServing("label_serving", FormattableString.Invariant($"Label serving ({pieces} pieces, {grams:0.###} g)"), servingMg)]),
            new(brand, "Manufacturer nutrition label", retrieved, url, Revision: $"label.v{version}", RetrievedOn: retrieved),
            perServing, NutritionServingWeightMg: servingMg));
    }
}
