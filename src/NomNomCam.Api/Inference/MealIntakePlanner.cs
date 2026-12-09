using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record IntakeChange(string Kind,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] DescribedFood[]? Foods = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Dictionary<string, string?>? Context = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] ContextPortionReview? PortionReview = null);
internal sealed record ContextPortionReview(string Status, string ItemId,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Portion? Portion = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] InferenceQuestion? Question = null);
internal sealed record DescribedFood(string Name,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Portion? StatedPortion,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? Included,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] ChatEstimate? RoughEstimate);
internal sealed record ChatEstimate(string Source, decimal[] Low, decimal[] High,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? PortionAssumption);
internal sealed record ModelFood(string Name, string? AmountText = null, bool? Included = null, string? Assumption = null,
    PhotoNutrientBounds? Bounds = null);

internal static partial class MealIntakePlanner
{
    internal static MealTurn Project(MealTurn turn)
    {
        // Even a food's editable name could contain a private address. For unstructured chat,
        // a handle needs only the matching words, never the rest of the saved label.
        var named = Words().Matches(turn.Message).Select(m => m.Value).ToHashSet(StringComparer.OrdinalIgnoreCase);
        return turn with { Rows = turn.Rows.Select(row => row with { Label = string.Join(' ', Words().Matches(row.Label)
            .Select(m => m.Value).Where(word => !word.Any(char.IsDigit) && named.Contains(word)).Distinct(StringComparer.OrdinalIgnoreCase)) }).ToArray() };
    }

    internal static ProposalPlan<IntakeChange> Read(DiaryDocument basis, MealTurn turn, JsonElement result, MealDialogue dialogue)
    {
        var kind = result.GetProperty("kind").GetString();
        if (kind == "clarify") return result.GetProperty("reason").GetString() is "separateChanges"
            ? ProposalPlan<IntakeChange>.Clarify(SplitQuestion(turn)) : Ask(result.GetProperty("reason").GetString());
        var initial = kind == "initialItems";
        if (MealDialogue.IsReadOnly(turn.Message) &&
            (!initial || !ActualMeal().IsMatch(turn.Message) || Hypothetical().IsMatch(turn.Message)))
            return Ask(initial ? "foods" : "dish");

        var spaces = new List<(int Start, int End)>();
        Dictionary<string, string?>? changes = null;
        var metadata = basis.Metadata;
        if (result.TryGetProperty("context", out var fields))
        {
            changes = [];
            foreach (var field in fields.EnumerateObject())
            {
                var name = field.Name;
                var value = field.Value.GetString();
                if (value is null)
                {
                    if (initial || !ExplicitClear(turn.Message, name)) continue;
                }
                else
                {
                    if (!ProposalPlanner.IsPlain(value, name == "dishName" ? 160 : 120) || PrivateLabel().IsMatch(value) ||
                        NegativeField().IsMatch(value) ||
                        Quote(turn.Message, value) is not { } at ||
                        RejectedBefore().IsMatch(turn.Message[..at.Start]) || RejectedAfter().IsMatch(turn.Message[at.End..]) ||
                        WrongContextRole(name, turn.Message[..at.Start], turn.Message[at.End..]) ||
                        spaces.Any(span => Overlap(span, at))) return Ask(name);
                    value = turn.Message[at.Start..at.End];
                    spaces.Add(at);
                }
                changes.Add(name, value);
                metadata ??= new();
                metadata = name switch
                {
                    "dishName" => metadata with { DishName = value },
                    "restaurantName" => metadata with { RestaurantName = value },
                    "locality" => metadata with { Locality = value },
                    _ => throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic)
                };
            }
            if (changes.Count == 0)
            {
                if (!initial) return Ask("dish");
                changes = null;
            }
        }

        var items = basis.Items.Select(ProposalPlanner.Editable).ToList();
        var document = ProposalPlanner.Document(basis, items) with { Metadata = metadata };
        if (!initial)
        {
            var remaining = turn.Message.ToCharArray();
            foreach (var (start, end) in spaces) Array.Fill(remaining, ' ', start, end - start);
            var hasClause = result.TryGetProperty("portionClause", out var quoted);
            if (hasClause || RowInstruction().IsMatch(ClearField().Replace(new string(remaining), "")) ||
                MealDialogue.HasIndependentFoodClause(new string(remaining), turn))
                return dialogue.ContextPortion(document, changes!, hasClause ? quoted.GetString() : null);
            if (metadata == basis.Metadata) return ProposalPlan<IntakeChange>.Clarify(
                new("no_change", "Those meal details are already in the current review. Which detail should change?"));
            return new(new("mealContext", Context: changes), document, [], null);
        }

        var stated = new List<DescribedFood>();
        var spans = new List<(int Start, int End)>();
        var estimates = new Dictionary<int, EstimateFields>();
        var suggestions = new Dictionary<int, SuggestedPortion>();
        foreach (var entry in result.GetProperty("foods").EnumerateArray())
        {
            var model = entry.Deserialize<ModelFood>(ProposalContracts.StrictJson)!;
            if (!ProposalPlanner.IsPlain(model.Name, 120) || PrivateLabel().IsMatch(model.Name) || Narration().IsMatch(model.Name) ||
                model.Name.Contains(',') && model.Name.Contains(" and ", StringComparison.OrdinalIgnoreCase) ||
                Quote(turn.Message, model.Name) is not { } at || spans.Any(s => Overlap(s, at)) ||
                changes?.Any(pair => pair.Key != "dishName" && pair.Value is not null &&
                    Quote(turn.Message, pair.Value) is { } place && Overlap(place, at)) == true) return Ask("foods");
            var name = turn.Message[at.Start..at.End];
            var prefix = turn.Message[..at.Start];
            var suffix = turn.Message[at.End..];
            var amountBefore = BeforeAmount().Match(prefix);
            var skipped = SkippedBefore().IsMatch(prefix) || SkippedAfter().IsMatch(suffix) ||
                amountBefore.Success && SkippedBefore().IsMatch(prefix[..amountBefore.Index]);
            if (model.Included == false && !skipped) return Ask("foods");
            if (!ReadAmount(model.AmountText, prefix, suffix, out var portion)) return Ask("portion");
            var item = new DiaryItemInput(!skipped, portion ?? new(1, "unspecified"), Name: name);
            if (portion is not null && Reference(name, portion, metadata?.RestaurantName) is { } reference)
                item = ProposalPlanner.Link(item, reference);
            ChatEstimate? rough = null;
            if (!skipped && item.FoodId is null && !ProposalPlanner.Unidentified(name) && model.Bounds is { } bounds &&
                bounds.ValidFor(new(item.Portion.Quantity, item.Portion.Unit)) && bounds.High[0] > bounds.Low[0] &&
                (portion is not null || model.Assumption is not null))
            {
                rough = new("chat_model", bounds.Low, bounds.High, portion is null ? $"If eaten as a {model.Assumption}." : null);
                var accepted = portion ?? new Portion(1, model.Assumption!);
                var estimate = bounds.At(new(accepted.Quantity, accepted.Unit)) with { Source = PhotoEstimateBasis.ChatModel };
                if (portion is not null)
                    item = item with { EstimateBasis = estimate };
                else
                    suggestions.Add(items.Count, new(accepted, estimate));
            }
            estimates[items.Count] = EstimateFields.Portion | EstimateFields.Included |
                (item.FoodId is null ? EstimateFields.Name : EstimateFields.None);
            items.Add(item);
            stated.Add(new(name, portion, skipped ? false : null, rough));
            spans.Add(at);
        }
        // A named composite is not also a serving of every word within it (e.g. "steak fries").
        spans.Sort();
        if (spans.Zip(spans.Skip(1)).Any(pair => string.IsNullOrWhiteSpace(turn.Message[pair.First.End..pair.Second.Start])) ||
            stated.Count > 1 && stated.Any(f => Combo().IsMatch(f.Name))) return Ask("foods");
        var uncertain = stated.FirstOrDefault(f => f.Included != false && f.StatedPortion is null);
        if (uncertain is not null && basis.Questions.Count < 12)
            document = document with { Questions = [.. basis.Questions, $"How much {uncertain.Name} did you eat?"] };
        return new(new("initialItems", stated.ToArray(), changes), document, estimates, null,
            Suggestions: suggestions.Count > 0 ? suggestions : null);
    }

    private static FoodSnapshot? Reference(string name, Portion portion, string? restaurant)
    {
        if (portion.Unit == RestaurantCatalog.ServingUnit)
            return restaurant is not null && RestaurantCatalog.Search(restaurant, name) is { Match: "exact", Foods: [var exact] }
                ? exact : null;
        var candidate = MealReferenceCatalog.Match(name).Preferred;
        return candidate?.Servings.Any(s => s.Unit == portion.Unit) == true ? candidate : null;
    }

    private static bool ExplicitClear(string message, string field)
    {
        var label = field switch { "dishName" => "dish", "restaurantName" => "restaurant", _ => "(?:locality|town|city|location)" };
        return Regex.IsMatch(message, $@"\b(?:clear|remove|forget|unset)\s+(?:(?:the|my|stated)\s+)?{label}\b",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }

    private static bool WrongContextRole(string field, string prefix, string suffix) => field switch
    {
        "dishName" => RestaurantPrefix().IsMatch(prefix) || TownPrefix().IsMatch(prefix),
        "restaurantName" => TownPrefix().IsMatch(prefix),
        "locality" => RestaurantPrefix().IsMatch(prefix) && TownSuffix().IsMatch(suffix),
        _ => false
    };

    // A provider can quote a quantity, not choose a conversion or move a nearby food's portion.
    private static bool ReadAmount(string? evidence, string prefix, string suffix, out Portion? portion)
    {
        portion = null;
        var nearby = BeforeAmount().Match(prefix);
        if (!nearby.Success) nearby = AfterAmount().Match(suffix);
        if (evidence is null && !nearby.Success) return true;
        var words = nearby.Groups["amount"].Value.Trim();
        var normalized = NormalizeMeasure(words);
        if (evidence is not null && !string.Equals(words, evidence.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            // The original, adjacent user text is authoritative. "1 tbsp" may echo "one tablespoon",
            // never a different food's quantity, an unspoken weight, or a new serving conversion.
            if (!nearby.Success || EditScoping.StatedMeasure(normalized) is not { } expected ||
                EditScoping.StatedMeasure(NormalizeMeasure(evidence.Trim())) != expected) return false;
        }
        if (normalized is "a" or "an") return true; // An article isn't a measured or listed serving.
        if (EditScoping.StatedMeasure(normalized) is { } amount) portion = amount;
        else
        {
            var count = Count().Match(normalized);
            if (!count.Success) return false;
            var number = count.Groups["value"].Value.ToLowerInvariant();
            decimal? value = Fraction(number) ?? number switch
            {
                "one" => 1, "two" => 2, "three" => 3, "four" => 4,
                _ => decimal.TryParse(number, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var n) ? n : null
            };
            if (value is not { } quantity || !EditScoping.ValidQuantity(quantity)) return false;
            var unit = count.Groups["unit"].Value.Trim().ToLowerInvariant();
            portion = new(quantity, unit.StartsWith("listed", StringComparison.Ordinal) ? RestaurantCatalog.ServingUnit : "portion");
        }
        return true;
    }

    private static string NormalizeMeasure(string words) =>
        Regex.Replace(words, @"\A(?:a|an)\s+", "1 ", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    internal static decimal? Fraction(string text) => text.Trim().ToLowerInvariant() switch
    {
        "half" or "1/2" or "½" => 0.5m,
        "quarter" or "1/4" or "¼" => 0.25m,
        "three quarters" or "3/4" or "¾" => 0.75m,
        _ => null
    };

    internal static (int Start, int End)? Quote(string message, string text)
    {
        if (string.IsNullOrWhiteSpace(text) || text != text.Trim()) return null;
        var hits = Regex.Matches(message, @"(?<![\p{L}\p{N}])" + Regex.Escape(text) + @"(?![\p{L}\p{N}])",
            RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
        return hits.Count == 1 ? (hits[0].Index, hits[0].Index + hits[0].Length) : null;
    }

    private static bool Overlap((int Start, int End) a, (int Start, int End) b) => a.Start < b.End && b.Start < a.End;
    internal static ProposalPlan<IntakeChange> Ask(string? reason) => ProposalPlan<IntakeChange>.Clarify(
        reason switch
        {
            "dish" or "dishName" => new("model_needs_clarification", "What dish name should appear on this meal?"),
            "restaurant" or "restaurantName" => new("model_needs_clarification", "What restaurant name should appear on this meal?"),
            "locality" => new("model_needs_clarification", "Which town or area should appear on this meal?"),
            "portion" => new("need_portion", "Which food and portion go together? Give the amount you ate, or leave it unknown."),
            _ => new("model_needs_clarification", "Which foods did you eat? Name the entrée and any separate sides or dips, leaving out ingredients counted in the dish.")
        });
    internal static InferenceQuestion SplitQuestion(MealTurn turn, Dictionary<string, string?>? changes = null)
    {
        var context = changes?.GetValueOrDefault("locality") is { Length: <= 45 } town ? $"change the town to {town}"
            : "update the meal’s dish or place";
        var row = turn.Rows is [var match] && match.Label.Length is > 0 and <= 45 ? match.Label : "the food";
        return new("choose_intent", $"To {context} and adjust {row}, which one food and what amount do you mean? No change has been applied.");
    }

    private const RegexOptions Options = RegexOptions.CultureInvariant | RegexOptions.IgnoreCase;
    private const string Number = @"(?:three quarters|\d{1,3}/\d{1,3}|\d{1,5}(?:\.\d{1,3})?|[½¼¾]|quarter|half|one|two|three|four|an?)";
    private const string Unit = @"(?:grams?|g|cups?(?:_cooked)?|tablespoons?|tbsp(?:_cooked)?|teaspoons?|tsp|pieces?|portions?|(?:listed )?servings?)";
    private const string Amount = @"(?<amount>" + Number + @"(?:(?:\s+an?\s+|\s*)" + Unit + @")?)";

    [GeneratedRegex(@"(?<![\p{L}\p{N}./-])" + Amount + @"\s+(?:(?:of\s+)?(?:the\s+)?)\z", Options)]
    private static partial Regex BeforeAmount();
    [GeneratedRegex(@"\A\s*[(,:]\s*" + Amount + @"(?=\s*[),.;]|\s*$)", Options)]
    private static partial Regex AfterAmount();
    [GeneratedRegex(@"\A(?<value>" + Number + @")(?<unit>\s+(?:listed )?servings?)?\z", Options)]
    private static partial Regex Count();
    [GeneratedRegex(@"\b(?:not|instead of|rather than|except|never|wasn['’]t|was not)\s+(?:(?:the|in|from|at)\s+)*\z", Options)]
    private static partial Regex RejectedBefore();
    [GeneratedRegex(@"\A\s+(?:was wrong|was incorrect|is wrong|is incorrect)\b", Options)]
    private static partial Regex RejectedAfter();
    [GeneratedRegex(@"\b(?:at|from)\s+(?:the\s+)?\z", Options)]
    private static partial Regex RestaurantPrefix();
    [GeneratedRegex(@"\b(?:in|town of|city of)\s+(?:the\s+)?\z", Options)]
    private static partial Regex TownPrefix();
    [GeneratedRegex(@"\A\s+in\s+\p{L}", Options)]
    private static partial Regex TownSuffix();
    [GeneratedRegex(@"\b(?:clear|remove|forget|unset)\s+(?:(?:the|my|stated)\s+)?(?:dish|restaurant|locality|town|city|location)(?:\s+name)?\b", Options)]
    private static partial Regex ClearField();
    [GeneratedRegex(@"\b(?:not|instead of|rather than)\b|[;!?]", Options)]
    private static partial Regex NegativeField();
    [GeneratedRegex(@"\b(?:i had|i ate|we had|we ate|i skipped|from the restaurant|but not)\b|[;!?]", Options)]
    private static partial Regex Narration();
    [GeneratedRegex(@"\b(?:no|without|skipped|skip|excluded?|left out|did(?: not|n['’]t) (?:eat|have|touch)|passed on|held the|hold|not)\s+(?:(?:any|the|of|my|a)\s+)*\z", Options)]
    private static partial Regex SkippedBefore();
    [GeneratedRegex(@"\A\s+(?:(?:was|were)\s+)?(?:untouched|uneaten|excluded|not eaten)\b", Options)]
    private static partial Regex SkippedAfter();
    [GeneratedRegex(@"\b(?:combo|combination meal)\b", Options)]
    private static partial Regex Combo();
    [GeneratedRegex(@"\b(?:half|quarter|skipped|exclude|include|remove|replace|swap|did(?: not|n['’]t) eat|only ate|grams?|cups?|tablespoons?|teaspoons?|tbsp|tsp)\b|\d+\s*(?:g|oz)\b", Options)]
    internal static partial Regex RowInstruction();
    [GeneratedRegex(@"osm:|(?:https?://|www\.)|@|\d+\.\d{3,}|[-+]?\d{1,3}\.\d+\s*[,;]\s*[-+]?\d{1,3}\.\d+|[0-9a-f]{8}-[0-9a-f]{4}-|\b\d+\s+(?:[\p{L}.-]+\s+){1,5}(?:st(?:reet)?|ave(?:nue)?|rd|road|blvd|drive|lane|way)\b", Options)]
    private static partial Regex PrivateLabel();
    [GeneratedRegex(@"[\p{L}\p{M}\p{N}]+", Options)]
    private static partial Regex Words();
    [GeneratedRegex(@"\b(?:(?:i|we)\s+(?:only\s+)?(?:ate|had|ordered|shared)|(?:my\s+)?(?:meal|lunch|dinner|breakfast)\s+(?:was|included|consisted of))\b", Options)]
    private static partial Regex ActualMeal();
    [GeneratedRegex(@"\b(?:if|maybe|perhaps|hypothetically|suppose|pretend|might have|would have|could have|might eat|did i|did we)\b", Options)]
    private static partial Regex Hypothetical();
}
