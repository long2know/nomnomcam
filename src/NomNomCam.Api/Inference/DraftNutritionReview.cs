using System.Diagnostics.CodeAnalysis;
using System.Text.Json.Serialization;
using NomNomCam.Api.Diary;
using NomNomCam.Core;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record DraftNutritionReviewInputV1(int BaseRevision,
    [DisallowNull] [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] ChatSourceProposal? SourceProposal = null!,
    [DisallowNull] [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] DraftNutritionChoiceV1[]? Choices = null!);
internal sealed record DraftNutritionChoiceV1(string ItemId, string FoodId, int FoodVersion,
    [DisallowNull] [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Portion? Portion = null!,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool UseEstimatedPortion = false);
internal sealed record DraftNutritionReviewV1(int BaseRevision, DiaryDocument Preview, DiaryDocumentInput? Document,
    string? ProposalToken, NutritionFields? KnownSubtotal, int UnresolvedCount, DraftNutritionResolutionV1[] Resolutions);
internal sealed record DraftNutritionResolutionV1(string ItemId, string Status, string Note, string? SuggestedFoodId,
    DraftNutritionCandidateV1[] Candidates,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool CanEstimatePortion = false);
internal sealed record DraftNutritionCandidateV1(FoodSnapshot Food, Portion StandardPortion, Nutrition StandardNutrition);

internal static partial class InferenceEndpoints
{
    private static Task<IResult> ReviewNutrition(HttpContext http, string draftId, DiaryStore store, ProposalProof proofs) =>
        DiaryEndpoints.Handle(http, async (owner, ct) =>
        {
            RejectQuery(http);
            var draft = await store.GetDraftAsync(owner, DiaryEndpoints.ResourceId(draftId), ct);
            var input = await ReadInput(http, TimeSpan.FromSeconds(8), ct, ct,
                (request, cancellation) => ReadPrivateJson<DraftNutritionReviewInputV1>(request, DiaryEndpoints.MaxBodyBytes, cancellation));
            if (input.BaseRevision < 1 || input.Choices is { Length: 0 or > 100 })
                throw new DiaryFailure(400, "invalid_request", "Supply the revision and at most one choice per item.");
            CheckRevision(draft, input.BaseRevision);
            var expires = DateTimeOffset.MaxValue;
            var basis = input.SourceProposal is { } source ? proofs.Rehydrate(source, owner, draft, null, out expires) : draft.Document;
            var result = DraftNutritionReview.Calculate(input, basis, owner, draft, proofs, ct);
            await Recheck(store, owner, draft, ct);
            proofs.RequireUnexpired(expires);
            return Results.Ok(result);
        });
}

internal static class DraftNutritionReview
{
    internal static DraftNutritionReviewV1 Calculate(DraftNutritionReviewInputV1 input, DiaryDocument basis, string owner,
        Draft draft, ProposalProof proofs, CancellationToken ct)
    {
        var choices = new Dictionary<string, DraftNutritionChoiceV1>(StringComparer.Ordinal);
        foreach (var choice in input.Choices ?? [])
        {
            if (choice is null || !Guid.TryParseExact(choice.ItemId, "D", out _) ||
                choice.FoodId is not { Length: > 0 and <= 64 } || choice.FoodVersion < 1 ||
                choice.Portion is { } portion && (choice.UseEstimatedPortion || !EditScoping.ValidQuantity(portion.Quantity) ||
                    portion.Unit is not { Length: > 0 and <= 32 }) ||
                !choices.TryAdd(choice.ItemId, choice))
                throw InvalidChoice();
        }

        var items = basis.Items.Select(ProposalPlanner.Editable).ToArray();
        var estimates = new Dictionary<int, EstimateFields>();
        var resolutions = new DraftNutritionResolutionV1[items.Length];
        for (var index = 0; index < items.Length; index++)
        {
            ct.ThrowIfCancellationRequested();
            var item = basis.Items[index];
            choices.Remove(item.Id, out var choice);
            var eligible = item.Included && item.ManualPerUnit?.HasKnownValue() != true &&
                (item.Food is null || item.Origins.Name == FieldOrigin.Estimated);
            var hypothesis = ProposalPlanner.SuggestedIdentity(item);
            var match = eligible ? References(item) : null;
            if (item.Food is { } linked &&
                match?.Candidates.Any(food => food.FoodId == linked.FoodId && food.Version == linked.Version) != true)
                match = null;
            var selected = match?.Preferred;
            var candidates = match?.Candidates ?? [];
            if (choice is not null)
            {
                selected = candidates.FirstOrDefault(food => food.FoodId == choice.FoodId && food.Version == choice.FoodVersion)
                    ?? throw InvalidChoice();
                if (choice.Portion is { } specified && !Supports(selected, specified))
                    throw InvalidChoice();
            }
            else if (item.Food is not null)
                selected = candidates.FirstOrDefault(food => food.FoodId == item.Food.FoodId && food.Version == item.Food.Version);

            var offered = selected is not null && selected == match?.Preferred && CanEstimatePortion(item, selected);
            var assume = choice?.UseEstimatedPortion == true;
            if (assume && !offered)
                throw InvalidChoice();
            var amount = assume ? StandardPortion(selected!) : choice?.Portion ?? item.Portion;
            var useReference = selected is not null && Supports(selected, amount) &&
                (choice is not null || input.Choices is null && item.Food is null && hypothesis is null);
            if (useReference && selected is not null &&
                (item.Food?.FoodId != selected.FoodId || item.Food.Version != selected.Version || amount != item.Portion))
            {
                items[index] = ProposalPlanner.Link(items[index] with { Portion = amount }, selected);
                estimates.Add(index, assume ? EstimateFields.Name | EstimateFields.Portion : EstimateFields.Name);
                // Subsequent choices are validated against the new signed preview, not its ancestor.
                candidates = MealReferenceCatalog.Match(selected.Name, selected.Preparation).Candidates;
            }
            resolutions[index] = Resolution(item, selected, candidates, amount, useReference, offered && !useReference);
        }
        if (choices.Count != 0)
            throw InvalidChoice();

        var preview = basis;
        DiaryDocumentInput? document = null;
        string? token = null;
        if (estimates.Count > 0)
        {
            var authored = ProposalProof.Author(ProposalPlanner.Document(basis, items), basis, draft.Document, estimates);
            (document, preview) = (authored.Input, authored.Preview);
            token = proofs.Issue(owner, draft, document, authored.Rows);
        }

        var included = preview.Items.Where(item => item.Included).Select(item => item.Nutrition).ToArray();
        long? SumKnown(Func<NutritionFields, long?> field) =>
            included.Select(field).Aggregate((long?)null, (sum, value) => value.HasValue ? checked((sum ?? 0) + value) : sum);
        var subtotal = new NutritionFields(SumKnown(n => n.KcalMilli), SumKnown(n => n.CarbsMg), SumKnown(n => n.ProteinMg),
            SumKnown(n => n.FatMg));
        return new(draft.Revision, preview, document, token, subtotal.HasKnownValue() ? subtotal : null,
            included.Count(n => !Complete(n)), resolutions);
    }

    internal static DraftNutritionResolutionV1? ReplacementSuggestion(DiaryItem item)
    {
        if (!item.Included || item.Food is not null || item.Nutrition.HasKnownValue() ||
            References(item) is not { Preferred: { } preferred } match || Supports(preferred, item.Portion))
            return null;
        return Resolution(item, preferred, match.Candidates, item.Portion, false, CanEstimatePortion(item, preferred));
    }

    // A 100 g comparison is not evidence for a typical serving. Never substitute a serving
    // for a compatible amount, a manual pin, a tentative identity or existing nutrition.
    private static bool CanEstimatePortion(DiaryItem item, FoodSnapshot food) =>
        item.Included && item.Food is null && !item.Nutrition.HasKnownValue() && !item.Origins.Portion.Pinned &&
        !item.Origins.Name.Pinned && ProposalPlanner.SuggestedIdentity(item) is null &&
        !Supports(food, item.Portion) && StandardPortion(food).Unit != "g";

    private static DraftNutritionResolutionV1 Resolution(DiaryItem item, FoodSnapshot? selected, FoodSnapshot[] choices,
        Portion amount, bool useReference, bool canEstimatePortion)
    {
        var estimate = selected?.FoodId switch
        {
            "fdc-169768" => "Generic ready-to-eat mashed potato reference; added milk, butter or oil is not known.",
            "fdc-173592" => "Generic regular ranch dressing estimate; the actual recipe can differ.",
            "fdc-173591" => "Generic fat-free ranch dressing estimate; the actual recipe can differ.",
            "fdc-173593" => "Generic reduced-fat ranch dressing estimate; the actual recipe can differ.",
            _ => "Bundled USDA reference estimate; check the food, preparation and amount."
        };
        var estimateSource = item.EstimateBasis?.Source == PhotoEstimateBasis.ChatModel ? "the Chat model" : "the photo";
        var (status, note) = !item.Included ? ("excluded", "Excluded from the subtotal.") :
            useReference || Complete(item.Nutrition) ? ("known", item.EstimateBasis is not null && !useReference ?
                $"Rough nutrition from {estimateSource} for this portion, not a verified food match." : selected is not null ? estimate :
                item.Food is null ? "Calculated from the entered nutrition." : "Calculated from the linked food and its documented portion.") :
            item.ManualPerUnit?.HasKnownValue() == true ? ("partial", "Some nutrition was entered manually. Fill the missing fields in the editor.") :
            selected is not null && !Supports(selected, amount) ? ("needsPortion", $"{estimate} The reference serving is not counted. This is not verified restaurant nutrition.") :
            choices.Length > 0 ? ("chooseReference", "Confirm which reference matches this food and how it was prepared.") :
            ("unmatched", "No reliable reference for this food and preparation. Identify the food, enter label nutrition, or exclude it.");
        return new(item.Id, status, note, selected?.FoodId, choices.Select(Candidate).ToArray(), canEstimatePortion);
    }

    private static DraftNutritionCandidateV1 Candidate(FoodSnapshot food)
    {
        var portion = StandardPortion(food);
        return new(food, portion, DiaryEditor.MeasureReference(food, portion).Nutrition);
    }

    internal static MealReferenceMatch? References(DiaryItem item)
    {
        var name = ProposalPlanner.SuggestedIdentity(item) ?? item.Name;
        return item.Food is null && item.Origins.Name == FieldOrigin.Estimated && ProposalPlanner.IndistinctPhotoFood(name)
            ? null : MealReferenceCatalog.Match(name, item.Food?.Preparation ?? item.Preparation);
    }

    internal static Portion StandardPortion(FoodSnapshot food) =>
        food.Servings.FirstOrDefault(s => s.Unit != "g" && s.MilligramsPerUnit > 0) is { } serving
            ? new(1, serving.Unit) : new(100, "g");

    internal static bool Supports(FoodSnapshot food, Portion portion) =>
        food.Servings.Any(serving => serving.Unit == portion.Unit && serving.MilligramsPerUnit > 0);

    private static bool Complete(NutritionFields value) =>
        value is { KcalMilli: not null, CarbsMg: not null, ProteinMg: not null, FatMg: not null };

    private static DiaryFailure InvalidChoice() => new(422, "invalid_nutrition_choice",
        "Use an offered reference for an eligible row and an amount in one of that reference's listed units.");
}
