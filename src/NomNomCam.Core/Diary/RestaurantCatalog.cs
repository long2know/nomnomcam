using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace NomNomCam.Core.Diary;

public sealed record RestaurantSearch(string Match, IReadOnlyList<FoodSnapshot> Foods, bool HasMore = false);

public static partial class RestaurantCatalog
{
    public const string ServingUnit = "listed_serving";
    internal const string IdPrefix = "restaurant-";
    private const int Version = 1;
    private const int MaxResults = 12;
    private const string Revision = "c5f7089b534fc794e89ac612c8866d735080ada2";
    private static readonly FoodAttribution Attribution = new("Snackly", "U.S. Restaurant Nutrition compilation",
        new(2026, 12, 6), "https://caloaiapp.com/coach-score-index", "CC BY 4.0",
        "https://creativecommons.org/licenses/by/4.0/", Revision,
        $"https://github.com/liadeliyahu11/us-restaurant-nutrition-dataset/blob/{Revision}/coach-score-items.csv");
    private static readonly IReadOnlyList<FoodServing> Servings = Array.AsReadOnly(
        new[] { new FoodServing(ServingUnit, "Listed serving", null) });
    private static readonly FoodSnapshot[] Foods = Read();
    private static readonly Dictionary<(string Id, int Version), FoodSnapshot> Versions =
        Foods.ToDictionary(food => (food.FoodId, food.Version));
    private static readonly Dictionary<string, SearchEntry[]> Chains = Foods
        .GroupBy(food => Normalize(food.Restaurant!), StringComparer.Ordinal)
        .ToDictionary(group => group.Key, group => group.Select(food =>
        {
            var title = Normalize(food.Name);
            return new SearchEntry(food, title, title.Split(' '));
        }).ToArray(), StringComparer.Ordinal);
    private static readonly Dictionary<string, string> ChainAliases = new(StringComparer.Ordinal)
    {
        ["cheesecake factory"] = "the cheesecake factory",
        ["panera"] = "panera bread",
        ["popeyes"] = "popeyes louisiana kitchen",
        ["chipotle"] = "chipotle mexican grill",
        ["in n out"] = "in n out burger"
    };

    public static FoodSnapshot? Find(string foodId, int version) =>
        Versions.GetValueOrDefault((foodId, version));

    public static RestaurantSearch Search(string restaurant, string dish)
    {
        var chain = Normalize(restaurant);
        var title = Normalize(dish);
        if (title.Length == 0 || !Chains.TryGetValue(ChainAliases.GetValueOrDefault(chain, chain), out var entries))
            return new("no_match", []);

        var exact = entries.Where(entry => entry.Title == title).ToArray();
        if (exact.Length == 1)
            return new("exact", [exact[0].Food]);

        var terms = title.Split(' ');
        var candidates = exact.Length > 0 ? exact : entries
            .Where(entry => terms.All(term => entry.Words.Contains(term, StringComparer.Ordinal)))
            .OrderBy(entry => entry.Words.Length)
            .ThenBy(entry => entry.Title, StringComparer.Ordinal)
            .Take(MaxResults + 1).ToArray();

        return candidates.Length == 0 ? new("no_match", []) :
            new("candidates", candidates.Take(MaxResults).Select(entry => entry.Food).ToArray(),
                candidates.Length > MaxResults);
    }

    private static string Normalize(string value)
    {
        value = Marks().Replace(value, "").Normalize(NormalizationForm.FormKC).ToLowerInvariant();
        value = WithAbbreviation().Replace(value, "with").Replace("&", " and ", StringComparison.Ordinal);
        return string.Join(' ', Words().Matches(value).Select(match => match.Value));
    }

    [GeneratedRegex("[®™℠'’]", RegexOptions.CultureInvariant)]
    private static partial Regex Marks();

    [GeneratedRegex(@"\bw/(?=\s|$)", RegexOptions.CultureInvariant)]
    private static partial Regex WithAbbreviation();

    [GeneratedRegex(@"\p{Nd}+(?:[./]\p{Nd}+)*(?![\p{L}\p{Nd}])|[\p{L}\p{Nd}]+", RegexOptions.CultureInvariant)]
    private static partial Regex Words();

    private static FoodSnapshot[] Read()
    {
        const string resource = "NomNomCam.Core.Diary.restaurant-2026-12-06.tsv";
        using var stream = typeof(RestaurantCatalog).Assembly.GetManifestResourceStream(resource)
            ?? throw new InvalidDataException("The restaurant nutrition reference is missing.");
        using var reader = new StreamReader(stream);
        if (reader.ReadLine() != "id\tchain\titem\tkcalMilli\tcarbsMg\tproteinMg\tfatMg")
            throw new InvalidDataException("The restaurant nutrition reference has an unknown format.");

        var foods = new List<FoodSnapshot>();
        while (reader.ReadLine() is { } line)
        {
            var fields = line.Split('\t');
            if (fields.Length != 7 || fields[0].Length != 24 || fields[1].Length == 0 || fields[2].Length == 0)
                throw new InvalidDataException("A restaurant nutrition reference row is malformed.");
            var perServing = new Nutrition(Nutrient(fields[3]), Nutrient(fields[4]), Nutrient(fields[5]), Nutrient(fields[6]));
            foods.Add(new($"{IdPrefix}{fields[0]}", Version, fields[2], "As listed", null, Servings, Attribution,
                perServing, fields[1]));
        }
        return foods.ToArray();
    }

    private static long Nutrient(string text) =>
        long.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var value) && value <= 100_000_000
            ? value : throw new InvalidDataException("An invalid nutrient was found in the restaurant nutrition reference.");

    private sealed record SearchEntry(FoodSnapshot Food, string Title, string[] Words);
}
