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
    private const string MoveAndHalve = "Actually, it was the Renton location, and I only ate half the fries.";
    private static string PlaceAndPortion(string locality, string portionClause) =>
        JsonSerializer.Serialize(new { kind = "mealContext", context = new { locality }, portionClause });

    [Theory]
    [InlineData(MoveAndHalve, "I only ate half the fries", 80)]
    [InlineData("I had 65 grams of steak fries; it was in Renton, not Kent.", "65 grams of steak fries", 65)]
    public async Task MealChatCombinesOneVerifiedPlaceAndOneIndependentlyGroundedPhotoPortion(string message, string clause, int grams)
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Photo = (_, _, _) => Task.FromResult(JsonSerializer.Serialize(new PhotoProposalV1(
            [new("Side", [new("Steak fries", "House seasoned", "plate", "component", new(160, "g"),
                new([160, 20, 2, 5], [320, 40, 4, 10]))])], [], []), ProposalContracts.StrictJson)) };
        var sdk = new CopilotSpy { Generate = (selection, prompt, _) =>
        {
            Assert.Equal(new("chat-text", "low", "personal"), selection);
            Assert.True(prompt.Image.IsEmpty);
            Assert.Contains("portionClause", prompt.AdditionalSchema);
            using var format = JsonDocument.Parse(prompt.AdditionalSchema!);
            Assert.Equal("MealContextPortionV1", Text(format.RootElement, "title"));
            Assert.Equal(120, prompt.MaxTokens);
            using var payload = JsonDocument.Parse(prompt.User);
            Assert.Equal(message, Text(payload.RootElement, "message"));
            Assert.Equal("r1", Text(Assert.Single(payload.RootElement.GetProperty("rows").EnumerateArray()), "handle"));
            Assert.DoesNotContain("osm:", prompt.User);
            return Task.FromResult(PlaceAndPortion("Renton", clause));
        } };
        using var app = site.StartWith(HostedServices(fake, sdk, new CredentialsSpy()), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var lunch = Lunch with { Items = [
            new(true, new(1, "piece"), Name: "Burger", ManualPerUnit: new(410000, 30000, 22000, 20000)),
            new(true, new(1, "tbsp"), FoodId: "fdc-173592", FoodVersion: 1)], Metadata = new("Lunch", "Red Robin", "Keep notes", "Kent WA") };
        var saved = await CreateDraftAsync(browser, lunch);
        var path = PathFor(saved);
        var photo = await JsonAsync(Photo(browser, path, Encode(12, 12, SKEncodedImageFormat.Jpeg)));
        var selected = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/venue",
            new { baseRevision = 1, sourceProposal = Source(photo), placeId = KentVenueId }));
        var before = selected.GetProperty("preview");
        Assert.Equal(KentVenueId, Source(selected).Document.Metadata!.Venue!.PlaceId);
        var reply = await JsonAsync(MealTurnRequest(browser, path, message, Source(selected), headers: request =>
        {
            Select("chat-text", "low")(request);
            request.Headers.Add(InferenceSelection.SourceHeader, InferenceSelection.Personal);
        }));
        var change = reply.GetProperty("proposal");
        Assert.Equal("mealContext", Text(change, "kind"));
        var review = change.GetProperty("portionReview");
        Assert.Equal("changed", Text(review, "status"));
        Assert.Equal(Text(Row(before, 2), "id"), Text(review, "itemId"));
        Assert.Equal(new(grams, "g"), review.GetProperty("portion").Deserialize<Portion>(ProposalContracts.StrictJson));
        var after = reply.GetProperty("preview");
        foreach (var i in new[] { 0, 1 }) Assert.Equal(Row(before, i).GetRawText(), Row(after, i).GetRawText());
        foreach (var field in new[] { "title", "eatenAtUtc", "diaryDate", "entryTimeZone", "assumptions", "questions" })
            Assert.Equal(before.GetProperty(field).GetRawText(), after.GetProperty(field).GetRawText());
        foreach (var field in new[] { "id", "name", "food", "included", "groupId", "groupRole", "estimateBasis" })
            Assert.Equal(Row(before, 2).GetProperty(field).GetRawText(), Row(after, 2).GetProperty(field).GetRawText());
        Assert.Equal(grams, Row(after, 2).GetProperty("portion").GetProperty("quantity").GetDecimal());
        Assert.Equal(new("Lunch", "Red Robin", "Keep notes", "Renton"), Source(reply).Document.Metadata);
        Assert.Equal(grams * 1500L, Nutrients(Row(after, 2), "nutrition").KcalMilli);
        Assert.Single(sdk.Turns);
        Assert.Equal(1, fake.Generations);
        Assert.Equal(saved.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        var altered = Source(reply).Document.Items.ToArray();
        altered[2] = altered[2] with { Portion = new(81, "g") };
        await ProblemAsync(MealTurnRequest(browser, path, "Which town?", Source(reply) with { Document = Source(reply).Document with { Items = altered } }),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        Assert.Equal(after.GetRawText(), (await Apply(browser, path, reply)).GetProperty("document").GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task MealChatKeepsTheUnknownPortionAndTheNewPlaceWhileAMeasuredFollowupResolvesIt()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Meal = (route, turn, _) => Task.FromResult(route == InferenceRoute.DescribeMeal ? ParsedLunch :
            PlaceAndPortion(turn.Message.Contains("Renton") ? "Renton" : "Kent", "half the fries")) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var saved = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(saved);
        var original = await JsonAsync(MealTurnRequest(browser, path, Narrative, mode: "initial"));
        var partial = await JsonAsync(MealTurnRequest(browser, path, "Actually Renton, and half the fries.", Source(original)));
        var review = partial.GetProperty("proposal").GetProperty("portionReview");
        Assert.Equal("needsPortion", Text(review, "status"));
        var question = review.GetProperty("question");
        Assert.Equal("need_portion", Text(question, "code"));
        var friesId = Text(Row(original.GetProperty("preview"), 1), "id");
        Assert.Equal(friesId, Text(review, "itemId"));
        Assert.Equal(friesId, Text(question, "itemId"));
        Assert.Equal(JsonValueKind.Null, question.GetProperty("suggestedPortion").ValueKind);
        Assert.Contains("g", question.GetProperty("units").EnumerateArray().Select(v => v.GetString()));
        Assert.Equal(original.GetProperty("preview").GetProperty("items").GetRawText(), partial.GetProperty("preview").GetProperty("items").GetRawText());
        Assert.Equal("Renton", Source(partial).Document.Metadata!.Locality);
        var measured = await JsonAsync(Chat(browser, path, new ChatInput(1, "100", new("setPortion", friesId, new(100, "g")), Source(partial))));
        Assert.Equal("Renton", Source(measured).Document.Metadata!.Locality);
        var resized = await JsonAsync(MealTurnRequest(browser, path, "Actually Kent, and half the fries.", Source(measured)));
        var newSource = Source(resized);
        Assert.Equal("Kent", newSource.Document.Metadata!.Locality);
        Assert.Equal(new(50, "g"), newSource.Document.Items[1].Portion);
        foreach (var i in new[] { 0, 2 })
            Assert.Equal(Row(original.GetProperty("preview"), i).GetRawText(), Row(resized.GetProperty("preview"), i).GetRawText());
        Assert.Equal(saved.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        Assert.Equal(4, fake.Generations);
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task MealChatDoesNotSignPartialEditsForAnAmbiguousNegatedOrContradictoryCompound()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Meal = (_, _, _) => Task.FromResult("""{"kind":"mealContext","context":{"locality":"Renton"}}""") };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var saved = await CreateDraftAsync(browser, Lunch with { Items = [
            new(true, new(160, "g"), Name: "Steak fries"), new(true, new(110, "g"), Name: "Sweet potato fries"),
            new(true, new(1, "tbsp"), Name: "Ranch")], Metadata = new(Locality: "Kent") });
        var path = PathFor(saved);
        foreach (var message in new[] { "Renton location, and half the fries.", "Actually Renton, and not half the steak fries.",
            "Renton location, and half the steak fries and a tablespoon of ranch.", "It was Renton or Bellevue, and half the steak fries.",
            "It was Renton, and 80 g or 90 g of the steak fries.", "Actually Renton, but I didn't touch the ranch." })
        {
            var reply = await JsonAsync(MealTurnRequest(browser, path, message));
            Assert.Equal("clarification", Text(reply, "decision"));
            Assert.Equal(JsonValueKind.Null, reply.GetProperty("proposalToken").ValueKind);
        }
        Assert.Equal(saved.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        Assert.Equal(6, fake.Generations);
        await AssertNoMeal(browser);
    }

    [LoopbackDialogueFact]
    public Task MealChatLoopbackReviewsOneFictionalPlaceAndPortionInOneTurn() =>
        QualifyContextPortion(MoveAndHalve, "Steak fries", 160, "Renton");

    private const string VariedContextPortion = "We were actually at the Auburn location; I ate half the onion rings.";
    [LoopbackDialogueFact]
    public Task MealChatCompactContextQualifiesOneVariedKnownRowOnLoopback() =>
        QualifyContextPortion(VariedContextPortion, "Onion rings", 120, "Auburn");

    private static async Task QualifyContextPortion(string message, string food, int grams, string locality)
    {
        using var site = new IdentityTestSite();
        using var relay = new FictionalMealRelay(message);
        using var app = LoopbackMealApp(site, relay);
        using var browser = LoopbackMealBrowser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var saved = await CreateDraftAsync(browser, Lunch with { Items = [
            new(true, new(1, "piece"), Name: "Burger"), new(true, new(grams, "g"), Name: food),
            new(true, new(1, "tbsp"), FoodId: "fdc-173592", FoodVersion: 1)], Metadata = new(RestaurantName: "Fixture Cafe", Locality: "Kent") });
        var path = PathFor(saved);
        var reply = await JsonAsync(MealTurnRequest(browser, path, message));
        Assert.Equal(1, relay.Calls);
        Assert.Equal("proposal", Text(reply, "decision"));
        Assert.Equal("changed", Text(reply.GetProperty("proposal").GetProperty("portionReview"), "status"));
        Assert.Equal(locality, Source(reply).Document.Metadata!.Locality);
        Assert.Equal(new(grams / 2, "g"), Source(reply).Document.Items[1].Portion);
        foreach (var i in new[] { 0, 2 })
            Assert.Equal(Row(saved.GetProperty("document"), i).GetRawText(), Row(reply.GetProperty("preview"), i).GetRawText());
        Assert.Equal(saved.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        Console.WriteLine($"Authored compound: {locality} and {grams} g to {grams / 2} g on one signed preview; neighbors unchanged, no writes.");
    }
}
