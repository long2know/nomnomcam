using System.Text.Json;
using System.Text.Json.Nodes;
using Json.Schema;
using Microsoft.AspNetCore.DataProtection;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Inference;
using NomNomCam.Core;
using NomNomCam.Core.Diary;
using Xunit;

namespace NomNomCam.Api.Tests;

public sealed class MealIntakeContractTests
{
    private static readonly Lazy<string> Definitions = new(() =>
    {
        var spec = JsonNode.Parse(InferenceApiTests.Example("openapi.v1"))!;
        return spec["components"]!["schemas"]!.ToJsonString()
            .Replace("#/components/schemas/", "#/$defs/", StringComparison.Ordinal);
    });
    private static JsonSchema Schema(string name) => JsonSchema.FromText(
        $$"""{"$schema":"https://json-schema.org/draft/2020-12/schema","$defs":{{Definitions.Value}},"$ref":"#/$defs/{{name}}"}""");
    private static bool Accepts(JsonSchema schema, object value) =>
        schema.Evaluate(JsonSerializer.SerializeToElement(value, JsonSerializerOptions.Web)).IsValid;

    [Fact]
    public void SearchInputsAndAdvisoryPinsCannotCrossIntoDurableOrModelChanges()
    {
        var search = Schema("VenueSearchInputV1");
        var point = new { latitude = 0, longitude = 0 };
        Assert.True(Accepts(search, new { point }));
        Assert.True(Accepts(search, new { area = "Example City", name = "Sample Bistro" }));
        Assert.False(Accepts(search, new { area = "Example City", point }));
        Assert.False(Accepts(search, new { point = new { latitude = 91, longitude = 0 } }));
        Assert.False(Accepts(search, new { name = "Sample Bistro" }));

        var select = Schema("DraftVenueInputV1");
        Assert.True(Accepts(select, new { baseRevision = 1, placeId = (string?)null }));
        Assert.False(Accepts(select, new { baseRevision = 1 }));
        Assert.False(Accepts(select, new { baseRevision = 1, placeId = "osm:node:5", point }));
        var venue = new { placeId = "osm:node:5", label = "Sample Bistro", locality = "Example City" };
        Assert.True(Accepts(Schema("VenueHitV1"), new { venue, publicPoint = point, approximateDistanceMeters = 200 }));
        var metadata = Schema("MealMetadataV1");
        Assert.True(Accepts(metadata, new { venue }));
        Assert.False(Accepts(metadata, new { venue = new { venue.placeId, venue.label, venue.locality, publicPoint = point } }));

        var change = Schema("MealIntakeChangeV1");
        var context = new { dishName = "House curry", restaurantName = "Sample Bistro", locality = "Example City" };
        var foods = new[] { new { name = "Curry" }, new { name = "Mint dip" } };
        Assert.True(Accepts(change, new { kind = "initialItems", foods, context }));
        Assert.True(Accepts(change, new { kind = "mealContext", context }));
        Assert.False(Accepts(change, new { kind = "mealContext", context, foods }));
        Assert.False(Accepts(change, new { kind = "mealContext", context = new { venue } }));
        var itemId = Guid.NewGuid().ToString();
        var portion = new { quantity = 0.5, unit = "cup" };
        var measured = new { status = "changed", itemId, portion };
        var question = new { code = "need_portion", message = "How much was eaten?", itemId, suggestedPortion = (object?)null, units = new[] { "g" } };
        Assert.True(Accepts(change, new { kind = "mealContext", context, portionReview = measured }));
        Assert.True(Accepts(change, new { kind = "mealContext", context, portionReview = new { status = "needsPortion", itemId, question } }));
        Assert.False(Accepts(change, new { kind = "mealContext", context, portionReview = new[] { measured, measured } }));
        Assert.False(Accepts(change, new { kind = "mealContext", context, portionReview = new { measured.status, itemId, portion = new { quantity = 0.5, unit = "unspecified" } } }));
        Assert.False(Accepts(change, new { kind = "mealContext", context, portionReview = new { status = "needsPortion", itemId, question, portion } }));
        Assert.False(Accepts(change, new { kind = "initialItems", foods, portionReview = measured }));
        Assert.False(Accepts(change, new { kind = "initialItems", foods = Enumerable.Repeat(foods[0], 9) }));
        var estimate = new { source = "chat_model", low = new[] { 10, 1, 0, 0 }, high = new[] { 30, 2, 1, 1 } };
        var food = Schema("DescribedFoodV1");
        Assert.True(Accepts(food, new { name = "Mint dip", statedPortion = new { quantity = 2, unit = "tsp" }, roughEstimate = estimate }));
        Assert.False(Accepts(food, new { name = "Mint dip", roughEstimate = estimate }));
        var comparison = new { estimate.source, estimate.low, estimate.high, portionAssumption = "if a small side" };
        Assert.True(Accepts(food, new { name = "Mint dip", included = false, roughEstimate = comparison }));
        Assert.False(Accepts(food, new { name = "Mint dip", statedPortion = new { quantity = 2, unit = "tsp" }, roughEstimate = comparison }));
    }

    [Fact]
    public void SuggestedPortionRequiresASeparateInitialPreviewAndChatProvenanceSurvivesOnlyTrustedProjection()
    {
        var input = new DiaryDocumentInput("Lunch", "2026-12-05T12:31:45Z", new(2026, 12, 5),
            [new(true, new(1, "unspecified"), Name: "Example fries")]);
        var primary = DiaryEditor.Save(input, "UTC");
        var basis = new PhotoEstimateBasis(1000, "side portion", new(100000, 11000, 3000, 1000),
            new(200000, 21000, 5000, 4000), PhotoEstimateBasis.ChatModel);
        var original = Assert.Single(primary.Items);
        var row = ProposalPlanner.Editable(original) with { Portion = new(1, basis.Unit), EstimateBasis = basis };
        var document = ProposalPlanner.Document(primary, [row]);
        var adopted = DiaryEditor.SaveProposal(document, primary);
        var roughEstimate = new { source = "chat_model", portionAssumption = "If eaten as a side portion.",
            low = new[] { 100, 11, 3, 1 }, high = new[] { 200, 21, 5, 4 } };
        var initial = new { kind = "initialItems", foods = new[] { new { name = original.Name, roughEstimate } } };
        var alternative = new { preview = adopted, document, proposalToken = "alternative-proof" };
        object Reply(object proposal, object suggestedPortions) => new { schemaVersion = "meal-intake.v1", baseRevision = 1,
            decision = "proposal", proposal, preview = primary, document = input, proposalToken = "primary-proof", question = (object?)null, suggestedPortions };
        var schema = Schema("MealIntakeReplyV1");
        Assert.True(Accepts(schema, Reply(initial, alternative)));
        Assert.False(Accepts(schema, Reply(initial, new { preview = adopted, document })));
        Assert.False(Accepts(schema, Reply(new { kind = "mealContext", context = new { dishName = "Example" } }, alternative)));
        Assert.False(Accepts(schema, Reply(new { kind = "initialItems", foods = new[] { new { name = original.Name } } }, alternative)));

        Assert.Null(original.NutritionEstimate);
        Assert.Equal(new NutritionFields(), DiaryEditor.ConfirmedTotals(primary));
        Assert.Equal(new Portion(1, "unspecified"), original.Portion);
        Assert.Null(Assert.Single(DiaryEditor.Save(document, "UTC", primary).Items).NutritionEstimate);
        Assert.Equal(original.Id, adopted.Items[0].Id);
        Assert.Equal("estimated", adopted.Items[0].Origins.KcalMilli.Kind);
        Assert.Equal(150000L, DiaryEditor.ConfirmedTotals(adopted).KcalMilli);
        var half = DiaryEditor.Save(document with { Items = [row with { Portion = new(0.5m, basis.Unit),
            EstimateBasis = basis with { Source = null, High = default } }] }, "UTC", adopted);
        Assert.Equal(basis, half.Items[0].EstimateBasis); // An unsigned input cannot relabel or replace the saved source.
        Assert.Equal(PhotoEstimateBasis.ChatModel, half.Items[0].NutritionEstimate!.Source);
        Assert.Equal(50000L, half.Items[0].NutritionEstimate!.Low.KcalMilli);
        Assert.Equal(100000L, half.Items[0].NutritionEstimate!.High.KcalMilli);
        Assert.Equal(75000L, DiaryEditor.ConfirmedTotals(half).KcalMilli);
        var draft = new Draft(Guid.NewGuid().ToString(), 1, DateTimeOffset.MaxValue, null, half);
        var review = DraftNutritionReview.Calculate(new(1), half, "owner", draft,
            new ProposalProof(new EphemeralDataProtectionProvider(), new TestClock()), CancellationToken.None);
        Assert.Contains("Chat model", Assert.Single(review.Resolutions).Note);
        var legacy = DiaryEditor.SaveProposal(document with { Items = [row with { EstimateBasis = basis with { Source = null } }] }, primary);
        var json = JsonSerializer.SerializeToElement(legacy.Items[0], JsonSerializerOptions.Web);
        Assert.False(json.GetProperty("estimateBasis").TryGetProperty("source", out _));
        Assert.False(json.GetProperty("nutritionEstimate").TryGetProperty("source", out _));
    }

    [Fact]
    public void StatedCorrectionsClearAnEchoedVenueAgainstTheSignedWorkingBasisNotTheOlderSavedDraft()
    {
        var metadata = new MealMetadata("House curry", "Sample Bistro", "Keep this note.", "Old Town");
        var lunch = new DiaryDocumentInput("Lunch", "2026-12-05T12:31:45Z", new(2026, 12, 5),
            [new(true, new(0.5m, "cup"), Name: "House curry"), new(false, new(2, "tsp"), Name: "Dip")], Metadata: metadata);
        var saved = DiaryEditor.Save(lunch, "UTC");
        var draft = new Draft(Guid.NewGuid().ToString(), 1, DateTimeOffset.MaxValue, null, saved);
        var proofs = new ProposalProof(new EphemeralDataProtectionProvider(), new TestClock());
        var input = ProposalPlanner.Document(saved, saved.Items.Select(ProposalPlanner.Editable).ToArray());
        // Stand in for a catalog-resolved selection, not an actual OSM listing.
        var link = new PublicVenueRef("osm:way:5", "Sample Bistro", "Old Town");
        var selected = input with { Metadata = metadata with { Venue = link } };
        Assert.Throws<DiaryValidationException>(() => DiaryEditor.Save(selected, "UTC", saved));
        Assert.Throws<DiaryValidationException>(() => Author(selected with
            { Metadata = metadata with { Venue = link with { PlaceId = "osm:way:05" } } }, saved));
        var source = Author(selected, saved);
        var basis = proofs.Rehydrate(source, "owner", draft);
        Assert.Equal(link, basis.Metadata!.Venue);

        var move = selected with { Metadata = basis.Metadata with { Locality = "New Town" } };
        Assert.Throws<DiaryFailure>(() => proofs.Apply(source.ProposalToken, "owner", draft.DraftId, 1, move, saved));
        Assert.Equal(link, DiaryEditor.Save(selected with { Metadata = basis.Metadata with { Locality = " OLD TOWN " } }, "UTC", basis).Metadata!.Venue);
        Assert.Null(DiaryEditor.Save(move, "UTC", basis).Metadata!.Venue);
        Assert.Null(DiaryEditor.Save(selected with { Metadata = basis.Metadata with { RestaurantName = "Different Bistro" } }, "UTC", basis).Metadata!.Venue);
        Assert.Throws<DiaryValidationException>(() => DiaryEditor.Save(selected with
            { Metadata = basis.Metadata with { Venue = link with { Label = "Forged display" } } }, "UTC", basis));
        var correction = Author(move, basis);
        Assert.Null(correction.Document.Metadata!.Venue);
        var applied = proofs.Apply(correction.ProposalToken, "owner", draft.DraftId, 1, correction.Document, saved);
        Assert.Equal(metadata with { Locality = "New Town" }, applied.Metadata);
        Assert.Equal(JsonSerializer.Serialize(saved with { Metadata = null }), JsonSerializer.Serialize(applied with { Metadata = null }));

        var cleared = Author(selected with { Metadata = new() }, basis);
        var withoutDetails = proofs.Rehydrate(cleared, "owner", draft);
        var next = Author(ProposalPlanner.Document(withoutDetails, withoutDetails.Items.Select(ProposalPlanner.Editable).ToArray()), withoutDetails);
        Assert.Null(proofs.Rehydrate(next, "owner", draft).Metadata);

        ChatSourceProposal Author(DiaryDocumentInput doc, DiaryDocument working)
        {
            var (authored, _, rows) = ProposalProof.Author(doc, working, saved, new Dictionary<int, EstimateFields>());
            return new(authored, proofs.Issue("owner", draft, authored, rows));
        }
    }
}
