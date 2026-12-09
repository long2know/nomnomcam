using System.Text.Json;
using System.Text.Json.Nodes;
using Json.Schema;
using Microsoft.AspNetCore.DataProtection;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using Xunit;

namespace NomNomCam.Api.Tests;

public sealed class MealIntakeContractTests
{
    [Fact]
    public void SearchInputsAndAdvisoryPinsCannotCrossIntoDurableOrModelChanges()
    {
        var spec = JsonNode.Parse(InferenceApiTests.Example("openapi.v1"))!;
        var definitions = spec["components"]!["schemas"]!.ToJsonString()
            .Replace("#/components/schemas/", "#/$defs/", StringComparison.Ordinal);
        JsonSchema Schema(string name) => JsonSchema.FromText(
            $$"""{"$schema":"https://json-schema.org/draft/2020-12/schema","$defs":{{definitions}},"$ref":"#/$defs/{{name}}"}""");
        static bool Accepts(JsonSchema schema, object value) => schema.Evaluate(JsonSerializer.SerializeToElement(value)).IsValid;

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
