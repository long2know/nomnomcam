using System.Globalization;
using System.Text;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using NomNomCam.Api.Diary;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal interface IChatMessage { int BaseRevision { get; } string Message { get; } }
internal sealed record ChatInput(int BaseRevision, string Message, ChatContext? Context = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] ChatSourceProposal? SourceProposal = null) : IChatMessage;
internal sealed record ChatSourceProposal(DiaryDocumentInput Document, string ProposalToken);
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
        var messageText = input.Message.Trim();
        if (intent is null or "setPortion" && ServingSpoonContrast().Match(messageText) is { Success: true } contrast &&
            WholeMatch(SpoonAmount(), contrast.Groups["amount"].Value) && !Negated().IsMatch(contrast.Groups["food"].Value))
        {
            // This contrast rejects a unit, not an instruction. It can only end in a clarification.
            var contrastTarget = AutoTarget(draft, contrast.Groups["food"].Value, selected);
            return (null, contrastTarget is null ? ChooseItem() : NeedSpoonPortion(contrastTarget, Units(contrastTarget)));
        }
        if (MealDialogue.IsReadOnly(messageText) && !NegatedCommand().IsMatch(messageText))
        {
            if (messageText.Contains('?') && ReadReplacement(messageText, false).Groups["command"].Success)
                return (null, new("choose_intent", "Are you asking about the current food, or do you want to replace it? No row was changed.", selected?.Id));
            return (null, null);
        }
        if (intent is null)
            return ResolveAuto(messageText, draft, selected);
        if (intent == "replaceFood")
            return Negated().IsMatch(messageText) ? (null, NegatedInstruction(selected))
                : ResolveReplacement(ReadReplacement(messageText, allowShorthand: true), draft, selected);
        if (intent == "addItem" && selected is not null)
            throw InvalidContext();

        var message = Key(input.Message);
        var named = draft.Items.Where(item => Mentions(message, item.Name)).ToArray();
        decimal? bareQuantity = intent == "setPortion" && context?.Portion is not null &&
            decimal.TryParse(messageText, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var quantity)
                ? quantity : null;
        var target = selected;
        if (intent != "addItem")
        {
            if (named.Length > 1 || named.Length == 1 && selected is not null && selected.Id != named[0].Id ||
                named.Length == 0 && selected is not null && bareQuantity is null && !RefersToSelection(input.Message, intent))
                return (null, new("choose_item", "Select the intended row and name only that food, or refer to the selected item."));
            target ??= named.Length == 1 ? named[0] : null;
            if (target is null)
                return (null, ChooseItem());
        }

        if (intent == "include" && target!.Included || intent == "exclude" && !target!.Included)
            return (null, new("no_change", "This row already has the selected inclusion state.", target.Id));
        if (Negated().IsMatch(input.Message))
            return (null, NegatedInstruction(target));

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
                bareQuantity is { } amount && amount != explicitPortion?.Quantity ||
                explicitPortion is not null && measured.Length == 1 && measured[0] != explicitPortion)
                return (null, NeedPortion(target, units, "Which single quantity and unit should be used?"));
            approvedPortion = explicitPortion ?? (spoon ? null : measured.SingleOrDefault());
            if (approvedPortion is null)
                return (null, spoon ? NeedSpoonPortion(target, units) : NeedPortion(target, units));
        }
        return (new(intent, target?.Id, approvedPortion), null);
    }

    private static (EditScope? Scope, InferenceQuestion? Question) ResolveAuto(
        string message, DiaryDocument draft, DiaryItem? selected)
    {
        if (Negated().IsMatch(message))
            return NegatedCommand().IsMatch(message) || Measures().IsMatch(message) || Unmeasured().IsMatch(message)
                ? (null, NegatedInstruction(selected)) : (null, null);
        var text = message.TrimEnd('.').TrimEnd();
        var replacement = ReadReplacement(text, allowShorthand: false);
        if (replacement.Success)
            return ResolveReplacement(replacement, draft, selected);

        var portion = PortionCommand().Match(text);
        if (!portion.Success)
        {
            portion = PortionStatement().Match(text);
            if (portion.Success && !RecognizedAmount(portion.Groups["amount"].Value))
                portion = Match.Empty;
        }
        if (portion.Success)
            return AutoPortion(portion.Groups["amount"].Value, AutoTarget(draft, portion.Groups["food"].Value, selected), draft);
        if (FollowUpAmount(text) is { } amount)
            return AutoPortion(amount, selected, draft);

        var action = ActionCommand().Match(text);
        if (!action.Success)
            return UnresolvedAlternative().IsMatch(text) ? (null, new("choose_intent",
                "Did you want to ask about this food or correct one detail? For a portion, give one measured amount.", selected?.Id))
                : (null, null); // Neither a scoped operation nor a definitive safety clarification: interpret this turn.
        var target = AutoTarget(draft, action.Groups["food"].Value, selected);
        if (target is null)
            return (null, ChooseItem());
        var intent = action.Groups["action"].Value.ToLowerInvariant();
        if (intent == "include" && target.Included || intent == "exclude" && !target.Included)
            return (null, new("no_change", "This row already has the selected inclusion state.", target.Id));
        return (new(intent == "remove" ? "removeItem" : intent, target.Id, null), null);
    }

    private static Match ReadReplacement(string message, bool allowShorthand)
    {
        var text = message.TrimEnd('.').TrimEnd();
        var correction = ReplacementStatement().Match(text);
        if (correction.Success)
            return correction;
        var command = ReplacementCommand().Match(text);
        return allowShorthand || command.Groups["command"].Success ? command : Match.Empty;
    }

    private static (EditScope? Scope, InferenceQuestion? Question) ResolveReplacement(
        Match replacement, DiaryDocument draft, DiaryItem? selected)
    {
        var targetName = replacement.Groups["target"].Value.Trim();
        var food = replacement.Groups["replacement"].Value.Trim();
        if (!replacement.Success || !ReplacementName().IsMatch(targetName) || !ValidFood(food))
            return (null, new("choose_intent", "State one change, such as “Replace basil with cilantro”. Use the manual editor for multiple changes.", selected?.Id));

        var target = AutoTarget(draft, targetName, selected);
        if (target is null)
            return (null, new("choose_item", "Name the exact row, or select it and say “Replace this item with” the new food."));
        return Replace(target, food);
    }

    internal static bool ValidFood(string food) => food.Length is > 0 and <= 120 && ReplacementName().IsMatch(food) &&
        !CompoundReplacement().IsMatch(food) && !food.StartsWith("no ", StringComparison.OrdinalIgnoreCase) &&
        !Measures().IsMatch(food) && !SpoonAmount().IsMatch(food);

    internal static (EditScope? Scope, InferenceQuestion? Question) Replace(DiaryItem target, string food) =>
        target.ManualPerUnit is { } nutrients &&
        (nutrients.KcalMilli.HasValue || nutrients.CarbsMg.HasValue || nutrients.ProteinMg.HasValue || nutrients.FatMg.HasValue)
            ? (null, new("manual_nutrition_pinned", $"Replace {MealDialogue.Label(target)} manually to review its pinned nutrition.", target.Id))
            : (new("replaceFood", target.Id, null, food), null);

    internal static Portion? GroundedPortion(string evidence, string message, DiaryItem target) =>
        WholeMatch(Measures(), evidence) && Measures().Matches(message).Count == 1 && !Relative().IsMatch(message) &&
        !Unmeasured().IsMatch(message) ? ReadMeasures(evidence, Units(target)).SingleOrDefault() : null;

    internal static Portion? StatedMeasure(string evidence) =>
        WholeMatch(Measures(), evidence) ? ReadMeasures(evidence, StandardUnits).SingleOrDefault() : null;

    internal static Match[] QuotedMeasures(string message) =>
        Measures().Matches(message).Concat(SpoonAmount().Matches(message)).OrderBy(m => m.Index).ToArray();

    private static (EditScope? Scope, InferenceQuestion? Question) AutoPortion(
        string amount, DiaryItem? target, DiaryDocument draft)
    {
        if (target is null)
            return (null, ChooseItem());
        var units = Units(target);
        if (WholeMatch(Measures(), amount))
        {
            if (ReadMeasures(amount, units).SingleOrDefault() is { } portion)
                return (new("setPortion", target.Id, portion), null);
        }
        else if (WholeMatch(SpoonAmount(), amount))
            return (null, NeedSpoonPortion(target, units));
        else
        {
            var key = Key(amount);
            if (draft.Items.Any(item => item.Id != target.Id && Mentions(key, item.Name)))
                return (null, ChooseItem());
        }
        return (null, NeedPortion(target, units));
    }

    private static DiaryItem? AutoTarget(DiaryDocument draft, string food, DiaryItem? selected)
    {
        var key = Key(food);
        if (key.Length == 0)
            return null;
        var name = key.StartsWith("the ", StringComparison.Ordinal) ? key[4..] : key;
        if (name is "it" or "this item" or "this row")
            return selected;
        var matches = draft.Items.Where(item =>
        {
            var row = Key(item.Name);
            return row == key || row == name || MealDialogue.IsFoodReference(name) && Contains(MealDialogue.AliasKey(item.Name), name);
        }).Take(2).ToArray();
        return matches is [var match] && (selected is null || match.Id == selected.Id) ? match : null;
    }

    internal static bool NamesCandidate(string message, EditScope scope, CandidateFood candidate)
    {
        var name = Key(candidate.Name);
        if (name.Length == 0)
            return false;
        if (scope.Intent != "replaceFood")
            return Contains(Key(message), name);
        if (scope.ReplacementFood is null)
            return false;
        var stated = Key(scope.ReplacementFood);
        var preparation = Key(candidate.Preparation);
        if (stated == name)
            return preparation == "unknown" || preparation.Length > 0 && Contains(stated, preparation);
        return preparation is not ("" or "unknown") &&
            (stated == $"{name} {preparation}" || stated == $"{preparation} {name}");
    }

    private static InferenceQuestion ChooseItem() =>
        new("choose_item", "Which food row should this change? Select one row.");

    private static InferenceQuestion NegatedInstruction(DiaryItem? item) =>
        new("choose_intent", $"No change proposed. Do you want to correct the amount or whether to count {(item is null ? "a food in this meal" : MealDialogue.Label(item))}?", item?.Id);

    private static InferenceQuestion NeedSpoonPortion(DiaryItem? item, string[] units) =>
        NeedPortion(item, units, "Serving spoons, scoops, and ladles vary. Enter a measured quantity and unit, or edit the portion manually.");

    internal static InferenceQuestion NeedPortion(DiaryItem? item, string[] units,
        string message = "Enter one measured quantity and a supported unit. No conversion was assumed.") =>
        new("need_portion", message, item?.Id, item?.Portion, units);

    internal static bool ValidQuantity(decimal quantity) =>
        quantity is >= 0.001m and <= 10000m && decimal.Round(quantity, 3) == quantity;

    internal static string[] Units(DiaryItem? item)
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

    private static bool WholeMatch(Regex pattern, string text) =>
        pattern.Match(text) is { Success: true } match && match.Length == text.Length;

    private static bool RecognizedAmount(string text) => WholeMatch(Measures(), text) || WholeMatch(SpoonAmount(), text);

    private static string? FollowUpAmount(string text)
    {
        var followUp = PortionFollowUp().Match(text);
        var amount = followUp.Success ? followUp.Groups["amount"].Value : text;
        return RecognizedAmount(amount) ? amount : null;
    }

    internal static string Key(string value) => string.Join(' ', Words().Matches(value.Normalize(NormalizationForm.FormKC).ToLowerInvariant())
        .Select(match => match.Value));

    private static bool RefersToSelection(string message, string intent)
    {
        if (intent == "setPortion")
        {
            if (FollowUpAmount(message.Trim().TrimEnd('.').TrimEnd()) is not null)
                return true;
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

    [GeneratedRegex(@"\b(?:not|never|[\p{L}]+n['’]t)\b", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex Negated();

    [GeneratedRegex(@"\A(?:do\s+not|don['’]t)\s+(?:set|change|replace|include|exclude|remove|add|log|confirm)\b",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex NegatedCommand();

    [GeneratedRegex(@"\Ai was thinking of\b|\bor\b.+\b(?:g|cups?|grams?|tbsp|tsp)\b",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex UnresolvedAlternative();

    [GeneratedRegex(@"\Ait\s+was\s+(?<amount>[^,\r\n]+?)\s+of\s+(?<food>[^,?\r\n]+),\s+not\s+a\s+cup\.?\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex ServingSpoonContrast();

    [GeneratedRegex(@"\A(?:set|change)\s+(?<food>.+?)\s+to\s+(?<amount>.+)\z", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex PortionCommand();

    [GeneratedRegex(@"\A(?:(?:it\s+was|i\s+(?:only\s+)?(?:ate|had))\s+)?(?<amount>.+?)\s+of\s+(?<food>.+)\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex PortionStatement();

    [GeneratedRegex(@"\A(?:actually,?[ \t]+)?(?:(?:make (?:it|that)|it was|i (?:only )?(?:ate|had))[ \t]+)?(?<amount>.+)\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex PortionFollowUp();

    [GeneratedRegex(@"\A(?<action>include|exclude|remove)\s+(?<food>.+)\z", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex ActionCommand();

    [GeneratedRegex(@"\A(?:(?<command>replace)[ \t]+)?(?<target>.+?)[ \t]+with[ \t]+(?<replacement>.+)\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex ReplacementCommand();

    [GeneratedRegex(@"\A(?<target>.+?)[ \t]+(?:is|are)[ \t]+actually[ \t]+(?<replacement>.+)\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex ReplacementStatement();

    [GeneratedRegex(@"\A[\p{L}\p{N}][\p{L}\p{M}\p{N} ,()'’-]*\z", RegexOptions.CultureInvariant)]
    private static partial Regex ReplacementName();

    [GeneratedRegex(@"\b(?:and|or|then|also|but|plus|instead|as well as|is|are|actually|replace|include|exclude|remove|set|change|add|log|confirm)\b",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex CompoundReplacement();

    [GeneratedRegex(@"(?<![\p{L}\d.,/\-])(?<value>[0-9]{1,3}/[0-9]{1,3}|[0-9]{1,5}(?:\.[0-9]{1,3})?|half|one|two|three)(?:\s+an?\s+|\s*)(?<unit>grams?|g|cup_cooked|cups?|tablespoons?|tbsp_cooked|tbsp|teaspoons?|tsp|pieces?|portions?)\b",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex Measures();
}
