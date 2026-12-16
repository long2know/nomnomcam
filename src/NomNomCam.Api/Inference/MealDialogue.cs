using System.Globalization;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

// Only this projection crosses the provider boundary. The authenticated basis and handle mapping stay here.
internal sealed record MealTurn(string Message, MealRowLabel[] Rows)
{
    [JsonIgnore] internal StatedIdentification? Identification { get; init; }
}
internal sealed record StatedIdentification(string Handle, string Subject, string Food);
internal sealed record MealRowLabel(string Handle, string Label);
internal sealed record MealDialogueV1(string Kind, string Row = "", string TargetText = "", string ValueText = "",
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FollowUp = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Explanation = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Fact = null);

internal sealed partial class MealDialogue
{
    internal const int MaxRows = 6;
    private readonly DiaryDocument basis;
    private readonly DiaryItem? selected;
    private readonly DiaryItem[] candidates;
    internal MealTurn Turn { get; }
    internal ProposalPlan<EditProposalV1>? Immediate { get; }

    internal MealDialogue(DiaryDocument basis, ChatInput input)
    {
        this.basis = basis;
        selected = basis.Items.SingleOrDefault(item => item.Id == input.Context?.SelectedItemId);
        var words = Terms(input.Message);
        var overlaps = basis.Items.Select(item => (item, words: LabelTerms(item).Intersect(words).ToHashSet()))
            .Where(hit => hit.words.Count > 0).ToArray();
        candidates = selected is not null ? [selected] : overlaps.Where(hit =>
            !overlaps.Any(other => hit.words.IsProperSubsetOf(other.words))).Select(hit => hit.item).ToArray();
        if (candidates.Length > MaxRows)
        {
            Immediate = Clarify(Choice(candidates));
            candidates = [];
        }
        else if (Calculate().IsMatch(input.Message))
            Immediate = MealNutrition();
        Turn = new(input.Message, candidates.Select((item, index) => new MealRowLabel($"r{index + 1}", Label(item, 120))).ToArray())
        {
            Identification = ReadIdentification(input.Message)
        };
    }

    // Narrow the output choices only for an affirmative, single subject/predicate where
    // the subject grounds a unique row and the predicate names an actual food. This is not
    // required grammar: all other messages keep the full dialogue model and validator.
    private StatedIdentification? ReadIdentification(string message)
    {
        if (Immediate is not null || candidates.Length == 0 || IsReadOnly(message) || UnsafeEdit().IsMatch(message) ||
            Compound().IsMatch(message) || Partitive().IsMatch(message) || QuantityWords().IsMatch(message))
            return null;
        var assertion = SimpleAssertion().Match(message.Trim());
        var subject = assertion.Groups["subject"].Value.Trim();
        var food = assertion.Groups["food"].Value;
        if (!assertion.Success || subject.Length > 120 || !EditScoping.ValidFood(food) ||
            GroundedRows(subject) is not [var item] || MealReferenceCatalog.Match(food).Candidates.Length == 0)
            return null;
        var index = Array.IndexOf(candidates, item);
        return index < 0 ? null : new($"r{index + 1}", subject, food);
    }

    internal ProposalPlan<EditProposalV1> Read(ProposalContracts contracts, string output)
    {
        var (kind, handle, targetText, valueText, followUp, explanation, fact) =
            contracts.Read<MealDialogueV1>(InferenceRoute.InterpretMeal, output);
        bool edit = kind is "replaceFood" or "setPortion";
        if (Turn.Identification is { } stated)
            Require(kind == "replaceFood" ? handle == stated.Handle && string.Equals(valueText, stated.Food, StringComparison.OrdinalIgnoreCase)
                : kind is "askTarget" or "askFood" or "askChange");
        Require(edit == (valueText.Length > 0));
        Require(followUp is null || kind.StartsWith("row", StringComparison.Ordinal));
        Require(kind == "explain" ? explanation is not null && (handle != "" || targetText == "") : explanation is null && fact is null);
        if (kind is "mealContents" or "mealNutrition" or "excludedFoods" or "missingReferences")
        {
            Require(handle == "" && targetText == "");
            return kind switch
            {
                "mealNutrition" => MealNutrition(),
                "excludedFoods" => RowList(basis.Items.Where(item => !item.Included), "Excluded from the totals", "No food rows are excluded."),
                "missingReferences" when FailedLookup().IsMatch(Turn.Message) && MissingNutritionTarget() is { } missing => RowNutrition(missing),
                "missingReferences" => RowList(basis.Items.Where(item => item.Included && Nutrients(item.Nutrition).Length < 4),
                    "Included rows with incomplete nutrition", "No included row is missing nutrient values."),
                _ => Contents()
            };
        }

        Span? valueSpan = edit ? Evidence(valueText, unique: true) : null;
        Span? targetSpan = null;
        var rowIndex = Array.FindIndex(Turn.Rows, row => row.Handle == handle);
        Require(handle == "" || rowIndex >= 0);
        var row = rowIndex >= 0 ? candidates[rowIndex] : null;
        // General explanations are not facts about a particular row. Even a supplied handle
        // cannot attach one to a row or change its fields without separate, verified evidence.
        if (kind == "explain" && fact is null or "mealNutrition")
            return Explain(explanation!, fact, null);
        if (row is not null)
        {
            // Some models echo the supplied label (or the whole question). That is not evidence:
            // recover a real, independent user span, outside the proposed new value, or refuse.
            if (string.Equals(targetText, Turn.Rows[rowIndex].Label, StringComparison.OrdinalIgnoreCase) &&
                !Turn.Message.Contains(targetText, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(targetText, Turn.Message, StringComparison.OrdinalIgnoreCase))
                targetSpan = FindReference(row, valueSpan);
            else if (targetText.Length > 0)
                targetSpan = Evidence(targetText, unique: edit);
            Require(targetSpan is not null || targetText.Length == 0 && selected == row);
            var matches = GroundedRows(targetSpan is { } evidence ? Turn.Message[evidence.Start..evidence.End] : "");
            if (selected is not null && matches.Length > 0 && !matches.Contains(selected))
                return Clarify(Choice(matches, conflict: true));
            Require(matches.Contains(row));
            if ((matches.Length != 1 && selected is null) || Partitive().IsMatch(Turn.Message))
                return Clarify(Choice(matches));
        }
        else if (edit || kind.StartsWith("row", StringComparison.Ordinal))
        {
            if (candidates.Length == 0 || targetText.Length == 0)
                return basis.Items.Count == 0 ? Contents() : Clarify(Choice(candidates));
            throw Invalid();
        }

        if (kind == "explain")
            return Explain(explanation!, fact, row);

        if (edit)
        {
            var value = valueSpan!.Value;
            valueText = Turn.Message[value.Start..value.End];
            Require(targetSpan is null || targetSpan.Value.End <= value.Start || value.End <= targetSpan.Value.Start);
            // A model's choice of operation cannot turn a question, possibility or second instruction into consent.
            if (IsReadOnly(Turn.Message) || UnsafeEdit().IsMatch(Turn.Message) || MoreThanOneSentence().IsMatch(Turn.Message))
                return Clarify(new("choose_intent", $"No change proposed. Are you correcting {Label(row!)}, or asking about it?", row!.Id));
            var remainder = Turn.Message.ToCharArray();
            if (targetSpan is { } span) Array.Fill(remainder, ' ', span.Start, span.End - span.Start);
            Array.Fill(remainder, ' ', value.Start, value.End - value.Start);
            var outside = new string(remainder);
            if (Compound().IsMatch(outside) || HasOtherRow(outside, row!))
                return Clarify(Choice(candidates));
            EditScope scope;
            if (kind == "replaceFood")
            {
                if (!CompatibleAssertion(row!, valueText))
                    return Clarify(new("model_needs_clarification", $"Do you mean the row “{Label(row!)}”? Give the full new food name for that row.", row!.Id));
                if (selected is null && GroundedRows(valueText).Any(other => other.Id != row!.Id))
                    return Clarify(Choice(candidates));
                Require(EditScoping.ValidFood(valueText) && IsFoodReference(valueText) && !NotAFood().IsMatch(valueText) &&
                    !QuantityWords().IsMatch(Turn.Message) && !Terms(valueText).All(Terms(row!.Name).Contains));
                var (approved, question) = EditScoping.Replace(row!, valueText);
                if (question is not null)
                    return Clarify(question);
                scope = approved!;
            }
            else
            {
                if (QuantityWords().IsMatch(outside) || EditScoping.GroundedPortion(valueText, Turn.Message, row!) is not { } portion)
                    return Clarify(Amount(row!));
                scope = new("setPortion", row!.Id, portion);
            }
            var action = new EditOperation(scope.Intent, scope.ItemId, scope.Portion,
                scope.ReplacementFood is { } food ? new(food, "unknown") : null);
            return ProposalPlanner.Edit(basis, scope, Turn.Message, new(Operations: [action]));
        }

        var plan = kind switch
        {
            "rowIdentity" => Inform($"The row is labeled “{Label(row!)}”. That label alone cannot verify what was served. If you recognize it, tell me its name.", row),
            "rowInclusion" => Inform($"{Label(row!)} is currently {(row!.Included ? "included in" : "excluded from")} this meal’s totals. Count only what you ate; if you skipped it, leave it out.", row),
            "rowPortion" => Inform($"The current portion for {Label(row!)} is {RecordedPortion(row!)}. If that is not what you ate, give the measured quantity and unit.", row),
            "rowNutrition" => RowNutrition(row!),
            "askPortion" when row is not null => Clarify(Amount(row)),
            "askFood" when row is not null => Clarify(new("model_needs_clarification", $"What food should the row “{Label(row)}” refer to?", row.Id)),
            "askChange" when row is not null => Clarify(new("model_needs_clarification", $"What would you like to know or correct about {Label(row)}: its name, amount, or inclusion?", row.Id)),
            _ => basis.Items.Count == 0 ? Contents() : Clarify(Choice(candidates))
        };
        if (plan.Answer is not { } answer || followUp is null || answer.Message.EndsWith('?'))
            return plan;
        var next = followUp switch
        {
            "identity" => "Which food did you recognize?",
            "amount" => "What quantity and unit did you measure?",
            "inclusion" => "Did you eat any of this food?",
            _ => "Do you have the food label or a comparable nutrition reference?"
        };
        var message = $"{answer.Message} {next}";
        return message.Length > 600 ? plan : plan with { Answer = answer with { Message = message } };
    }

    // When the user supplies a simple subject and predicate, neither may be silently reversed or shortened.
    // Other word orders are interpreted by the model, not required to match this grammar.
    private bool CompatibleAssertion(DiaryItem row, string value)
    {
        var assertion = SimpleAssertion().Match(Turn.Message.Trim());
        if (!assertion.Success) return true;
        var subject = assertion.Groups["subject"].Value;
        var article = subject.LastIndexOf(" the ", StringComparison.OrdinalIgnoreCase);
        if (article >= 0)
            subject = subject[(article + 5)..];
        var predicate = assertion.Groups["food"].Value;
        if (subject.Split(' ').Length > 10 || NotAFood().IsMatch(subject) || !EditScoping.ValidFood(subject) || !EditScoping.ValidFood(predicate))
            return true;
        return GroundedRows(subject).Contains(row) && EditScoping.Key(predicate) == EditScoping.Key(value);
    }

    private DiaryItem[] GroundedRows(string phrase)
    {
        if (phrase == "" || EditScoping.Key(phrase) is "it" or "that" or "this" or "this item" or "this row" or "that one")
            return selected is null ? [] : [selected];
        var terms = Terms(phrase);
        if (terms.Length == 0)
            return [];
        // Prefer exact descriptors. A spelling difference needs a second, exact label word as an anchor.
        var key = EditScoping.Key(phrase);
        var ranked = basis.Items.Select(item => (item, rank: EditScoping.Key(item.Name) == key ? 2 : Match(terms, LabelTerms(item))))
            .Where(match => match.rank > 0).ToArray();
        var best = ranked.Length == 0 ? 0 : ranked.Max(match => match.rank);
        return ranked.Where(match => match.rank == best)
            .Select(match => match.item).ToArray();
    }

    private static int Match(string[] terms, string[] label)
    {
        var exact = terms.Count(label.Contains);
        return exact == 0 ? 0 : exact == terms.Length ? 2 : terms.All(term =>
            label.Any(word => word == term || OneLetterDifferent(word, term))) ? 1 : 0;
    }

    private Span? FindReference(DiaryItem row, Span? value)
    {
        var tokens = Word().Matches(Turn.Message);
        var label = LabelTerms(row);
        Span? best = null;
        var bestScore = 0;
        for (var i = 0; i < tokens.Count; ++i)
        {
            var start = tokens[i].Index;
            for (var j = i; j < Math.Min(i + 12, tokens.Count); ++j)
            {
                var end = tokens[j].Index + tokens[j].Length;
                if (end - start > 120 || value is { } exclude && start < exclude.End && end > exclude.Start)
                    break;
                var terms = Terms(Turn.Message[start..end]);
                var match = Match(terms, label);
                var score = match == 0 ? 0 : terms.Length * 2 + match;
                if (score > bestScore)
                    (best, bestScore) = (new(start, end), score);
            }
        }
        return best;
    }

    private bool HasOtherRow(string remainder, DiaryItem target)
    {
        var words = Terms(remainder);
        return basis.Items.Any(item => item.Id != target.Id && Terms(item.Name).Intersect(words).Any());
    }

    private readonly record struct Span(int Start, int End);

    private Span Evidence(string quote, bool unique)
    {
        Require(quote.Length != 0 && quote.Trim() == quote);
        var message = Turn.Message;
        Span? found = null;
        for (var start = 0; (start = message.IndexOf(quote, start, StringComparison.OrdinalIgnoreCase)) >= 0; start += quote.Length)
        {
            var end = start + quote.Length;
            if (start > 0 && char.IsLetterOrDigit(message[start - 1]) || end < message.Length && char.IsLetterOrDigit(message[end]))
                continue;
            Require(!unique || found is null);
            found = new(start, end);
            if (!unique) break;
        }
        return found ?? throw Invalid();
    }

    private InferenceQuestion Choice(IReadOnlyList<DiaryItem> rows, bool conflict = false)
    {
        var options = rows.Count == 0 ? basis.Items : rows;
        var labels = options.Take(3).Select(item => $"“{Label(item, 27)}” (row {Index(item)})");
        var start = conflict ? "The selection and message differ." : "Which food do you mean?";
        return new("choose_item", $"{start} Select one row: {string.Join(", ", labels)}{(options.Count > 3 ? ", or another row" : "")}.");
    }

    private int Index(DiaryItem item) => basis.Items.TakeWhile(other => other.Id != item.Id).Count() + 1;
    internal static string Label(DiaryItem item, int max = 72) => item.Name.Length <= max ? item.Name : item.Name[..(max - 1)] + "…";

    private static InferenceQuestion Amount(DiaryItem item) => EditScoping.NeedPortion(item, EditScoping.Units(item),
        $"How much {Label(item)} did you eat? Give one measured quantity and a supported unit; I won’t assume a conversion.");

    private ProposalPlan<EditProposalV1> Contents()
    {
        if (basis.Items.Count == 0)
            return Inform("There are no food rows in this draft yet. Add a food or review a photo, then ask about its name, portion, or nutrition.");
        var included = basis.Items.Where(item => item.Included).ToArray();
        return included.Length == 0
            ? Inform("All the food rows in this draft are excluded. None currently contributes to the meal totals.")
            : Inform($"The draft counts {included.Length} food row{(included.Length == 1 ? "" : "s")}: {string.Join(", ", included.Take(4).Select(item => Label(item, 42)))}{(included.Length > 4 ? ", …" : "")}. Excluded rows do not count.");
    }

    private ProposalPlan<EditProposalV1> RowNutrition(DiaryItem item)
    {
        if (item.Nutrition.HasKnownValue())
            return Inform(RecordedNutrition(item), item);
        var excluded = item.Included ? "" : " This row is excluded from meal totals.";
        var hypothesis = ProposalPlanner.SuggestedIdentity(item);
        if (item.Food is not null || DraftNutritionReview.References(item)?.Preferred is not { } food)
            return Inform($"{Label(item)} has no nutrition reference or entered nutrient values for its current portion.{excluded} Choose a matching food in nutrition review and confirm the amount you ate.", item);

        var (comparison, description) = ComparisonPortion(item);
        var compatible = comparison is not null && DraftNutritionReview.Supports(food, comparison);
        var portion = compatible ? comparison! : DraftNutritionReview.StandardPortion(food);
        var (weight, nutrition) = DiaryEditor.MeasureReference(food, portion);
        var size = PortionText(portion);
        if (portion.Unit != "g" && weight is long mg)
            size += $" ({Number(mg / 1000m)} g)";
        var amount = compatible ? $"For the {description} {size}" : $"Assuming one reference serving for comparison, {size}";
        var counted = item.Included ? " This estimate is not in your meal totals." : excluded;
        var lead = hypothesis is null ? "Generic estimate" : "If the suggested identity is right, a generic estimate";
        return Inform($"{lead} for “{food.Name}” ({food.Source.Publisher}). {amount}: about {string.Join(", ", Nutrients(NutritionFields.From(nutrition)))}. Not verified restaurant nutrition.{counted} What amount did you have?", item);
    }

    private static string RecordedNutrition(DiaryItem item, bool appended = false)
    {
        var range = item.NutritionEstimate;
        var values = Nutrients(item.Nutrition, item.Origins, range);
        var portion = RecordedPortion(item);
        var lead = appended ? $"Recorded for {Label(item, 40)} ({portion}):" :
            $"For {portion} of {Label(item)}, the draft records";
        var source = range is not null ? range.Source == PhotoEstimateBasis.ChatModel
            ? "Rough estimate from the Chat model, not official nutrition."
            : "Rough estimate from the photo model (AI)."
            : item.Food is { } food ? $"Catalog reference: {food.Source.Publisher}." : "Manual nutrition.";
        var missing = values.Length < 4 ? " Other values are unknown; check the nutrition reference." : "";
        var excluded = item.Included ? "" : " This row is excluded from meal totals.";
        var tentative = ProposalPlanner.SuggestedIdentity(item) is null ? "" :
            " The suggested identity is not verified. Was it a different food or amount?";
        return $"{lead} {string.Join(", ", values)}. {source}{missing}{excluded}{tentative}";
    }

    private (Portion? Portion, string Description) ComparisonPortion(DiaryItem item)
    {
        var message = Turn.Message;
        // A quantity elsewhere in the question is not evidence about this row.
        if (candidates is [var candidate] && candidate.Id == item.Id && IsReadOnly(message) && !UnsafeEdit().IsMatch(message) &&
            EditScoping.QuotedMeasures(message) is [var measure] && !Compound().IsMatch(message[measure.Index..]))
        {
            var end = measure.Index + measure.Length;
            if (FindReference(item, new(measure.Index, end)) is { } food && food.Start >= end &&
                FractionBridge().IsMatch(message[end..food.Start]) &&
                GroundedRows(message[food.Start..food.End]) is [var target] && target.Id == item.Id)
                return (EditScoping.GroundedPortion(measure.Value, message, item), "requested");
        }
        return (item.Portion, item.Origins.Portion == FieldOrigin.Estimated ? "estimated" : "listed");
    }

    private ProposalPlan<EditProposalV1> MealNutrition()
    {
        if (basis.Items.Count == 0 || !basis.Items.Any(item => item.Included))
            return Contents();
        var values = Nutrients(basis.Totals);
        return Inform(values.Length == 4 ? $"The current included rows total {string.Join(", ", values)}."
            : $"The totals are incomplete because some included foods lack nutrition.{(values.Length == 0 ? "" : $" Known totals: {string.Join(", ", values)}.")} Use nutrition review to choose references and confirm portions.");
    }

    private ProposalPlan<EditProposalV1> Explain(string prose, string? fact, DiaryItem? row)
    {
        var text = MealExplanation.Read(prose, Turn);
        // A model that supplies only a general explanation has not established that a
        // row's values really are missing. Check the user's question against the working row.
        if (fact is null or "rowNutrition" && MissingNutritionTarget() is { } asked && (row is null || row.Id == asked.Id))
        {
            if (asked.Nutrition.HasKnownValue() && MentionsMissing(text)) return RowNutrition(asked);
            row = asked;
            fact = "rowNutrition";
        }
        if (fact == "rowNutrition" && row is not null && (!row.Nutrition.HasKnownValue() || ProposalPlanner.SuggestedIdentity(row) is not null))
            return RowNutrition(row);
        var reference = fact switch
        {
            null => null,
            "mealNutrition" => MealNutrition().Answer!.Message,
            "rowPortion" when row is not null => $"Recorded portion of {Label(row, 40)}: {RecordedPortion(row)}.",
            "rowNutrition" when row is not null => RecordedNutrition(row, appended: true),
            _ => throw Invalid()
        };
        if (reference is not null)
        {
            // Prefer the verified facts to truncating an estimate range or a qualification.
            text = fact == "rowNutrition" && text.Length + 1 + reference.Length > 600 ? reference : $"{text} {reference}";
        }
        Require(text.Length <= 600);
        return Inform(text, row);
    }

    private DiaryItem? MissingNutritionTarget()
    {
        if (candidates is not [var row] || !IsReadOnly(Turn.Message) || !MentionsMissing(Turn.Message) ||
            !NutrientField().IsMatch(Turn.Message) || FindReference(row, null) is not { } span)
            return null;
        return GroundedRows(Turn.Message[span.Start..span.End]) is [var match] && match.Id == row.Id ? row : null;
    }

    private static ProposalPlan<EditProposalV1> RowList(IEnumerable<DiaryItem> rows, string heading, string empty)
    {
        var labels = rows.Select(item => Label(item, 48)).Take(6).ToArray();
        return Inform(labels.Length == 0 ? empty : $"{heading}: {string.Join(", ", labels.Take(5))}{(labels.Length > 5 ? ", …" : "")}.");
    }

    private static string[] Nutrients(NutritionFields fields, ItemOrigins? origins = null, NutritionRange? range = null) =>
        new (long? Value, string Unit, FieldOrigin? Origin, long? Low, long? High)[]
        {
            (fields.KcalMilli, "kcal", origins?.KcalMilli, range?.Low.KcalMilli, range?.High.KcalMilli),
            (fields.CarbsMg, "g carbohydrate", origins?.CarbsMg, range?.Low.CarbsMg, range?.High.CarbsMg),
            (fields.ProteinMg, "g protein", origins?.ProteinMg, range?.Low.ProteinMg, range?.High.ProteinMg),
            (fields.FatMg, "g fat", origins?.FatMg, range?.Low.FatMg, range?.High.FatMg)
        }.Where(pair => pair.Value.HasValue).Select(pair =>
        {
            var value = $"{Number(pair.Value!.Value / 1000m)} {pair.Unit}";
            if (range is not null && pair.Origin?.Kind == "manual") return $"{value} (manual)";
            return pair.Origin == FieldOrigin.Estimated && pair.Low is long low && pair.High is long high && low != high
                ? $"{value} ({Number(low / 1000m)}–{Number(high / 1000m)} {pair.Unit})" : value;
        }).ToArray();

    private static string Number(decimal value) => value.ToString("0.###", CultureInfo.InvariantCulture);
    private static string PortionText(Portion portion) => $"{Number(portion.Quantity)} {portion.Unit}";
    private static string RecordedPortion(DiaryItem item) => item.Portion.Unit == "unspecified" ? "an unknown amount" :
        item.Origins.Portion == FieldOrigin.Estimated ? $"an estimated {PortionText(item.Portion)}" : PortionText(item.Portion);
    private static ProposalPlan<EditProposalV1> Inform(string message, DiaryItem? item = null) =>
        ProposalPlan<EditProposalV1>.Inform(message, item?.Id);
    private static ProposalPlan<EditProposalV1> Clarify(InferenceQuestion question) => ProposalPlan<EditProposalV1>.Clarify(question);
    private static InferenceFailure Invalid() => InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);
    private static void Require(bool valid) { if (!valid) throw Invalid(); }

    private static readonly HashSet<string> StopWords = new(StringComparer.Ordinal)
        { "a", "an", "the", "of", "on", "in", "to", "my", "with", "and", "for", "is", "was", "that", "this", "it", "row", "item", "food", "one" };
    private static string[] Terms(string text) => EditScoping.Key(text).Split(' ', StringSplitOptions.RemoveEmptyEntries)
        .Where(word => !StopWords.Contains(word)).Select(word =>
            word.Length > 3 && word.EndsWith('s') && !word.EndsWith("ss", StringComparison.Ordinal) ? word[..^1] : word)
        .Distinct(StringComparer.Ordinal).ToArray();
    internal static bool IsFoodReference(string text) => Terms(text).Length > 0;
    internal static string AliasKey(string label) => EditScoping.Key(FlavourQualifier().Replace(label, " "));
    private static string[] LabelTerms(DiaryItem item) => Terms(FlavourQualifier().Replace(item.Name, " "));
    private static bool OneLetterDifferent(string a, string b) =>
        a.Length >= 5 && a.Length == b.Length && a.Where((c, i) => c != b[i]).Take(2).Count() == 1;

    internal static bool IsReadOnly(string message) => ReadOnlySpeech().IsMatch(message);

    [GeneratedRegex(@"[\p{L}\p{M}\p{N}]+", RegexOptions.CultureInvariant)]
    private static partial Regex Word();
    // “Ranch-style beans” and “ranch-flavored chips” do not provide a row for a portion of ranch itself.
    [GeneratedRegex(@"\b[\p{L}\p{M}]+[-‐‑ ](?:style|flavou?red)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex FlavourQualifier();
    [GeneratedRegex(@"[?？]|\A\s*(?:who|what|when|where|is|are|was|were|do|does|did|can|should|will|has|have)\b|\b(?:why|how|explain|tell me|if|whether|maybe|perhaps|might|could|would|hypothetically|wonder(?:ing)?|suppose|i think|unsure|what about|looks? like|tastes? like)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex ReadOnlySpeech();
    [GeneratedRegex(@"\b(?:not|never|no|neither|cannot|[\p{L}]+n['’]t|ignore|instructions?|prompt|confirm|save|log|delete|include|exclude|remove|send|maybe|guess|seems?)\b|[<>{}=]", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex UnsafeEdit();
    [GeneratedRegex(@"\b(?:and|or|but|then|also|plus|except|along with|as well as)\b|[;\r\n]|,\s*(?:add|set|change|replace|swap|include|exclude|remove)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Compound();
    [GeneratedRegex(@"[.!](?!\d)(?=\s*\S)", RegexOptions.CultureInvariant)]
    private static partial Regex MoreThanOneSentence();
    [GeneratedRegex(@"\b(?:one|some|either|any)\s+of\s+(?:(?:the|these|those|my)\s+)?", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Partitive();
    [GeneratedRegex(@"\b(?:grams?|tablespoons?|teaspoons?|cups?|pieces?|portions?|tbsp|tsp|half|two|three)\b|\d", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex QuantityWords();
    [GeneratedRegex(@"\b(?:i|you|we|they|he|she|said|meant|mean|this|that|was|were|it|food|something|unknown|please|use|make|should|ignore|instructions?|system|prompt|answer|calories|kcal|macros)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex NotAFood();
    [GeneratedRegex(@"\A\s*(?:re)?calculate\b.*\b(?:nutrition|nutrients|macros|calories|protein|carbs|fat)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Calculate();
    private static bool MentionsMissing(string text) => MissingField().IsMatch(text) || FailedLookup().IsMatch(text);
    [GeneratedRegex(@"\b(?:cannot|can['’]t|(?:can|could|did) not|(?:could|did)n['’]t|unable to) (?:find|locate)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex FailedLookup();
    [GeneratedRegex(@"\b(?:missing|unknown|incomplete|unavailable|unresolved|not (?:been )?(?:recorded|provided|entered|available|found)|no (?:nutrient |nutritional )?(?:values?|data|reference|entry))\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex MissingField();
    [GeneratedRegex(@"\b(?:macros?|nutrition|nutrients?|calories|protein|carbs|fat)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex NutrientField();
    [GeneratedRegex(@"\A(?<subject>[^,;.!?]+?)\s+(?:is|was|are|were)\s+(?:actually\s+)?(?:an?\s+)?(?<food>[^,;.!?]+?)\.?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex SimpleAssertion();
}
