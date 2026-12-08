using System.Buffers.Binary;
using System.Buffers.Text;
using System.Globalization;
using System.IO.Compression;
using System.Text;

namespace NomNomCam.Core.Diary;

public sealed record BrandedFoodMatch(string Brand, FoodSnapshot Food);

public static class BrandedFoodCatalog
{
    private const int Version = 1;
    private static readonly FoodServing Gram = new("g", "Gram of this product", 1000);
    // Both indexes address the same immutable UTF-8 bytes. Opening one doesn't build the other.
    private static readonly Lazy<byte[]> Rows = new(() => Decompress("branded-us-2026-10-29.tsv.gz"));
    private static readonly Lazy<CodeIndex> Codes = new(IndexCodes);

    public static BrandedFoodMatch? FindByGtin(string normalizedGtin) =>
        normalizedGtin.Length == 14 && long.TryParse(normalizedGtin, NumberStyles.None, CultureInfo.InvariantCulture, out var code) &&
        Codes.Value.ByGtin.TryGetValue(code, out var offset) ? At(offset) : null;

    internal static FoodSnapshot? Find(string foodId, int version)
    {
        if (version != Version || !foodId.StartsWith("fdc-", StringComparison.Ordinal) || foodId.Length <= 4 ||
            foodId[4] == '0' || !int.TryParse(foodId.AsSpan(4), NumberStyles.None, CultureInfo.InvariantCulture, out var fdcId))
            return null;
        return Codes.Value.ById.TryGetValue(fdcId, out var offset) ? At(offset).Food : null;
    }

    internal static Stream Resource(string filename) =>
        typeof(BrandedFoodCatalog).Assembly.GetManifestResourceStream("NomNomCam.Core.Diary." + filename)
        ?? throw new InvalidDataException($"Missing bundled {filename}.");

    private static byte[] Decompress(string filename)
    {
        using var resource = Resource(filename);
        resource.Seek(-4, SeekOrigin.End);
        Span<byte> size = stackalloc byte[4];
        resource.ReadExactly(size);
        var content = new byte[BinaryPrimitives.ReadInt32LittleEndian(size)];
        resource.Position = 0;
        using var gzip = new GZipStream(resource, CompressionMode.Decompress);
        gzip.ReadExactly(content);
        return content;
    }

    private static CodeIndex IndexCodes()
    {
        var byGtin = new Dictionary<long, int>(241334);
        var byId = new Dictionary<int, int>(241334);
        var data = Rows.Value.AsSpan();
        for (var offset = 0; offset < data.Length;)
        {
            var row = data[offset..];
            if (!Utf8Parser.TryParse(row, out long gtin, out var end) || row[end] != '\t' ||
                !Utf8Parser.TryParse(row[(end + 1)..], out int id, out _))
                throw new InvalidDataException("Invalid bundled product code.");
            byGtin.Add(gtin, offset);
            byId.Add(id, offset);
            var endOfLine = row.IndexOf((byte)'\n');
            if (endOfLine < 0) throw new InvalidDataException("Truncated bundled product row.");
            offset += endOfLine + 1;
        }
        return new(byGtin, byId);
    }

    internal static BrandedFoodMatch At(int offset)
    {
        var row = Rows.Value.AsSpan(offset);
        var fields = Encoding.UTF8.GetString(row[..row.IndexOf((byte)'\n')]).Split('\t');
        int Amount(int i) => int.Parse(fields[i], NumberStyles.None, CultureInfo.InvariantCulture);
        var brand = fields[9];
        var servingMg = Amount(3);
        return new(brand, new($"fdc-{fields[1]}", Version, fields[8], $"Packaged food · {brand}",
            new(Amount(4), Amount(5), Amount(6), Amount(7)),
            Array.AsReadOnly([Gram, new FoodServing("label_serving",
                FormattableString.Invariant($"Label serving ({servingMg / 1000m:0.###} g)"), servingMg)]),
            new("USDA Agricultural Research Service", "FoodData Central Global Branded",
                DateOnly.ParseExact(fields[2], "yyyy-MM-dd", CultureInfo.InvariantCulture),
                $"https://fdc.nal.usda.gov/food-details/{fields[1]}/nutrients")));
    }

    private sealed record CodeIndex(Dictionary<long, int> ByGtin, Dictionary<int, int> ById);
}
