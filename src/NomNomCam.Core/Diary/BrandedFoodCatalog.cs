using System.Globalization;
using System.IO.Compression;

namespace NomNomCam.Core.Diary;

public sealed record BrandedFoodMatch(string Brand, FoodSnapshot Food);

public static class BrandedFoodCatalog
{
    private const string ResourceName = "NomNomCam.Core.Diary.branded-us-2026-10-29.tsv.gz";
    private const int Version = 1;
    private const string Dataset = "FoodData Central Global Branded";
    private static readonly FoodServing Gram = new("g", "Gram of this product", 1000);
    private static readonly Lazy<Index> Catalog = new(Read);

    public static BrandedFoodMatch? FindByGtin(string normalizedGtin) =>
        normalizedGtin.Length == 14 && long.TryParse(normalizedGtin, NumberStyles.None, CultureInfo.InvariantCulture, out var code) &&
        Catalog.Value.ByGtin.TryGetValue(code, out var index)
            ? new(Catalog.Value.Rows[index].Brand, Catalog.Value.Rows[index].Snapshot())
            : null;

    internal static FoodSnapshot? Find(string foodId, int version)
    {
        if (version != Version || !foodId.StartsWith("fdc-", StringComparison.Ordinal) || foodId.Length <= 4 ||
            foodId[4] == '0' || !int.TryParse(foodId.AsSpan(4), NumberStyles.None, CultureInfo.InvariantCulture, out var fdcId))
            return null;
        return Catalog.Value.ById.TryGetValue(fdcId, out var index) ? Catalog.Value.Rows[index].Snapshot() : null;
    }

    private static Index Read()
    {
        using var resource = typeof(BrandedFoodCatalog).Assembly.GetManifestResourceStream(ResourceName)
            ?? throw new InvalidOperationException($"Missing embedded catalog {ResourceName}.");
        using var reader = new StreamReader(new GZipStream(resource, CompressionMode.Decompress));
        var byGtin = new Dictionary<long, int>();
        var byId = new Dictionary<int, int>();
        var rows = new List<Entry>();
        while (reader.ReadLine() is { } line)
        {
            var fields = line.Split('\t');
            var id = Amount(fields[1]);
            byGtin.Add(long.Parse(fields[0], NumberStyles.None, CultureInfo.InvariantCulture), rows.Count);
            byId.Add(id, rows.Count);
            rows.Add(new(id, DateOnly.ParseExact(fields[2], "yyyy-MM-dd", CultureInfo.InvariantCulture),
                Amount(fields[3]), new(Amount(fields[4]), Amount(fields[5]), Amount(fields[6]), Amount(fields[7])),
                fields[8], fields[9]));
        }
        return new(byGtin, byId, rows);
    }

    private static int Amount(string field) => int.Parse(field, NumberStyles.None, CultureInfo.InvariantCulture);

    private sealed record Index(Dictionary<long, int> ByGtin, Dictionary<int, int> ById, List<Entry> Rows);

    private readonly record struct Entry(
        int FdcId, DateOnly PublishedOn, int ServingMg, Nutrition Nutrition, string Name, string Brand)
    {
        internal FoodSnapshot Snapshot() => new($"fdc-{FdcId}", Version, Name, $"Packaged food · {Brand}", Nutrition,
            Array.AsReadOnly([Gram, new FoodServing("label_serving",
                FormattableString.Invariant($"Label serving ({ServingMg / 1000m:0.###} g)"), ServingMg)]),
            new("USDA Agricultural Research Service", Dataset, PublishedOn,
                $"https://fdc.nal.usda.gov/food-details/{FdcId}/nutrients"));
    }
}
