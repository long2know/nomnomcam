using System.Text.Json;
using System.Text.RegularExpressions;

namespace NomNomCam.Api.Inference;

internal sealed partial class MealDialogue
{
    // Recorded totals already exist on the verified basis. Don't charge for the released direct
    // calculation, but don't let that shortcut swallow a place correction or other mixed request.
    internal ProposalPlan<EditProposalV1>? RecordedTotalsOnly =>
        Immediate?.Answer is not null && DirectCalculation().IsMatch(Turn.Message) ? Immediate : null;

    internal ProposalPlan<EditProposalV1> ReadConversation(ProposalContracts contracts, string output, JsonElement result)
    {
        var kind = result.GetProperty("kind").GetString()!;
        if (kind == "contextFact")
        {
            var (label, value) = result.GetProperty("field").GetString() switch
            {
                "dishName" => ("dish name", basis.Metadata?.DishName),
                "restaurantName" => ("restaurant", basis.Metadata?.RestaurantName),
                _ => ("town or area", basis.Metadata?.Locality)
            };
            return Inform(value is null ? $"There is no stated {label} on this meal." : $"The stated {label} on this meal is “{value}”.");
        }
        if (Immediate is not null) return Immediate;
        if (kind is "setPortion" or "replaceFood" or "include" or "exclude" or "removeItem" &&
            MealIntakePlanner.RowInstruction().IsMatch(Turn.Message) && PlaceCorrection().IsMatch(Turn.Message))
            return Clarify(MealIntakePlanner.SplitQuestion(Turn));
        if (kind == "replaceFood" && MealIntakePlanner.Quote(Turn.Message, result.GetProperty("valueText").GetString()!) is { } replacement &&
            PlacePrefix().IsMatch(Turn.Message[..replacement.Start]))
            return Clarify(new("choose_intent", "Are you naming the meal or its restaurant, or replacing a food row? No row was changed."));
        // Keep definitive legacy clarifications (like an unmeasured serving spoon), but only
        // after the selected model has interpreted the actual, unmodified turn.
        if (EditScoping.Resolve(new(1, Turn.Message), basis).Question is { } question)
            return Clarify(question);
        var fraction = kind == "setPortion" ? MealIntakePlanner.Fraction(result.GetProperty("valueText").GetString()!) : null;
        if (fraction is null && kind is not ("include" or "exclude" or "removeItem"))
            return Read(contracts, output);

        var target = result.GetProperty("targetText").GetString()!;
        var handle = result.GetProperty("row").GetString();
        var index = Array.FindIndex(Turn.Rows, row => row.Handle == handle);
        if (index < 0 || GroundedRows(target) is not [var item] || item != candidates[index] ||
            MealIntakePlanner.Quote(Turn.Message, target) is not { } at) return Clarify(Choice(candidates));
        var outside = Turn.Message[..at.Start] + " " + Turn.Message[at.End..];
        if (IsReadOnly(Turn.Message) || HasOtherRow(outside, item) || Compound().IsMatch(outside) || MoreThanOneSentence().IsMatch(outside))
            return Clarify(new("choose_intent", $"Are you changing the portion or inclusion of {Label(item)}? Send one change.", item.Id));
        EditScope scope;
        if (fraction is { } factor)
        {
            var value = result.GetProperty("valueText").GetString()!;
            var amount = item.Portion.Quantity * factor;
            if (MealIntakePlanner.Quote(Turn.Message, value) is not { } span || span.End > at.Start ||
                !FractionBridge().IsMatch(Turn.Message[span.End..at.Start]) || UnsafeFraction().IsMatch(outside) ||
                item.Portion.Unit == "unspecified" || !EditScoping.ValidQuantity(amount))
                return Clarify(Amount(item));
            scope = new("setPortion", item.Id, item.Portion with { Quantity = amount });
        }
        else
        {
            var exclusion = Exclusion().IsMatch(outside);
            var inclusion = Inclusion().IsMatch(outside);
            var removal = Removal().IsMatch(outside);
            var permitted = kind switch
            {
                "exclude" => exclusion && !inclusion && !removal,
                "include" => inclusion && !exclusion && !removal,
                _ => removal && !exclusion && !inclusion
            };
            if (!permitted || NegatedAction().IsMatch(outside))
                return Clarify(new("choose_intent", $"Should {Label(item)} count toward this meal? Nothing has been changed.", item.Id));
            if (kind == "include" && item.Included || kind == "exclude" && !item.Included)
                return Clarify(new("no_change", "That row already has the requested inclusion state.", item.Id));
            scope = new(kind, item.Id, null);
        }
        return ProposalPlanner.Edit(basis, scope, Turn.Message,
            new(Operations: [new(scope.Intent, item.Id, scope.Portion)]), linkOnResize: false);
    }

    [GeneratedRegex(@"\b(?:location|branch|restaurant|locality|town|city)\b|\b(?:actually|instead)\s+(?:at|in|from)\b|[,;]\s*(?:at|in|from)\s+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex PlaceCorrection();
    [GeneratedRegex(@"\b(?:at|from|in|restaurant|locality|location|branch)\s+(?:the\s+)?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex PlacePrefix();
    [GeneratedRegex(@"\A\s*(?:of\s+)?(?:(?:the|my|this|that)\s+)?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex FractionBridge();
    [GeneratedRegex(@"\b(?:not|instead|another|more|less|extra|didn['’]t)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex UnsafeFraction();
    [GeneratedRegex(@"\b(?:exclude|skip(?:ped)?|omit(?:ted)?|leave out|left out|did(?: not|n['’]t) (?:eat|have|touch)|untouched|uneaten)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Exclusion();
    [GeneratedRegex(@"\b(?:include|count|ate|did eat)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Inclusion();
    [GeneratedRegex(@"\b(?:remove|delete)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Removal();
    [GeneratedRegex(@"\b(?:not|never|don['’]t)\s+(?:count|remove|exclude|skip|include|delete|omit)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex NegatedAction();
    [GeneratedRegex(@"\A\s*(?:re)?calculate\s+(?:(?:the|my|current|meal|draft|total)\s+)*(?:nutrition|nutrients|macros|calories|protein|carbs|fat)(?:\s+totals?)?[\s.!]*\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex DirectCalculation();
}
