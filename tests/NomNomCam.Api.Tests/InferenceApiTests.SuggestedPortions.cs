using System.Net;
using System.Text.Json;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    [Fact]
    public async Task MealChatSuggestedPortionsCanBeReviewedRefinedAndLoggedWithoutEnteringMacros()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Meal = (route, _, _) => Task.FromResult(route == InferenceRoute.DescribeMeal
            ? ParsedLunch : PlaceAndPortion("Renton", "I only ate half the fries")) };
        using var app = site.StartWith(Services(fake), Config);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var empty = Lunch with { Items = [] };
        var draft = await CreateDraftAsync(alice, empty);
        var path = PathFor(draft);
        var foreign = PathFor(await CreateDraftAsync(bob, empty));
        var initial = await JsonAsync(MealTurnRequest(alice, path, Narrative, mode: "initial"));
        var alternate = initial.GetProperty("suggestedPortions");
        var unknown = Source(initial);
        var chosen = Source(alternate);
        Assert.NotEqual(unknown.ProposalToken, chosen.ProposalToken);
        var primary = initial.GetProperty("preview");
        var assumed = alternate.GetProperty("preview");
        Assert.Equal(new[] { "single item", "side portion", "small condiment portion" }, chosen.Document.Items.Select(row => row.Portion.Unit));
        foreach (var i in Enumerable.Range(0, 3))
        {
            var before = Row(primary, i);
            var after = Row(assumed, i);
            Assert.Equal(Text(before, "id"), Text(after, "id"));
            Assert.Equal("unspecified", Text(before.GetProperty("portion"), "unit"));
            Assert.False(Nutrients(before, "nutrition").HasKnownValue());
            Assert.False(before.TryGetProperty("estimateBasis", out _));
            Assert.Equal(JsonValueKind.Null, after.GetProperty("food").ValueKind);
            Assert.False(Nutrients(after, "manualPerUnit").HasKnownValue());
            Assert.Equal("chat_model", Text(after.GetProperty("estimateBasis"), "source"));
            Assert.Equal("chat_model", Text(after.GetProperty("nutritionEstimate"), "source"));
            Assert.Equal("estimated", Text(after.GetProperty("origins").GetProperty("portion"), "kind"));
            foreach (var field in new[] { "kcalMilli", "carbsMg", "proteinMg", "fatMg" })
            {
                var origin = after.GetProperty("origins").GetProperty(field);
                Assert.Equal("estimated", Text(origin, "kind"));
                Assert.False(origin.GetProperty("pinned").GetBoolean());
            }
        }
        Assert.Equal(new(1_035_000, 92_500, 40_000, 60_000), Totals(assumed));
        Assert.Equal(640_000, assumed.GetProperty("nutritionCoverage").GetProperty("low").GetProperty("kcalMilli").GetInt64());
        Assert.Equal(1_430_000, assumed.GetProperty("nutritionCoverage").GetProperty("high").GetProperty("kcalMilli").GetInt64());
        var calculated = Review(await JsonAsync(alice.SendAsync(HttpMethod.Post, path + "/nutrition-review",
            new DraftNutritionReviewInputV1(1, unknown))));
        Assert.True(calculated.Resolutions[2].CanEstimatePortion);
        var condiment = Review(await JsonAsync(alice.SendAsync(HttpMethod.Post, path + "/nutrition-review",
            new DraftNutritionReviewInputV1(1, unknown, [new(calculated.Resolutions[2].ItemId, "fdc-173592", 1, UseEstimatedPortion: true)]))));
        Assert.Equal(FieldOrigin.Estimated, condiment.Preview.Items[2].Origins.Portion);
        Assert.Equal(64500, condiment.Preview.Items[2].Nutrition.KcalMilli);
        Assert.Null(condiment.Preview.Totals.KcalMilli);
        Assert.Equal(64500, condiment.KnownSubtotal!.KcalMilli);
        Assert.All(condiment.Preview.Items.Take(2), item => Assert.Equal("unspecified", item.Portion.Unit));
        var chat = new MealDialogue(assumed.Deserialize<DiaryDocument>(ProposalContracts.StrictJson)!,
            new(1, "What is the nutrition for ranch?"));
        var fact = chat.Read(new ProposalContracts(), Meaning("rowNutrition", "ranch")).Answer!.Message;
        Assert.Contains("110 kcal (40–180 kcal)", fact);
        Assert.Contains("Chat model", fact);
        Assert.Contains("not official nutrition", fact);
        Assert.DoesNotContain("USDA", fact);
        var menu = await JsonAsync(alice.SendAsync(HttpMethod.Post, "/restaurants/lookup", new { restaurant = "Red Robin", dish = "burger" }));
        Assert.Equal("no_match", Text(menu, "match"));
        Assert.Equal(1, fake.Generations);
        await ProblemAsync(MealTurnRequest(bob, foreign, "Which town?", chosen), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        await ProblemAsync(bob.SendAsync(HttpMethod.Patch, foreign, new { expectedRevision = 1, document = chosen.Document, proposalToken = chosen.ProposalToken }),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        foreach (var mixed in new[] { unknown with { ProposalToken = chosen.ProposalToken }, chosen with { ProposalToken = unknown.ProposalToken } })
            await ProblemAsync(alice.SendAsync(HttpMethod.Patch, path, new { expectedRevision = 1, document = mixed.Document, proposalToken = mixed.ProposalToken }),
                HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        var edited = chosen.Document.Items.ToArray();
        edited[0] = edited[0] with { EstimateBasis = edited[0].EstimateBasis! with { High = new(111, 222, 333, 444) } };
        await ProblemAsync(MealTurnRequest(alice, path, "Which town?", chosen with { Document = chosen.Document with { Items = edited } }),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        await ProblemAsync(Compare(alice, path, Encode(12, 12, SKEncodedImageFormat.Jpeg), unknown, chosen),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var place = await JsonAsync(alice.SendAsync(HttpMethod.Post, path + "/venue", new { baseRevision = 1, sourceProposal = chosen, placeId = KentVenueId }));
        Assert.Equal(assumed.GetProperty("items").GetRawText(), place.GetProperty("preview").GetProperty("items").GetRawText());
        var changed = await JsonAsync(MealTurnRequest(alice, path, MoveAndHalve, Source(place)));
        Assert.False(changed.TryGetProperty("suggestedPortions", out _));
        var afterChange = changed.GetProperty("preview");
        Assert.Equal(new(0.5m, "side portion"), Source(changed).Document.Items[1].Portion);
        Assert.Equal("Renton", Source(changed).Document.Metadata!.Locality);
        Assert.Null(Source(changed).Document.Metadata!.Venue);
        foreach (var i in new[] { 0, 2 }) Assert.Equal(Row(assumed, i).GetRawText(), Row(afterChange, i).GetRawText());
        Assert.Equal(Row(assumed, 1).GetProperty("estimateBasis").GetRawText(), Row(afterChange, 1).GetProperty("estimateBasis").GetRawText());
        Assert.Equal(new(882_500, 71_250, 37_500, 52_750), Totals(afterChange));
        Assert.Equal(draft.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(alice);
        Assert.Equal(afterChange.GetRawText(), (await Apply(alice, path, changed)).GetProperty("document").GetRawText());
        await AssertNoMeal(alice);
        var logged = await JsonAsync(alice.SendAsync(HttpMethod.Post, path + "/confirm", new { expectedRevision = 2 },
            request => request.Headers.Add("Idempotency-Key", "explicitly-log-accepted-suggested-portions")));
        var detail = await JsonAsync(alice.SendAsync(HttpMethod.Get, $"/meals/{Text(logged, "mealId")}"));
        Assert.Equal(afterChange.GetProperty("items").GetRawText(), detail.GetProperty("document").GetProperty("items").GetRawText());
        Assert.Equal(2, fake.Generations); // One description and one separately requested refinement.
        await AssertNoMeal(bob);
    }

    [Fact]
    public async Task MealChatSignsAStatedPortionEstimateButLeavesUnidentifiedOrSkippedRowsAlone()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Meal = (_, _, _) => Task.FromResult(RowsOutput(
            "lantern stew|120 g|stated|90,8,4,3|170,16,12,8", "spiced bread|-|slice|65,10,1,1|155,25,6,6",
            "mystery dip|-|unknown|-|-", "cookies|-|skipped|-|-")) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var proposal = await JsonAsync(MealTurnRequest(browser, path,
            "I had 120 g of lantern stew, spiced bread and mystery dip, but skipped the cookies.", mode: "initial"));
        var alternate = proposal.GetProperty("suggestedPortions");
        var primary = proposal.GetProperty("preview");
        var after = alternate.GetProperty("preview");
        var stated = Row(primary, 0);
        Assert.Equal("chat_model", Text(stated.GetProperty("estimateBasis"), "source"));
        Assert.Equal(new(130_000, 12_000, 8_000, 5_500), Nutrients(stated, "nutrition"));
        Assert.Equal(stated.GetRawText(), Row(after, 0).GetRawText());
        Assert.True(Row(after, 2).GetProperty("included").GetBoolean());
        Assert.False(Nutrients(Row(after, 2), "nutrition").HasKnownValue());
        Assert.False(Row(after, 3).GetProperty("included").GetBoolean());
        foreach (var i in new[] { 2, 3 }) Assert.Equal(Row(primary, i).GetRawText(), Row(after, i).GetRawText());
        Assert.Equal(JsonValueKind.Null, after.GetProperty("totals").GetProperty("kcalMilli").ValueKind);
        site.Clock.Advance(TimeSpan.FromMinutes(16));
        await ProblemAsync(MealTurnRequest(browser, path, "Which town?", Source(alternate)), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        Assert.Equal(1, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }
}
