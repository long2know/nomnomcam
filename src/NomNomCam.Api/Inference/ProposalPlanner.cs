using System.Globalization;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record DraftProposal<T>(string SchemaVersion, int BaseRevision, string Decision,
    T? Proposal, DiaryDocument? Preview, DiaryDocumentInput? Document, string? ProposalToken, InferenceQuestion? Question,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] MealAnswer? Answer = null)
    where T : class;
internal sealed record MealAnswer(string Message, string? ItemId = null);
internal sealed record ProposalPlan<T>(T? Proposal, DiaryDocumentInput? Document, Dictionary<int, EstimateFields> Estimates,
    InferenceQuestion? Question, MealAnswer? Answer = null) where T : class
{
    internal static ProposalPlan<T> Clarify(InferenceQuestion question) => new(null, null, [], question);
    internal static ProposalPlan<T> Inform(string message, string? itemId = null) => new(null, null, [], null, new(message, itemId));
}

internal static partial class ProposalPlanner
{
    internal static ProposalPlan<PhotoProposalV1> Photo(DiaryDocument before, PhotoProposalV1 proposal)
    {
        Require(proposal.Assumptions.Concat(proposal.Questions).All(note => IsPlain(note, 160)));
        var count = proposal.Groups.Sum(group => group.Components.Length);
        Require(count > 0 || proposal.Questions.Length > 0);
        if (count + before.Items.Count > 100)
            return ProposalPlan<PhotoProposalV1>.Clarify(new("draft_item_limit", "This draft does not have room for these photo suggestions."));

        var items = before.Items.Select(Editable).ToList();
        var estimates = new Dictionary<int, EstimateFields>();
        var hasPlate = false;
        foreach (var group in proposal.Groups)
        {
            Require(IsPlain(group.Label, 80) && group.Components.Count(item => item.Role == "whole") <= 1);
            var groupId = Guid.NewGuid().ToString("D");
            var hasComponents = group.Components.Any(item => item.Role == "component" && item.Placement == "plate");
            foreach (var candidate in group.Components)
            {
                var portion = candidate.Portion;
                Require(EditScoping.ValidQuantity(portion.Quantity) && (portion.Range is null ||
                    EditScoping.ValidQuantity(portion.Range.Min) && EditScoping.ValidQuantity(portion.Range.Max) &&
                    portion.Range.Min <= portion.Quantity && portion.Quantity <= portion.Range.Max));
                var plate = candidate.Placement == "plate";
                hasPlate |= plate;
                var food = Candidate(new(candidate.Name, candidate.Preparation),
                    new(portion.Quantity, portion.Unit), plate && (!hasComponents || candidate.Role != "whole"), photoPlate: plate);
                estimates.Add(items.Count, EstimateFields.Name | EstimateFields.Portion | EstimateFields.Included | EstimateFields.Group);
                items.Add(food with { GroupId = groupId, GroupRole = candidate.Role });
            }
        }

        // A no-food result must not generate an empty or background-only edit.
        if (!hasPlate)
            return ProposalPlan<PhotoProposalV1>.Clarify(new("photo_needs_clarification",
                proposal.Questions.FirstOrDefault() ?? "Which food in this photo was on your plate?"));
        return new(proposal, Document(before, items), estimates, null);
    }

    internal static ProposalPlan<EditProposalV1> Edit(DiaryDocument before, EditScope scope, string message, EditProposalV1 proposal)
    {
        if (proposal.Question is { } question)
        {
            Require(IsPlain(question, 160));
            return ProposalPlan<EditProposalV1>.Clarify(new("model_needs_clarification", question, scope.ItemId));
        }

        var action = proposal.Operations!.Single();
        Require(action.Kind == scope.Intent && action.ItemId == scope.ItemId && action.Portion == scope.Portion);
        if (action.Food is { } candidate)
            Require(EditScoping.NamesCandidate(message, scope, candidate));
        var items = before.Items.Select(Editable).ToList();
        var index = items.FindIndex(item => item.Id == scope.ItemId);
        var estimates = new Dictionary<int, EstimateFields>();
        switch (action.Kind)
        {
            case "addItem":
                if (items.Count >= 100)
                    return ProposalPlan<EditProposalV1>.Clarify(new("draft_item_limit", "This draft already has 100 items."));
                estimates.Add(items.Count, EstimateFields.Name);
                items.Add(Candidate(action.Food!, scope.Portion!, true));
                break;
            case "setPortion":
                items[index] = items[index] with { Portion = scope.Portion! };
                break;
            case "replaceFood":
                var prior = items[index];
                items[index] = Candidate(action.Food!, prior.Portion, prior.Included) with
                {
                    Id = prior.Id,
                    GroupId = prior.GroupId,
                    GroupRole = prior.GroupRole
                };
                estimates.Add(index, EstimateFields.Name);
                break;
            case "include":
                var target = items[index];
                if (target.GroupId is not null && items.Any(item => item.Id != target.Id && item.Included &&
                    item.GroupId == target.GroupId && item.GroupRole != target.GroupRole))
                    return ProposalPlan<EditProposalV1>.Clarify(new("group_conflict",
                        "A whole dish and its components cannot both count. Choose which to include manually.", target.Id));
                items[index] = target with { Included = true };
                break;
            case "exclude":
                items[index] = items[index] with { Included = false };
                break;
            case "removeItem":
                items.RemoveAt(index);
                break;
            default:
                throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);
        }
        return new(proposal, Document(before, items), estimates, null);
    }

    private static DiaryDocumentInput Document(DiaryDocument before, List<DiaryItemInput> items) => new(before.Title,
        before.EatenAtUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture), before.DiaryDate, items,
        before.Assumptions, before.Questions, before.Metadata);

    private static DiaryItemInput Editable(DiaryItem item) => new(item.Included, item.Portion, item.Id,
        item.Food is null ? item.Name : null, item.Food?.FoodId, item.Food?.Version, item.ManualPerUnit, item.GroupId, item.GroupRole);

    private static DiaryItemInput Candidate(CandidateFood food, Portion portion, bool included, bool photoPlate = false)
    {
        Require(IsPlain(food.Name, 120) && IsPlain(food.Preparation, 80));
        var name = food.Name.Trim();
        var preparation = food.Preparation.Trim();
        var match = MatchCatalog(name, preparation);
        if (match is not null)
        {
            var serving = match.Servings.FirstOrDefault(candidate => candidate.Unit == portion.Unit);
            if (serving is null && photoPlate && portion.Unit == "cup")
                serving = match.Servings.FirstOrDefault(candidate => candidate.Unit == "cup_cooked");
            if (serving is not null)
                return new(included, portion with { Unit = serving.Unit }, FoodId: match.FoodId, FoodVersion: match.Version);
        }
        return new(included, portion, Name: name);
    }

    private static FoodSnapshot? MatchCatalog(string name, string preparation)
    {
        var exact = FoodCatalog.Search(name, 2).SingleOrDefault(food =>
            name.Equals(food.Name, StringComparison.OrdinalIgnoreCase) &&
            preparation.Equals(food.Preparation, StringComparison.OrdinalIgnoreCase));
        if (exact is not null)
            return exact;
        var rice = PlainRiceName().Match(name);
        var cooked = PlainCookedRicePreparation().Match(preparation);
        if (rice.Success && cooked.Success && (rice.Groups["variety"].Success || cooked.Groups["variety"].Success))
            return FoodCatalog.Find("fdc-168878", 1);

        var id = (name.ToLowerInvariant(), preparation.ToLowerInvariant()) switch
        {
            ("lentils", "cooked without salt" or "boiled without salt") => "fdc-172421",
            ("chickpeas" or "garbanzo beans", "cooked without salt" or "boiled without salt") => "fdc-173757",
            _ => null
        };
        return id is null ? null : FoodCatalog.Find(id, 1);
    }

    private const string WhiteRiceVariety = @"white(?: +(?:jasmine|long[- ]grain))?|(?:jasmine|long[- ]grain)(?: +white)?";

    [GeneratedRegex(@"\A(?:plain +)?(?:(?:cooked|steamed|boiled) +)?(?:(?<variety>" + WhiteRiceVariety + @") +)?rice(?: +grains)?\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex PlainRiceName();

    // A variety note may qualify plain cooked rice, but not change the cooking method or add an ingredient.
    [GeneratedRegex(@"\A(?:plain +)?(?:cooked|steamed|boiled)(?: +(?:(?<variety>" + WhiteRiceVariety +
        @") +)?rice(?: +grains)?)?(?:, +plain)?(?:, +(?:likely +)?(?:jasmine|long[- ]grain)(?: +or +(?:jasmine|long[- ]grain))?(?: +variety)?)?\.?\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex PlainCookedRicePreparation();

    internal static bool IsPlain(string? value, int max) => value is { Length: > 0 } && value.Length <= max &&
        !string.IsNullOrWhiteSpace(value) && !value.Contains("://", StringComparison.Ordinal) &&
        !value.Contains("www.", StringComparison.OrdinalIgnoreCase) && value.All(character =>
            char.IsLetterOrDigit(character) || char.GetUnicodeCategory(character) is
                UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark ||
            character is ' ' or '.' or ',' or '!' or '?' or '\'' or '’' or '"' or '-' or '_' or '–' or '—' or '/' or
                '(' or ')' or ':' or ';' or '+' or '%' or '&');

    private static void Require(bool valid)
    {
        if (!valid)
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);
    }
}
