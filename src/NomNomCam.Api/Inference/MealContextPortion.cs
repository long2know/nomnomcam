using System.Text.RegularExpressions;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed partial class MealDialogue
{
    internal static bool HasIndependentFoodClause(string remainder, MealTurn turn) =>
        ClauseBoundary().IsMatch(remainder) && (FoodClauseCue().IsMatch(remainder) ||
            turn.Rows.Any(row => Terms(remainder).Intersect(Terms(row.Label)).Any()) && OtherRowCue().IsMatch(remainder));

    // Narrow the MODEL'S output grammar only when the separate row clause already names
    // one candidate. This never approves a place or edits a row; other turns get full dialogue.
    internal bool HasSeparableContextPortion()
    {
        if (Turn.Identification is not null || candidates is not [var candidate] || IsReadOnly(Turn.Message)) return false;
        foreach (Match separator in ClauseBoundary().Matches(Turn.Message))
        {
            var left = Turn.Message[..separator.Index].Trim();
            var right = Turn.Message[(separator.Index + separator.Length)..].Trim();
            if (Eligible(left, right) || Eligible(right, left)) return true;
        }
        return false;

        bool Eligible(string context, string row) => ContextSignal().IsMatch(context) &&
            EditScoping.Key(context).Split(' ').Any(word => word.Length > 0 && !ContextWords.Contains(word)) &&
            ReadPortionPhrase(row.TrimEnd('.', '!').TrimEnd()) is { } p && GroundedRows(p.Target) is [var match] && candidate.Id == match.Id;
    }

    // The model can identify two clauses in one turn, not issue an operation list. Account for
    // the whole message before signing: a separate grounded context and ONE positive row amount.
    internal ProposalPlan<IntakeChange> ContextPortion(DiaryDocumentInput contextDocument,
        Dictionary<string, string?> changes, string? quoted)
    {
        var msg = Turn.Message;
        var rejected = ProposalPlan<IntakeChange>.Clarify(MealIntakePlanner.SplitQuestion(Turn, changes));
        if (changes.Values.Any(v => v is null) || IsReadOnly(msg) || quoted is not null && MealIntakePlanner.Quote(msg, quoted) is null)
            return rejected;
        foreach (Match separator in ClauseBoundary().Matches(msg))
        {
            var left = msg[..separator.Index].Trim();
            var right = msg[(separator.Index + separator.Length)..].Trim();
            var clause = ContextOnly(left) ? right : ContextOnly(right) ? left : null;
            if (clause is null) continue;
            clause = clause.TrimEnd('.', '!').TrimEnd();
            if (quoted is not null && MealIntakePlanner.Quote(clause, quoted.TrimEnd('.', '!').TrimEnd()) is null ||
                ReadPortionPhrase(clause) is not { } parsed) continue;
            var (target, amount, fraction) = parsed;
            if (GroundedRows(target) is not [var row] || !candidates.Contains(row) ||
                MealIntakePlanner.Quote(clause, target) is null)
                return ProposalPlan<IntakeChange>.Clarify(Choice(GroundedRows(target)));
            if (!row.Included)
                return ProposalPlan<IntakeChange>.Clarify(new("choose_intent",
                    $"{Label(row)} is excluded. Are you changing its amount, or asking to include it?", row.Id));
            var portion = EditScoping.GroundedPortion(amount, clause, row);
            if (fraction is { } scale && row.Portion.Unit != "unspecified" && EditScoping.ValidQuantity(row.Portion.Quantity * scale))
                portion = row.Portion with { Quantity = row.Portion.Quantity * scale };
            if (portion is null || portion.Unit == "unspecified")
            {
                var name = Label(row, 47);
                var question = new InferenceQuestion("need_portion",
                    $"The meal detail is in this preview; {name} was not resized. What quantity and unit of {name} did you eat?",
                    row.Id, row.Portion.Unit == "unspecified" ? null : row.Portion,
                    EditScoping.Units(row).Where(unit => unit != "unspecified").ToArray());
                return new(new("mealContext", Context: changes, PortionReview: new("needsPortion", row.Id, Question: question)),
                    contextDocument, [], null);
            }

            var scope = new EditScope("setPortion", row.Id, portion);
            var edit = ProposalPlanner.Edit(basis, scope, clause, new(Operations: [new("setPortion", row.Id, portion)]),
                linkOnResize: false);
            return new(new("mealContext", Context: changes, PortionReview: new("changed", row.Id, portion)),
                edit.Document! with { Metadata = contextDocument.Metadata }, edit.Estimates, null);
        }
        return rejected;

        bool ContextOnly(string text)
        {
            var rest = text.ToCharArray();
            foreach (var value in changes.Values)
            {
                if (MealIntakePlanner.Quote(text, value!) is not { } span) return false;
                Array.Fill(rest, ' ', span.Start, span.End - span.Start);
            }
            // A literal "not <previous town>" can disambiguate a positive correction. Never
            // consume a second positive city, food, action, direction or amount as scaffolding.
            var remaining = new string(rest);
            var contrast = PreviousContext().Match(remaining);
            if (contrast.Success)
            {
                var former = EditScoping.Key(contrast.Groups["old"].Value);
                if (!changes.Keys.Any(key => (key switch
                    {
                        "dishName" => basis.Metadata?.DishName, "restaurantName" => basis.Metadata?.RestaurantName, _ => basis.Metadata?.Locality
                    }) is { } old && (" " + EditScoping.Key(old) + " ").Contains(" " + former + " ", StringComparison.Ordinal))) return false;
                remaining = remaining[..contrast.Index];
            }
            return remaining.All(c => char.IsLetter(c) || char.IsWhiteSpace(c) || c is ',' or '.' or '\'' or '’') &&
                EditScoping.Key(remaining).Split(' ', StringSplitOptions.RemoveEmptyEntries).All(ContextWords.Contains);
        }
    }

    private static (string Target, string Amount, decimal? Fraction)? ReadPortionPhrase(string clause)
    {
        if (clause.Contains('§') || NegativeOrMultiple().IsMatch(clause)) return null;
        var measures = EditScoping.QuotedMeasures(clause);
        var fractions = FractionEvidence().Matches(clause).Where(f =>
            !measures.Any(m => f.Index >= m.Index && f.Index + f.Length <= m.Index + m.Length)).ToArray();
        if (measures.Length + fractions.Length != 1) return null;
        var amount = measures.Length == 1 ? measures[0] : fractions[0];
        var skeleton = clause[..amount.Index] + '§' + clause[(amount.Index + amount.Length)..];
        var statement = PositivePortion().Match(skeleton);
        return statement.Success ? (statement.Groups["food"].Value.Trim(), amount.Value,
            fractions.Length == 1 ? MealIntakePlanner.Fraction(amount.Value) : null) : null;
    }

    private static readonly HashSet<string> ContextWords = new(StringComparer.Ordinal)
    {
        "actually", "it", "s", "was", "is", "at", "from", "in", "the", "a", "an", "our", "my", "this", "that", "to", "we", "were",
        "i", "meant", "mean", "ordered", "dined", "had", "location", "town", "area", "city", "branch", "restaurant", "dish", "meal",
        "called", "named", "name", "please", "change", "set", "correct", "should", "be", "really", "for", "lunch", "dinner", "breakfast"
    };
    private const RegexOptions PortionOptions = RegexOptions.CultureInvariant | RegexOptions.IgnoreCase;
    [GeneratedRegex(@"\b(?:location|branch|town|city|restaurant|dish|from|at|in|actually|meant)\b", PortionOptions)]
    private static partial Regex ContextSignal();
    [GeneratedRegex(@"(?:[,;]\s*(?:(?:and|but|also)\s+)?|\s+(?:and|but|also)\s+|(?<=[.!])\s+)", PortionOptions)]
    private static partial Regex ClauseBoundary();
    [GeneratedRegex(@"\b(?:ate|eaten|consumed|finished|skipped|amount|portion|serving|scoops?|spoons?|drank|omit|quarter)\b|\d|[½¼¾]", PortionOptions)]
    private static partial Regex FoodClauseCue();
    [GeneratedRegex(@"\b(?:not|never|no|didn['’]t|don['’]t|touch|keep|count|leave|left|change|swap|omit|lower|except|without|more|less)\b", PortionOptions)]
    private static partial Regex OtherRowCue();
    [GeneratedRegex(@"\b(?:and|or|but|then|also|plus|not|never|no|neither|instead|skip|skipped|didn['’]t|don['’]t|more|less|another|extra|exclude|remove|add|except)\b|[;,!?]", PortionOptions)]
    private static partial Regex NegativeOrMultiple();
    [GeneratedRegex(@"(?<![\p{L}\d/])(?:three quarters|half|quarter|1/2|1/4|3/4|[½¼¾])(?![\p{L}\d/])", PortionOptions)]
    private static partial Regex FractionEvidence();
    [GeneratedRegex(@"\A(?:(?:(?:(?:i|we)\s+(?:(?:actually|only|just)\s+)*(?:ate|had|finished|consumed)\s+)?(?:(?:only|just)\s+)*§\s+(?:of\s+)?(?:(?:the|my|our|those)\s+)?(?<food>.+))|(?:(?:please\s+)?(?:set|change|update|make)\s+(?:the\s+)?(?<food>.+?)\s+to\s+§)|(?:(?:the\s+)?(?<food>.+?)\s+(?:was|were|should be)\s+(?:(?:only|just)\s+)?§))\z", PortionOptions)]
    private static partial Regex PositivePortion();
    [GeneratedRegex(@",?\s+\b(?:not|rather than|instead of)\s+(?<old>[\p{L}\p{M}][\p{L}\p{M} ,.']{0,118})\z", PortionOptions)]
    private static partial Regex PreviousContext();
}
