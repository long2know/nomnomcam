using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace NomNomCam.Core.Diary;

internal static partial class FoodWords
{
    internal sealed record Alias(string Phrase, string[] Names, string? Broader = null, bool Ordered = false);
    internal sealed record Query(string Literal, string[] Terms, string[] Dish, Alias? Alias);

    // Replace a dish phrase, not the entire query: retain the user's brand, filling and preparation.
    private static readonly Alias[] Aliases =
    [
        new("soup dumpling", ["soup filled steamed dumpling", "soup filled dumpling", "soup dumpling",
            "xiao long bao", "xiao lung bao", "xiaolong bao", "xiao longbao", "xiaolongbao", "小笼包", "小籠包"],
            "steamed dumpling", Ordered: true),
        new("pad thai", ["pad thai", "phad thai", "phat thai"]),
        new("pot sticker", ["pot sticker", "potsticker", "gyoza"]),
        new("chickpea", ["chickpea", "garbanzo bean", "garbanzo"]),
        new("green onion", ["green onion", "spring onion", "scallion"]),
        new("eggplant", ["eggplant", "aubergine"]),
        new("zucchini", ["zucchini", "courgette"]),
        new("yogurt", ["yogurt", "yoghurt"])
    ];

    private static readonly HashSet<string> MenuWords = new(StringComparer.Ordinal)
        { "a", "an", "the", "of", "with", "and", "our", "house", "freshly", "handmade", "served", "style", "special" };

    internal static string Literal(string value) => string.Join(' ', Tokens(value));
    internal static string[] Terms(string value) => Tokens(value).Select(Stem).ToArray();

    // Stemming is useful for finding candidates, but “fries” and “fried” play different roles.
    // Require the side or the preparation in the food name itself, not across a brand and title.
    internal static Regex? RequiredPhrase(string literal) =>
        SteakFries().IsMatch(literal) ? SteakFries() : FriedSteak().IsMatch(literal) ? FriedSteak() : null;

    [GeneratedRegex(@"\b(?:steak (?:cut )?(?:french )?(?:fries|fry|fried potatoes)|fries steak cut potatoes)\b")]
    private static partial Regex SteakFries();

    [GeneratedRegex(@"\bfried steak\b")]
    private static partial Regex FriedSteak();

    internal static Query Parse(string text)
    {
        var literal = Literal(text);
        var words = Terms(text);
        foreach (var alias in Aliases)
        foreach (var name in alias.Names)
        {
            var phrase = name.Split(' ');
            for (var i = 0; i + phrase.Length <= words.Length; i++)
            {
                if (!phrase.Select((word, j) => word == words[i + j] ||
                        word.Length >= 5 && Near(word, words[i + j])).All(hit => hit)) continue;
                var canonical = alias.Phrase.Split(' ');
                return new(literal, Meaningful([.. words[..i], .. canonical, .. words[(i + phrase.Length)..]]),
                    canonical, alias);
            }
        }
        // A trailing "with ..." often describes sides or garnishes. Never relax to just a stray word.
        var split = Array.IndexOf(words, "with");
        var head = split > 0 ? Meaningful(words[..split]) : [];
        return new(literal, Meaningful(words), head.Length >= 2 ? head : [], null);
    }

    internal static IEnumerable<string> Forms(string stem)
    {
        yield return stem;
        if (stem == "fry") yield return "fried";
        yield return stem.Length > 1 && stem.EndsWith('y') ? stem[..^1] + "ies" :
            stem.EndsWith("ch", StringComparison.Ordinal) || stem.EndsWith("sh", StringComparison.Ordinal) ||
            stem.EndsWith('x') || stem.EndsWith('s') || stem is "tomato" or "potato" ? stem + "es" : stem + "s";
    }

    private static string[] Meaningful(string[] terms) => terms.Where(term => !MenuWords.Contains(term))
        .Distinct(StringComparer.Ordinal).ToArray();

    private static string[] Tokens(string value)
    {
        var plain = new string(value.Normalize(NormalizationForm.FormD).Where(c =>
            CharUnicodeInfo.GetUnicodeCategory(c) != UnicodeCategory.NonSpacingMark).ToArray()).ToLowerInvariant();
        return Word().Matches(plain).Select(match => match.Value).ToArray();
    }

    private static string Stem(string word) => word switch
    {
        "tomatoes" or "potatoes" => word[..^2],
        "fried" => "fry",
        _ when word.Length > 4 && word.EndsWith("ies", StringComparison.Ordinal) => word[..^3] + "y",
        _ when word.EndsWith("ches", StringComparison.Ordinal) || word.EndsWith("shes", StringComparison.Ordinal) ||
            word.EndsWith("xes", StringComparison.Ordinal) || word.EndsWith("sses", StringComparison.Ordinal) => word[..^2],
        _ when word.Length > 3 && word.EndsWith('s') && !(word.EndsWith("ss", StringComparison.Ordinal) ||
            word.EndsWith("us", StringComparison.Ordinal) || word.EndsWith("is", StringComparison.Ordinal)) => word[..^1],
        _ => word
    };

    // One insertion, deletion, substitution or adjacent transpose, only against the small known alias table.
    private static bool Near(ReadOnlySpan<char> a, ReadOnlySpan<char> b)
    {
        if (Math.Abs(a.Length - b.Length) > 1) return false;
        var i = 0;
        while (i < a.Length && i < b.Length && a[i] == b[i]) i++;
        if (i == a.Length || i == b.Length) return true;
        if (a.Length != b.Length)
            return a.Length > b.Length ? a[(i + 1)..].SequenceEqual(b[i..]) : a[i..].SequenceEqual(b[(i + 1)..]);
        return a[(i + 1)..].SequenceEqual(b[(i + 1)..]) ||
            i + 1 < a.Length && a[i] == b[i + 1] && a[i + 1] == b[i] && a[(i + 2)..].SequenceEqual(b[(i + 2)..]);
    }

    [GeneratedRegex(@"[\p{L}\p{Nd}]+", RegexOptions.CultureInvariant)]
    private static partial Regex Word();
}
