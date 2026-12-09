using System.Text.Json.Serialization;

namespace NomNomCam.Core.Diary;

public sealed record NutritionRange(Nutrition Low, Nutrition High,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Source = null)
{
    internal Nutrition Midpoint() => (Low + High).Scale(0.5m);
}

// Keep the original portion, not a rounded per-unit rate or the result of the last edit.
public sealed record PhotoEstimateBasis(int QuantityMilli, string Unit, Nutrition Low, Nutrition High,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Source = null)
{
    public const string ChatModel = "chat_model";
    public const int MaxKcal = 10_000;
    public const int MaxMacroGrams = 1_000;

    internal NutritionRange? Project(Portion portion, NutritionFields entered)
    {
        if (QuantityMilli is < 1 or > 10_000_000 || Source is not (null or ChatModel) ||
            Source == ChatModel && Unit == "unspecified")
            return null;
        var factor = portion.Quantity * 1000 / QuantityMilli;
        if (Unit != portion.Unit)
        {
            if (Teaspoons(Unit) is not { } original || Teaspoons(portion.Unit) is not { } current)
                return null;
            factor *= current / original;
        }
        var high = High.Scale(factor);
        if (high.KcalMilli > MaxKcal * 1000 || high.CarbsMg > MaxMacroGrams * 1000 ||
            high.ProteinMg > MaxMacroGrams * 1000 || high.FatMg > MaxMacroGrams * 1000)
            return null;
        return new(Override(Low.Scale(factor)), Override(high), Source);

        Nutrition Override(Nutrition n) => new(entered.KcalMilli ?? n.KcalMilli, entered.CarbsMg ?? n.CarbsMg,
            entered.ProteinMg ?? n.ProteinMg, entered.FatMg ?? n.FatMg);
    }

    private static decimal? Teaspoons(string unit) => unit switch { "cup" => 48, "tbsp" => 3, "tsp" => 1, _ => null };
}

public sealed record NutritionCoverage(Nutrition? Subtotal, Nutrition? Low, Nutrition? High, int CoveredCount,
    IReadOnlyList<string> MissingNames)
{
    internal static NutritionCoverage From(IReadOnlyList<DiaryItem> items)
    {
        Nutrition subtotal = default, low = default, high = default;
        var count = 0;
        var missing = new List<string>();
        foreach (var item in items.Where(i => i.Included))
        {
            if (item.Nutrition is not { KcalMilli: long k, CarbsMg: long c, ProteinMg: long p, FatMg: long f })
            {
                missing.Add(item.Name);
                continue;
            }
            var value = new Nutrition(k, c, p, f);
            var range = item.NutritionEstimate;
            subtotal += value;
            low += range?.Low ?? value;
            high += range?.High ?? value;
            count++;
        }
        return new(count == 0 ? null : subtotal, count == 0 ? null : low, count == 0 ? null : high, count, missing);
    }
}
