using System.Globalization;
using System.Text.Json.Serialization;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record DraftProposal<T>(string SchemaVersion, int BaseRevision, string Decision,
    T? Proposal, DiaryDocument? Preview, DiaryDocumentInput? Document, string? ProposalToken, InferenceQuestion? Question,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] MealAnswer? Answer = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] CopilotProvenance? Hosted = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] SignedPortionReview? SuggestedPortions = null)
    where T : class
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public PhotoNutritionIssue[]? NutritionEstimateIssues
    {
        get
        {
            if (Proposal is not PhotoProposalV1 photo || Preview is null)
                return null;
            var components = photo.Groups.SelectMany(group => group.Components).ToArray();
            var issues = components.Zip(Preview.Items.TakeLast(components.Length))
                .Where(pair => pair.First.NutritionEstimateStatus is not null)
                .Select(pair => new PhotoNutritionIssue(pair.Second.Id, pair.First.NutritionEstimateStatus!)).ToArray();
            return issues.Length == 0 ? null : issues;
        }
    }
}
internal sealed record PhotoNutritionIssue(string ItemId, string Status);
internal sealed record SignedPortionReview(DiaryDocument Preview, DiaryDocumentInput Document, string ProposalToken);
internal sealed record SuggestedPortion(Portion Portion, PhotoEstimateBasis Basis);
internal sealed record MealAnswer(string Message, string? ItemId = null);
internal sealed record ProposalPlan<T>(T? Proposal, DiaryDocumentInput? Document, Dictionary<int, EstimateFields> Estimates,
    InferenceQuestion? Question, MealAnswer? Answer = null, Dictionary<int, SuggestedPortion>? Suggestions = null) where T : class
{
    internal static ProposalPlan<T> Clarify(InferenceQuestion question) => new(null, null, [], question);
    internal static ProposalPlan<T> Inform(string message, string? itemId = null) => new(null, null, [], null, new(message, itemId));
}

internal static class ProposalPlanner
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
            for (var i = 0; i < group.Components.Length; i++)
            {
                var candidate = group.Components[i];
                var portion = candidate.Portion;
                Require(EditScoping.ValidQuantity(portion.Quantity) && (portion.Range is null ||
                    EditScoping.ValidQuantity(portion.Range.Min) && EditScoping.ValidQuantity(portion.Range.Max) &&
                    portion.Range.Min <= portion.Quantity && portion.Quantity <= portion.Range.Max));
                var plate = candidate.Placement == "plate";
                hasPlate |= plate;
                var food = Candidate(new(candidate.Name, candidate.Preparation),
                    new(portion.Quantity, portion.Unit), plate && (!hasComponents || candidate.Role != "whole"), photoPlate: plate);
                if (plate && food.FoodId is null)
                {
                    if (candidate.NutritionEstimate is { } rough && !Unidentified(candidate.Name))
                        food = food with { EstimateBasis = rough.At(portion) };
                    else if (candidate.NutritionEstimateStatus is null)
                        group.Components[i] = candidate with { NutritionEstimate = null, NutritionEstimateStatus = "unavailable" };
                }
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

    internal static ProposalPlan<EditProposalV1> Edit(DiaryDocument before, EditScope scope, string message, EditProposalV1 proposal,
        bool linkOnResize = true)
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
                var resized = items[index] with { Portion = scope.Portion! };
                if (linkOnResize && resized.Name is { } unlinked && resized.ManualPerUnit?.HasKnownValue() != true &&
                    MealReferenceCatalog.Match(unlinked, resized.Preparation).Preferred is { } reference &&
                    reference.Servings.Any(serving => serving.Unit == resized.Portion.Unit))
                {
                    resized = Link(resized, reference);
                    estimates.Add(index, EstimateFields.Name);
                }
                items[index] = resized;
                break;
            case "replaceFood":
                var prior = items[index];
                if (prior.ManualPerUnit?.HasKnownValue() == true)
                    return ProposalPlan<EditProposalV1>.Clarify(new("manual_nutrition_pinned",
                        "Replace this food manually to review its pinned nutrition.", prior.Id));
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

    internal static DiaryDocumentInput Document(DiaryDocument before, IReadOnlyList<DiaryItemInput> items) => new(before.Title,
        before.EatenAtUtc.UtcDateTime.ToString("O", CultureInfo.InvariantCulture), before.DiaryDate, items,
        before.Assumptions, before.Questions, before.Metadata);

    internal static DiaryItemInput Editable(DiaryItem item) => new(item.Included, item.Portion, item.Id,
        item.Food is null ? item.Name : null, item.Food?.FoodId, item.Food?.Version, item.ManualPerUnit, item.GroupId,
        item.GroupRole, item.Preparation, item.EstimateBasis);

    internal static DiaryItemInput Link(DiaryItemInput item, FoodSnapshot food) =>
        item with { Name = null, Preparation = null, ManualPerUnit = null, EstimateBasis = null,
            FoodId = food.FoodId, FoodVersion = food.Version };

    private static DiaryItemInput Candidate(CandidateFood food, Portion portion, bool included, bool photoPlate = false)
    {
        Require(IsPlain(food.Name, 120) && IsPlain(food.Preparation, 80));
        var name = food.Name.Trim();
        var preparation = food.Preparation.Trim();
        var match = MealReferenceCatalog.Match(name, preparation).Preferred;
        if (match is not null)
        {
            var serving = match.Servings.FirstOrDefault(candidate => candidate.Unit == portion.Unit);
            if (serving is null && photoPlate && portion.Unit == "cup")
                serving = match.Servings.FirstOrDefault(candidate => candidate.Unit == "cup_cooked");
            if (serving is not null)
                return new(included, portion with { Unit = serving.Unit }, FoodId: match.FoodId, FoodVersion: match.Version);
        }
        return new(included, portion, Name: name,
            Preparation: preparation.Equals("unknown", StringComparison.OrdinalIgnoreCase) ? null : preparation);
    }

    internal static bool IsPlain(string? value, int max) => value is { Length: > 0 } && value.Length <= max &&
        !string.IsNullOrWhiteSpace(value) && !value.Contains("://", StringComparison.Ordinal) &&
        !value.Contains("www.", StringComparison.OrdinalIgnoreCase) && value.All(character =>
            char.IsLetterOrDigit(character) || char.GetUnicodeCategory(character) is
                UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark ||
            character is ' ' or '.' or ',' or '!' or '?' or '\'' or '’' or '"' or '-' or '_' or '–' or '—' or '/' or
                '(' or ')' or ':' or ';' or '+' or '%' or '&');

    internal static bool Unidentified(string name)
    {
        var words = name.Trim().ToLowerInvariant().Split(' ', StringSplitOptions.RemoveEmptyEntries);
        return words is ["unidentified" or "unidentifiable" or "unknown" or "unspecified", ..] ||
            words is ["sauce" or "dip" or "dressing" or "food" or "drink" or "mixture" or "dish"];
    }

    private static void Require(bool valid)
    {
        if (!valid)
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);
    }
}
