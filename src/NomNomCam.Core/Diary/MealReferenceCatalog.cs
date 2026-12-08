using System.Text.RegularExpressions;
using NomNomCam.Core.Recipes;

namespace NomNomCam.Core.Diary;

public sealed record MealReferenceMatch(FoodSnapshot? Preferred, FoodSnapshot[] Candidates);

public static partial class MealReferenceCatalog
{
    private static readonly MealReferenceMatch None = new(null, []);
    private static readonly Lazy<ILookup<string, Entry>> ByWord = new(() =>
        FoodCatalog.PreparedReferences.Concat(RecipeIngredientCatalog.Ingredients)
            .DistinctBy(food => (food.FoodId, food.Version)).Select(Index)
            .SelectMany(entry => entry.Words.Select(word => (word, entry)))
            .ToLookup(pair => pair.word, pair => pair.entry, StringComparer.Ordinal));

    public static MealReferenceMatch Match(string name, string? preparation = null)
    {
        var prep = preparation?.Trim().ToLowerInvariant();
        if (prep is null or "unknown" or "unspecified")
            prep = "";
        if (RanchName().Match(name.Trim()) is { Success: true } ranch)
            return Ranch(ranch, prep);
        var potato = name.Trim().ToLowerInvariant();
        if (PlainMashedPotatoes().IsMatch(potato) && prep is "" or "cooked" or "plain" or "mashed" or
                "boiled" or "cooked and mashed" or "boiled and mashed" or "ready-to-eat" or "ready to eat" ||
            potato is "potato" or "potatoes" && prep is "mashed" or "cooked and mashed" or "boiled and mashed")
        {
            var representative = RecipeIngredientCatalog.Find("fdc-169768", 1)!;
            return new(representative, [representative]);
        }

        var rice = PlainRiceName().Match(name.Trim());
        var cooked = PlainCookedRicePreparation().Match(prep);
        var plainCooked = cooked.Success || prep.Length == 0 && rice.Groups["cooking"].Success;
        var legacyId = rice.Success && plainCooked && (rice.Groups["variety"].Success || cooked.Groups["variety"].Success)
            ? "fdc-168878" : (name.Trim().ToLowerInvariant(), prep) switch
            {
                ("lentils", "cooked without salt" or "boiled without salt") => "fdc-172421",
                ("chickpeas" or "garbanzo beans", "cooked without salt" or "boiled without salt") => "fdc-173757",
                _ => null
            };
        if (legacyId is not null)
        {
            var legacy = FoodCatalog.Find(legacyId, 1)!;
            return new(legacy, [legacy]);
        }

        // A unique search hit can still be a completely different dish. Only a full identity
        // (including preparation) is preferred. More specific records are choices, not defaults.
        name = Identity(name);
        var namePhrase = Phrase(name);
        var nameWords = Words(name);
        if (nameWords.Count == 0)
            return None;
        var terms = Words($"{name} {prep}");
        var phrase = Phrase($"{name} {prep}");
        var index = ByWord.Value;
        var hits = nameWords.Select(word => index[word]).MinBy(entries => entries.Count())!
            .Where(entry => entry.Words.IsSupersetOf(terms) &&
                (entry.Head.IsSubsetOf(nameWords) || entry.Alias?.IsSubsetOf(nameWords) == true || entry.Phrase == phrase))
            .Select(entry => (entry.Food, Rank: entry.Phrase == namePhrase || entry.Phrase == phrase ||
                entry.Head.Count < entry.NameWords.Count && entry.Head.IsSubsetOf(nameWords) && entry.NameWords.SetEquals(terms)
                    ? 0 : terms.Count >= 2 && entry.Phrase == $"{phrase} nfs" ? 1 : 2, entry.NameWords.Count))
            .OrderBy(hit => hit.Rank).ThenBy(hit => hit.Count)
            .ThenBy(hit => hit.Food.Name, StringComparer.Ordinal).ThenBy(hit => hit.Food.FoodId, StringComparer.Ordinal)
            .Take(4).ToArray();
        var preferred = hits.Length > 0 && hits[0].Rank < 2 && (hits.Length == 1 || hits[0].Rank < hits[1].Rank);
        return new(preferred ? hits[0].Food : null,
            hits.Select(hit => hit.Food).ToArray());
    }

    private static MealReferenceMatch Ranch(Match name, string prep)
    {
        var variants = name.Groups["variant"].Captures.Select(capture => Variant(capture.Value)).ToList();
        if (RanchName().Match(prep) is { Success: true } description)
            variants.AddRange(description.Groups["variant"].Captures.Select(capture => Variant(capture.Value)));
        else if (prep.Replace('-', ' ') is not ("" or "plain" or "creamy" or "dressing" or "salad dressing" or
            "dip" or "sauce" or "dipping sauce" or "ready to serve" or "ready to eat"))
        {
            if (Variant(prep) is not { } specified)
                return None;
            variants.Add(specified);
        }
        if (variants.Distinct().Skip(1).Any())
            return None;
        var ids = new[] { "fdc-173592", "fdc-173591", "fdc-173593" };
        var foods = ids.Select(id => RecipeIngredientCatalog.Find(id, 1)!).ToArray();
        return new(foods.Single(food => food.FoodId == (variants.FirstOrDefault() ?? ids[0])), foods);
    }

    private static string? Variant(string value) => value.ToLowerInvariant().Replace('-', ' ') switch
    {
        "regular" => "fdc-173592", "fat free" or "nonfat" => "fdc-173591", "reduced fat" => "fdc-173593", _ => null
    };

    private static Entry Index(FoodSnapshot food)
    {
        var name = Identity(food.Name);
        var head = name.Split(',')[0];
        var alias = ParentheticalName().Match(head);
        return new(food, Phrase(name), Words(head), alias.Success ? Words(alias.Groups[1].Value) : null,
            Words(name), Words($"{name} {food.Preparation}"));
    }

    private static HashSet<string> Words(string text) => RecipeIngredientCatalog.Words(text).ToHashSet(StringComparer.Ordinal);

    private static string Phrase(string text) => string.Join(' ', RecipeIngredientCatalog.Words(text));

    private const string DistributionNote = " (Includes foods for USDA's Food Distribution Program)";
    private static string Identity(string name) =>
        name.EndsWith(DistributionNote, StringComparison.OrdinalIgnoreCase) ? name[..^DistributionNote.Length] : name;

    private sealed record Entry(FoodSnapshot Food, string Phrase, HashSet<string> Head, HashSet<string>? Alias,
        HashSet<string> NameWords, HashSet<string> Words);

    [GeneratedRegex(@"\(([\p{L} -]+)\)", RegexOptions.CultureInvariant)]
    private static partial Regex ParentheticalName();

    [GeneratedRegex(@"\A(?:plain +)?(?:(?:cooked|boiled) +)?(?:mashed +potato(?:es)?|potato(?:es)?, +mashed)\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex PlainMashedPotatoes();

    private const string RanchVariant = @"(?<variant>regular|fat[ -]free|nonfat|reduced[ -]fat)";
    [GeneratedRegex(@"\A(?:salad dressing,? +)?(?:" + RanchVariant + @" +)?ranch(?: +(?:dressing|dipping sauce|sauce|dip))?(?:,? +" + RanchVariant + @")?\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex RanchName();

    private const string WhiteRiceVariety = @"white(?: +(?:jasmine|long[- ]grain))?|(?:jasmine|long[- ]grain)(?: +white)?";
    [GeneratedRegex(@"\A(?:plain +)?(?:(?<cooking>cooked|steamed|boiled) +)?(?:(?<variety>" + WhiteRiceVariety + @") +)?rice(?: +grains)?\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex PlainRiceName();

    [GeneratedRegex(@"\A(?:plain +)?(?:cooked|steamed|boiled)(?: +(?:(?<variety>" + WhiteRiceVariety +
        @") +)?rice(?: +grains)?)?(?:, +plain)?(?:, +(?:likely +)?(?:jasmine|long[- ]grain)(?: +or +(?:jasmine|long[- ]grain))?(?: +variety)?)?\.?\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex PlainCookedRicePreparation();
}
