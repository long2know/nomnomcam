using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using NomNomCam.Api.Diary;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record ChatInput(int BaseRevision, string Message, ChatContext? Context = null);
internal sealed record ChatContext(string? Intent = null, string? SelectedItemId = null, Portion? Portion = null);
internal sealed record InferenceQuestion(string Code, string Message, string? ItemId = null,
    Portion? SuggestedPortion = null, string[]? Units = null);

internal static partial class EditScoping
{
    internal static readonly string[] StandardUnits = ["g", "cup", "cup_cooked", "tbsp", "tbsp_cooked", "tsp", "piece", "portion"];
    private static readonly string[] Intents = ["setPortion", "replaceFood", "include", "exclude", "addItem", "removeItem"];
    private static readonly string[] ShortNames = ["rice", "curry", "chutney", "lentils", "chickpeas", "chili", "minestrone"];

    internal static (EditScope? Scope, InferenceQuestion? Question) Resolve(ChatInput input, DiaryDocument draft)
    {
        var context = input.Context;
        var intent = context?.Intent;
        if (intent is not null && !Intents.Contains(intent, StringComparer.Ordinal) ||
            context?.Portion is { } given && (intent is not ("setPortion" or "addItem") || !ValidQuantity(given.Quantity) ||
                !ProposalPlanner.IsPlain(given.Unit, 32)))
            throw InvalidContext();

        var selected = context?.SelectedItemId is { } id
            ? draft.Items.SingleOrDefault(item => item.Id == id) ?? throw InvalidContext() : null;
        if (intent is null)
            return (null, new("choose_intent", "Choose one action and, for an existing food, select its row.", selected?.Id));
        if (intent == "addItem" && selected is not null)
            throw InvalidContext();

        var targetText = intent == "replaceFood" ? Replacement().Split(input.Message, 2)[0] : input.Message;
        var message = Key(targetText);
        var named = draft.Items.Where(item => Mentions(message, item.Name)).ToArray();
        var target = selected;
        if (intent != "addItem")
        {
            if (named.Length > 1 || named.Length == 1 && selected is not null && selected.Id != named[0].Id ||
                named.Length == 0 && selected is not null && !RefersToSelection(input.Message, intent))
                return (null, new("choose_item", "Select the intended row and name only that food, or refer to the selected item."));
            target ??= named.Length == 1 ? named[0] : null;
            if (target is null)
                return (null, new("choose_item", "Which food row should this change? Select one row."));
        }

        if (intent == "replaceFood" && target?.ManualPerUnit is { } nutrients &&
            (nutrients.KcalMilli.HasValue || nutrients.CarbsMg.HasValue || nutrients.ProteinMg.HasValue || nutrients.FatMg.HasValue))
            return (null, new("manual_nutrition_pinned", "Replace this food manually to review its pinned nutrition.", target.Id));
        if (intent == "include" && target!.Included || intent == "exclude" && !target!.Included)
            return (null, new("no_change", "This row already has the selected inclusion state.", target.Id));
        if (Negated().IsMatch(input.Message))
            return (null, new("choose_intent", "State the single change to propose, rather than a negated instruction.", target?.Id));

        Portion? approvedPortion = null;
        if (intent is "setPortion" or "addItem")
        {
            var units = Units(target);
            var measured = ReadMeasures(input.Message, units);
            var spoon = Unmeasured().IsMatch(input.Message);
            var explicitPortion = context?.Portion;
            if (explicitPortion is not null && !units.Contains(explicitPortion.Unit, StringComparer.Ordinal))
                return (null, NeedPortion(target, units, "Use a unit listed for this row, or edit the food and nutrition manually."));
            if (Relative().IsMatch(input.Message) || measured.Length > 1 ||
                explicitPortion is not null && measured.Length == 1 && measured[0] != explicitPortion)
                return (null, NeedPortion(target, units, "Which single quantity and unit should be used?"));
            approvedPortion = explicitPortion ?? (spoon ? null : measured.SingleOrDefault());
            if (approvedPortion is null)
                return (null, NeedPortion(target, units, spoon
                    ? "Serving spoons, scoops, and ladles vary. Enter a measured quantity and unit, or edit the portion manually."
                    : "Enter one measured quantity and a supported unit. No conversion was assumed."));
        }
        return (new(intent, target?.Id, approvedPortion), null);
    }

    internal static bool NamesCandidate(string message, string intent, string candidate)
    {
        var text = intent == "replaceFood" ? Replacement().Split(message, 2) : [message];
        var name = Key(candidate);
        return name.Length > 0 && (intent != "replaceFood" || text.Length == 2) && Contains(Key(text[^1]), name);
    }

    private static InferenceQuestion NeedPortion(DiaryItem? item, string[] units, string message) =>
        new("need_portion", message, item?.Id, item?.Portion, units);

    internal static bool ValidQuantity(decimal quantity) =>
        quantity is >= 0.001m and <= 10000m && decimal.Round(quantity, 3) == quantity;

    private static string[] Units(DiaryItem? item)
    {
        if (item?.Food is { } food)
            return food.Servings.Select(serving => serving.Unit).ToArray();
        if (item is null)
            return StandardUnits;
        return item.ManualPerUnit is not { KcalMilli: null, CarbsMg: null, ProteinMg: null, FatMg: null }
            ? [item.Portion.Unit]
            : StandardUnits.Append(item.Portion.Unit).Distinct(StringComparer.Ordinal).ToArray();
    }

    private static bool Mentions(string text, string name)
    {
        var key = Key(name);
        return key.Length > 0 && Contains(text, key) ||
            ShortNames.Any(shortName => Contains(key, shortName) && Contains(text, shortName));
    }

    private static bool Contains(string text, string term) =>
        (" " + text + " ").Contains(" " + term + " ", StringComparison.Ordinal);

    private static string Key(string value) => string.Join(' ', Words().Matches(value.Normalize(NormalizationForm.FormKC).ToLowerInvariant())
        .Select(match => match.Value));

    private static bool RefersToSelection(string message, string intent)
    {
        if (intent == "setPortion")
        {
            var text = SpoonAmount().Replace(Measures().Replace(message.Trim(), " amount "), " amount ");
            return Key(text) is "amount" or "set amount" or "change amount" or "make it amount" or "set it to amount"
                or "change it to amount" or "set this to amount" or "use amount" or "use this amount" or "set the portion";
        }
        var key = Key(message);
        return intent switch
        {
            "include" => key is "include" or "include it" or "include this item",
            "exclude" => key is "exclude" or "exclude it" or "exclude this item",
            "removeItem" => key is "remove" or "remove it" or "remove this item",
            "replaceFood" => key.StartsWith("replace this item with ", StringComparison.Ordinal) ||
                key.StartsWith("replace it with ", StringComparison.Ordinal),
            _ => false
        };
    }

    private static Portion[] ReadMeasures(string message, string[] units)
    {
        var result = new List<Portion>(2);
        foreach (Match match in Measures().Matches(message))
        {
            var value = match.Groups["value"].Value.ToLowerInvariant();
            var halves = value.Split('/');
            decimal amount;
            if (halves is [var first, var second])
            {
                if (!int.TryParse(first, out var numerator) || !int.TryParse(second, out var denominator) || denominator <= 0)
                    continue;
                amount = (decimal)numerator / denominator;
            }
            else if (value is "half" or "one" or "two" or "three")
                amount = value == "half" ? 0.5m : value == "one" ? 1m : value == "two" ? 2m : 3m;
            else if (!decimal.TryParse(value, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out amount))
                continue;

            var unit = match.Groups["unit"].Value.ToLowerInvariant() switch
            {
                "gram" or "grams" => "g",
                "cups" => "cup",
                "tablespoon" or "tablespoons" => "tbsp",
                "teaspoon" or "teaspoons" => "tsp",
                "pieces" => "piece",
                "portions" => "portion",
                var canonical => canonical
            };
            if (!units.Contains(unit, StringComparer.Ordinal) && unit is "cup" or "tbsp" &&
                units.Contains(unit + "_cooked", StringComparer.Ordinal))
                unit += "_cooked";
            if (ValidQuantity(amount) && units.Contains(unit, StringComparer.Ordinal))
                result.Add(new(amount, unit));
        }
        return result.Distinct().ToArray();
    }

    private static DiaryFailure InvalidContext() =>
        new(422, "invalid_ai_context", "Choose a valid action, measured portion, and an item ID from this draft.");

    [GeneratedRegex(@"[\p{L}\p{M}\p{N}]+", RegexOptions.CultureInvariant)]
    private static partial Regex Words();

    [GeneratedRegex(@"\b(?:spoons?|scoops?|ladles?)\b", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex Unmeasured();

    [GeneratedRegex(@"\b(?:[0-9]+|half|one|two|three)\s+(?:serving\s+)?(?:spoons?|scoops?|ladles?)\b",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex SpoonAmount();

    [GeneratedRegex(@"\b(?:by|less|more|minus|plus|additional|another)\b|(?<!\w)[+\-−]\s*[0-9]",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex Relative();

    [GeneratedRegex(@"\b(?:not|never|don't|do not)\b", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex Negated();

    [GeneratedRegex(@"\s+with\s+", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex Replacement();

    [GeneratedRegex(@"(?<![\p{L}\d.,/\-])(?<value>[0-9]{1,3}/[0-9]{1,3}|[0-9]{1,5}(?:\.[0-9]{1,3})?|half|one|two|three)(?:\s+an?\s+|\s*)(?<unit>grams?|g|cup_cooked|cups?|tablespoons?|tbsp_cooked|tbsp|teaspoons?|tsp|pieces?|portions?)\b",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex Measures();
}
