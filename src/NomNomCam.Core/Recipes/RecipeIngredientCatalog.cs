using System.Globalization;
using System.Text.RegularExpressions;
using NomNomCam.Core.Diary;

namespace NomNomCam.Core.Recipes;

public static partial class RecipeIngredientCatalog
{
    private const string Resource = "NomNomCam.Core.Recipes.sr-ingredients-2018-04.tsv";
    private const string Publisher = "USDA Agricultural Research Service";
    private static readonly Lazy<Index> Catalog = new(Read);

    internal static IEnumerable<FoodSnapshot> Ingredients => Catalog.Value.Entries.Select(entry => entry.Food);

    public static FoodSnapshot? Find(string id, int version) =>
        version == 1 && id.StartsWith("fdc-", StringComparison.Ordinal) ? Catalog.Value.ById.GetValueOrDefault(id) : null;

    public static FoodSnapshot? FindReference(string id, int version) =>
        Find(id, version) ?? (FoodCatalog.Find(id, version) is { } food && IsDiaryReference(food) ? food : null);

    public static FoodSnapshot[] Search(string query)
    {
        var terms = Words(query);
        if (terms.Length == 0)
            return [];

        var references = FoodCatalog.Search(query, 2).Where(IsDiaryReference).ToArray();
        return [.. SearchIngredients(query, terms, 6 - references.Length), .. references];
    }

    internal static FoodSnapshot[] SearchIngredients(string query, int limit) => SearchIngredients(query, Words(query), limit);

    private static FoodSnapshot[] SearchIngredients(string query, string[] terms, int limit)
    {
        if (terms.Length == 0) return [];
        var phrase = Phrase(terms);
        var distinct = terms.Distinct(StringComparer.Ordinal).ToArray();
        return Catalog.Value.Entries
            .Select(entry => (entry.Food, Score: Rank(entry, query, phrase, distinct)))
            .Where(match => match.Score < int.MaxValue)
            .OrderBy(match => match.Score)
            .ThenBy(match => match.Food.Name, StringComparer.Ordinal)
            .ThenBy(match => match.Food.FoodId, StringComparer.Ordinal)
            .Take(limit).Select(match => match.Food).ToArray();
    }

    private static int Rank(Entry entry, string query, string phrase, string[] terms)
    {
        if (entry.Food.FoodId.Equals(query.Trim(), StringComparison.OrdinalIgnoreCase) || entry.Phrase == phrase)
            return 0;
        if (!terms.All(term => entry.Words.Contains(term)))
            return int.MaxValue;
        return (entry.Phrase.Contains(phrase, StringComparison.Ordinal) ? 1 : 100) + entry.Words.Count - terms.Length;
    }

    internal static string[] Words(string value) =>
        SplitWords().Split(value.ToLowerInvariant()).Where(word => word.Length > 0).Select(word => word switch
        {
            "tomatoes" => "tomato",
            "potatoes" => "potato",
            _ when word.Length > 3 && word.EndsWith('s') && !word.EndsWith("ss", StringComparison.Ordinal) => word[..^1],
            _ => word
        }).ToArray();

    private static string Phrase(string[] words) => $" {string.Join(' ', words)} ";

    private static bool IsDiaryReference(FoodSnapshot food) => food.Source.Publisher == Publisher &&
        food.Source.Dataset is "FoodData Central SR Legacy" or "FoodData Central FNDDS 2021–2023";

    private static Index Read()
    {
        using var stream = typeof(RecipeIngredientCatalog).Assembly.GetManifestResourceStream(Resource)
            ?? throw new InvalidOperationException($"Missing embedded catalog {Resource}.");
        using var reader = new StreamReader(stream);
        var entries = new List<Entry>();
        while (reader.ReadLine() is { } line)
        {
            var fields = line.Split('\t');
            var id = fields[0];
            var servings = new List<FoodServing> { new("g", "Gram of this USDA reference food", 1000) };
            for (var i = 6; i < fields.Length; i += 3)
                servings.Add(new(fields[i], $"USDA: {fields[i + 1]}", Fixed(fields[i + 2])));
            // USDA describes the preparation (including raw vs. cooked) in the item name.
            var food = new FoodSnapshot($"fdc-{id}", 1, fields[1], "",
                new(Fixed(fields[2]), Fixed(fields[3]), Fixed(fields[4]), Fixed(fields[5])), servings.AsReadOnly(),
                new(Publisher, "FoodData Central SR Legacy (April 2018)", new(2019, 4, 1),
                    $"https://fdc.nal.usda.gov/food-details/{id}/nutrients"));
            var words = Words(food.Name);
            entries.Add(new(food, Phrase(words), words.ToHashSet(StringComparer.Ordinal)));
        }
        return new(entries, entries.ToDictionary(entry => entry.Food.FoodId, entry => entry.Food, StringComparer.Ordinal));
    }

    private static long Fixed(string value) => long.Parse(value, NumberStyles.None, CultureInfo.InvariantCulture);

    [GeneratedRegex(@"[^\p{L}\p{M}\p{Nd}]+", RegexOptions.CultureInvariant)]
    private static partial Regex SplitWords();

    private sealed record Entry(FoodSnapshot Food, string Phrase, HashSet<string> Words);
    private sealed record Index(List<Entry> Entries, Dictionary<string, FoodSnapshot> ById);
}
