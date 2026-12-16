using System.Net;
using System.Text;
using System.Text.Json;
using NomNomCam.Api.Inference;
using NomNomCam.Core;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private static readonly DiaryItemInput MeasuredRice = new(true, new(180, "g"), FoodId: "fdc-168878", FoodVersion: 1);
    private static readonly NutritionFields Rice180 = new(234000, 50760, 4842, 504);

    [Fact]
    public async Task NutritionReviewChainsFromPhotoThroughAnUnmeasuredRanchCorrectionAndOnlyPatchSavesTheChosenServing()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider
        {
            Photo = (_, _, _) => Task.FromResult(PhotoOf(new PhotoComponent("White sipping sauce", "unknown", "plate",
                "component", new(1, "portion")))),
            Edit = (scope, _) => Task.FromResult(scope.Intent == "replaceFood"
                ? ReplacementOperation(scope.ItemId!, scope.ReplacementFood!) : PortionOperation(scope.ItemId!, scope.Portion!))
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with
        {
            Items = [MeasuredRice, new(false, new(1, "g"), Name: "Other dip")],
            Metadata = new("Synthetic meal", Description: "Keep these details.")
        });
        var path = PathFor(draft);
        var photo = await JsonAsync(Photo(browser, path, Encode(16, 16, SKEncodedImageFormat.Jpeg)));
        var photoPreview = photo.GetProperty("preview");
        var sauce = Row(photoPreview, 2);
        var id = Text(sauce, "id");
        var original = Review(await Calculate(Source(photo)));
        Assert.Equal("unmatched", original.Resolutions[2].Status);
        Assert.Empty(original.Resolutions[2].Candidates);
        Assert.Equal(1, original.UnresolvedCount);
        Assert.Equal(Rice180, original.KnownSubtotal);
        Assert.Null(original.Preview.Totals.KcalMilli);

        var correction = await JsonAsync(Chat(browser, path,
            new ChatInput(1, "The white sipping sauce is actually ranch.", SourceProposal: Source(photo))));
        var suggestion = correction.GetProperty("portionSuggestion");
        Assert.Equal(id, Text(suggestion, "itemId"));
        Assert.True(suggestion.GetProperty("canEstimatePortion").GetBoolean());
        var checkedCorrection = await Calculate(Source(correction));
        Assert.True(JsonElement.DeepEquals(suggestion, checkedCorrection.GetProperty("resolutions")[2]));
        Assert.True(JsonElement.DeepEquals(correction.GetProperty("preview"), checkedCorrection.GetProperty("preview")));
        var review = Review(checkedCorrection);
        var unresolved = review.Resolutions[2];
        Assert.Equal(("needsPortion", "fdc-173592"), (unresolved.Status, unresolved.SuggestedFoodId));
        Assert.Contains("Generic regular ranch", unresolved.Note);
        Assert.Equal(new Portion(1, "portion"), review.Preview.Items[2].Portion);
        Assert.Null(review.Preview.Items[2].Food);
        Assert.Equal(new NutritionFields(), review.Preview.Items[2].Nutrition);
        Assert.Null(review.Document);
        Assert.Null(review.ProposalToken);
        var regular = Assert.Single(unresolved.Candidates, candidate => candidate.Food.FoodId == "fdc-173592");
        Assert.Equal("Salad dressing, ranch dressing, regular", regular.Food.Name);
        Assert.Equal(1, regular.Food.Version);
        Assert.Equal(new Nutrition(430000, 5900, 1320, 44500), regular.Food.Per100Grams);
        Assert.Equal(new Portion(1, "tbsp"), regular.StandardPortion);
        Assert.Equal(new Nutrition(64500, 885, 198, 6675), regular.StandardNutrition);
        Assert.Equal(15000, Assert.Single(regular.Food.Servings, unit => unit.Unit == "tbsp").MilligramsPerUnit);
        Assert.EndsWith("/173592/nutrients", regular.Food.Source.Url);
        Assert.Equal(["fdc-173591", "fdc-173592", "fdc-173593"], unresolved.Candidates.Select(c => c.Food.FoodId).Order());
        var alternateOnly = Review(await Calculate(Source(correction), new(id, "fdc-173591", 1)));
        Assert.Equal("fdc-173591", alternateOnly.Resolutions[2].SuggestedFoodId);
        Assert.Null(alternateOnly.Document);
        Assert.Equal(Rice180, alternateOnly.KnownSubtotal);

        var estimated = await Calculate(Source(correction), new(id, "fdc-173592", 1, UseEstimatedPortion: true));
        CheckConsumed(estimated, "fdc-173592", 15000, new(64500, 885, 198, 6675), new(298500, 51645, 5040, 7179));
        var assumed = Review(estimated).Preview.Items[2];
        Assert.Equal(new Portion(1, "tbsp"), assumed.Portion);
        Assert.Equal(FieldOrigin.Estimated, assumed.Origins.Portion);
        Assert.Equal("catalog", assumed.Origins.KcalMilli.Kind);
        Assert.Null(assumed.EstimateBasis);
        Assert.Equal(2, fake.Generations);
        var chatMeasured = await JsonAsync(Chat(browser, path, new ChatInput(1, "Set this item to 2 tbsp.",
            new(SelectedItemId: id), Source(correction))));
        Assert.Equal("fdc-173592", Text(Row(chatMeasured.GetProperty("preview"), 2).GetProperty("food"), "foodId"));
        Assert.Equal(new NutritionFields(363000, 52530, 5238, 13854), Totals(chatMeasured.GetProperty("preview")));
        var staged = await Calculate(Source(correction), new(id, "fdc-173592", 1, new(2, "tbsp")));
        CheckConsumed(staged, "fdc-173592", 30000, new(129000, 1770, 396, 13350), new(363000, 52530, 5238, 13854));
        Assert.True(Review(staged).Preview.Items[2].Origins.Portion.Pinned);
        var revised = await Calculate(Source(estimated), new(id, "fdc-173592", 1, new(2, "tbsp")));
        Assert.True(JsonElement.DeepEquals(staged.GetProperty("preview"), revised.GetProperty("preview")));
        var checkedAgain = Review(await Calculate(Source(staged)));
        Assert.Null(checkedAgain.Document);
        Assert.Equal("known", checkedAgain.Resolutions[2].Status);
        Assert.Equal(3, checkedAgain.Resolutions[2].Candidates.Length);
        var fatFree = await Calculate(Source(staged), new(id, "fdc-173591", 1));
        CheckConsumed(fatFree, "fdc-173591", 28000, new(33320, 7420, 70, 538), new(267320, 58180, 4912, 1042));
        var reduced = await Calculate(Source(fatFree), new(id, "fdc-173593", 1, new(30, "g")));
        CheckConsumed(reduced, "fdc-173593", 30000, new(58800, 6390, 375, 3720), new(292800, 57150, 5217, 4224));
        Assert.Equal(3, fake.Generations);
        var next = await JsonAsync(Chat(browser, path, new ChatInput(1, "Set this item to 15 g.",
            new(SelectedItemId: id), Source(reduced))));
        Assert.Equal(new NutritionFields(263400, 53955, 5030, 2364), Totals(next.GetProperty("preview")));
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        var saved = await Apply(browser, path, reduced);
        Assert.Equal(reduced.GetProperty("preview").GetRawText(), saved.GetProperty("document").GetRawText());
        await AssertNoMeal(browser);

        Task<JsonElement> Calculate(ChatSourceProposal source, DraftNutritionChoiceV1? choice = null) =>
            JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/nutrition-review", choice is null
                ? new DraftNutritionReviewInputV1(1, source) : new DraftNutritionReviewInputV1(1, source, [choice])));

        void CheckConsumed(JsonElement reply, string foodId, long weight, NutritionFields rowNutrition, NutritionFields total)
        {
            var measured = Review(reply);
            Assert.Equal(1, measured.BaseRevision);
            Assert.Equal(0, measured.UnresolvedCount);
            Assert.Equal(total, measured.KnownSubtotal);
            Assert.Equal(total, measured.Preview.Totals);
            var row = measured.Preview.Items[2];
            Assert.Equal((id, foodId, weight, rowNutrition), (row.Id, row.Food!.FoodId, row.WeightMg, row.Nutrition));
            Assert.Equal(Text(sauce, "groupId"), row.GroupId);
            Assert.Equal(Text(sauce, "groupRole"), row.GroupRole);
            Assert.True(row.Included);
            Assert.Null(Source(reply).Document.Items[2].Id);
            foreach (var index in new[] { 0, 1 })
                Assert.Equal(Row(photoPreview, index).GetRawText(), Row(reply.GetProperty("preview"), index).GetRawText());
        }
    }

    [Fact]
    public async Task NutritionReviewEstimatesOnlyTheOfferedServingOnTheOwnedSignedReplacement()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider
        {
            Photo = (_, _, _) => Task.FromResult(PhotoOf(new PhotoComponent("White sauce", "unknown", "plate", "component", new(1, "portion")))),
            Meal = (_, _, _) => Task.FromResult(Meaning("replaceFood", "sauce", "ranch"))
        };
        using var app = site.StartWith(Services(fake), Config);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var draft = await CreateDraftAsync(alice, Lunch);
        var path = PathFor(draft);
        var other = PathFor(await CreateDraftAsync(bob, Lunch));
        var image = Encode(16, 16, SKEncodedImageFormat.Jpeg);
        var photo = await JsonAsync(Photo(alice, path, image));
        var edit = await JsonAsync(MealTurnRequest(alice, path, "That sauce is ranch.", Source(photo)));
        var row = Row(edit.GetProperty("preview"), 3);
        var id = Text(row, "id");
        Assert.Equal("ranch", Text(row, "name"));
        Assert.False(Nutrients(row, "nutrition").HasKnownValue());
        var offer = edit.GetProperty("portionSuggestion").Deserialize<DraftNutritionResolutionV1>(ProposalContracts.StrictJson)!;
        Assert.True(offer.CanEstimatePortion);
        Assert.Equal((id, "fdc-173592"), (offer.ItemId, offer.SuggestedFoodId));
        var choice = new DraftNutritionChoiceV1(id, "fdc-173592", 1, UseEstimatedPortion: true);
        var request = new DraftNutritionReviewInputV1(1, Source(edit), [choice]);
        var estimated = await JsonAsync(Post(request));
        var source = Source(estimated);
        var shown = estimated.GetProperty("preview");
        var ranch = Row(shown, 3);
        Assert.Equal(id, Text(ranch, "id"));
        Assert.Equal(64500, Nutrients(ranch, "nutrition").KcalMilli);
        Assert.Equal(FieldOrigin.Estimated, Review(estimated).Preview.Items[3].Origins.Portion);
        for (var i = 0; i < 3; ++i)
            Assert.Equal(Row(draft.GetProperty("document"), i).GetRawText(), Row(shown, i).GetRawText());
        Assert.NotEqual(Text(edit, "proposalToken"), source.ProposalToken);
        foreach (var bad in new[] { choice with { Portion = new(1, "tbsp") }, choice with { FoodId = "fdc-173591" },
            choice with { FoodVersion = 2 }, choice with { ItemId = Text(Row(shown, 2), "id") } })
            await ProblemAsync(Post(request with { Choices = [bad] }), HttpStatusCode.UnprocessableEntity, "invalid_nutrition_choice");
        foreach (var malformed in new object?[] { null, 1, "true", new { quantity = 1, unit = "tbsp" } })
            await ProblemAsync(Post(new { baseRevision = 1, sourceProposal = Source(edit), choices = new[] {
                new { itemId = id, foodId = "fdc-173592", foodVersion = 1, useEstimatedPortion = malformed } } }),
                HttpStatusCode.BadRequest, "invalid_request");
        foreach (var basis in new[] { Source(photo), source })
            await ProblemAsync(Post(request with { SourceProposal = basis }), HttpStatusCode.UnprocessableEntity, "invalid_nutrition_choice");
        await ProblemAsync(bob.SendAsync(HttpMethod.Post, other + "/nutrition-review", request),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        await ProblemAsync(Compare(alice, path, image, Source(photo), source), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        foreach (var mixed in new[] { source with { ProposalToken = Text(edit, "proposalToken") },
            Source(edit) with { ProposalToken = source.ProposalToken } })
        {
            await ProblemAsync(Post(request with { SourceProposal = mixed }), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
            await ProblemAsync(alice.SendAsync(HttpMethod.Patch, path, new { expectedRevision = 1, mixed.Document, mixed.ProposalToken }),
                HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        }
        Assert.Equal(draft.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get, path))).GetRawText());
        Assert.Equal(shown.GetRawText(), (await Apply(alice, path, estimated)).GetProperty("document").GetRawText());
        await ProblemAsync(Post(request), HttpStatusCode.Conflict, "draft_revision_conflict");
        Assert.Equal(2, fake.Generations);
        await AssertNoMeal(alice);
        await AssertNoMeal(bob);

        Task<HttpResponseMessage> Post(object body) => alice.SendAsync(HttpMethod.Post, path + "/nutrition-review", body);
    }

    [Fact]
    public async Task NutritionReviewUsesTheNamedPreparationAndOnlyProposesGenericIngredientsOrPreparedFoodsAtSupportedAmounts()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider
        {
            Photo = (_, _, _) => Task.FromResult(PhotoOf(
                new("Ranch", "salad dressing", "plate", "component", new(2, "tbsp")),
                new("Banana", "raw", "plate", "component", new(100, "g")),
                new("Cheese sandwich", "unknown", "plate", "component", new(100, "g")),
                new("Honey", "fried", "plate", "component", new(10, "g")))),
            Edit = (scope, _) => Task.FromResult(ReplacementOperation(scope.ItemId!, scope.ReplacementFood!))
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [new(true, new(30, "g"), Name: "White dipping sauce")] });
        var path = PathFor(draft);
        var photo = await JsonAsync(Photo(browser, path, Encode(16, 16, SKEncodedImageFormat.Jpeg)));
        var preview = photo.GetProperty("preview");
        Assert.Equal("fdc-173592", Text(Row(preview, 1).GetProperty("food"), "foodId"));
        Assert.Equal("fdc-173944", Text(Row(preview, 2).GetProperty("food"), "foodId"));
        Assert.Equal(new NutritionFields(89000, 22800, 1090, 330), Row(preview, 2).GetProperty("nutrition")
            .Deserialize<NutritionFields>(ProposalContracts.StrictJson));
        Assert.Equal("fdc-2705794", Text(Row(preview, 3).GetProperty("food"), "foodId"));
        Assert.Equal("fried", Text(Row(preview, 4), "preparation"));
        var reviewed = Review(await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/nutrition-review",
            new DraftNutritionReviewInputV1(1, Source(photo)))));
        Assert.Empty(reviewed.Resolutions[4].Candidates);
        Assert.Equal(2, reviewed.UnresolvedCount);
        foreach (var (replacement, expectedId, kcal) in new[]
        {
            ("ranch", "fdc-173592", 129000L), ("reduced fat ranch", "fdc-173593", 58800L),
            ("fat-free ranch dressing", "fdc-173591", 35700L)
        })
        {
            var response = await JsonAsync(Chat(browser, path, new ChatInput(1, $"Replace white dipping sauce with {replacement}.")));
            var corrected = Row(response.GetProperty("preview"), 0);
            Assert.False(response.TryGetProperty("portionSuggestion", out _));
            Assert.Equal(new Portion(30, "g"), corrected.GetProperty("portion").Deserialize<Portion>(ProposalContracts.StrictJson));
            Assert.Equal(expectedId, Text(corrected.GetProperty("food"), "foodId"));
            Assert.Equal(kcal, corrected.GetProperty("nutrition").GetProperty("kcalMilli").GetInt64());
        }
    }

    [Fact]
    public async Task NutritionReviewProtectsPinnedAndUnrelatedRowsAndSumsOnlyKnownIncludedFieldsWithoutAProvider()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        var log = new InferenceLog();
        using var app = site.StartWith(Services(fake, log: log));
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items =
        [
            new(true, new(30, "g"), Name: "Ranch"), new(true, new(50, "g"), Name: "Raw broccoli"),
            new(true, new(1, "tbsp"), Name: "Hummus"), new(true, new(1, "portion"), Name: "Honey", ManualPerUnit: new(0, null, null, null)),
            new(false, new(100, "g"), Name: "Ranch"), new(false, new(100, "g"), FoodId: "fdc-168878", FoodVersion: 1)
        ] });
        var path = PathFor(draft);
        var saved = draft.GetProperty("document");
        var first = Review(await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/nutrition-review", new { baseRevision = 1 }, request =>
        {
            request.Headers.Add(InferenceSelection.ProviderHeader, InferenceSelection.Id);
            request.Headers.Add(InferenceSelection.ModelHeader, "never-called");
        })));
        Assert.Equal(new NutritionFields(146000, 5090, 1806, 13535), first.KnownSubtotal);
        Assert.Equal(new NutritionFields(), first.Preview.Totals);
        Assert.Equal(2, first.UnresolvedCount);
        Assert.Equal(["known", "known", "chooseReference", "partial", "excluded", "excluded"], first.Resolutions.Select(r => r.Status));
        Assert.Null(first.Resolutions[2].SuggestedFoodId);
        Assert.Equal(["fdc-172454", "fdc-174289"], first.Resolutions[2].Candidates.Select(c => c.Food.FoodId).Order());
        Assert.Empty(first.Resolutions[3].Candidates);
        var chosen = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/nutrition-review", new
        {
            baseRevision = 1, choices = new[] { new DraftNutritionChoiceV1(Text(Row(saved, 2), "id"), "fdc-174289", 1) }
        }));
        foreach (var index in new[] { 0, 1, 3, 4, 5 })
            Assert.Equal(Row(saved, index).GetRawText(), Row(chosen.GetProperty("preview"), index).GetRawText());
        Assert.Equal(new NutritionFields(35550, 2250, 1167, 2670), Review(chosen).KnownSubtotal);
        Assert.Equal(3, Review(chosen).UnresolvedCount);
        var unknown = await CreateDraftAsync(browser, Lunch with { Items =
            [new(true, new(1, "portion"), Name: "Unidentified white sauce"), MeasuredRice with { Included = false }] });
        var none = Review(await JsonAsync(browser.SendAsync(HttpMethod.Post, PathFor(unknown) + "/nutrition-review", new { baseRevision = 1 })));
        Assert.Null(none.KnownSubtotal);
        Assert.Equal(1, none.UnresolvedCount);
        var partial = await CreateDraftAsync(browser, Lunch with { Items =
            [new(true, new(1, "portion"), Name: "Entered label", ManualPerUnit: new(null, 0, 1000, null))] });
        var sparse = Review(await JsonAsync(browser.SendAsync(HttpMethod.Post, PathFor(partial) + "/nutrition-review", new { baseRevision = 1 })));
        Assert.Equal(new NutritionFields(null, 0, 1000, null), sparse.KnownSubtotal);
        Assert.Equal(1, sparse.UnresolvedCount);
        Assert.Equal(0, fake.Qualifications);
        Assert.Equal(0, fake.Generations);
        Assert.Empty(log.Rows);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        var receipt = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/confirm", new { expectedRevision = 1 },
            request => request.Headers.Add("Idempotency-Key", "incomplete-source")));
        var meal = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/meals/" + Text(receipt, "mealId")));
        Assert.Equal(saved.GetRawText(), meal.GetProperty("document").GetRawText()); // Not the unapplied reference preview.
        Assert.Equal(new NutritionFields(0, null, null, null), Nutrients(saved, "knownSubtotal"));
    }

    [Fact]
    public async Task NutritionReviewRequiresOwnedFreshEvidenceAndRejectsUnofferedChoicesOrUnits()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var guest = IdentityTestSite.Browser(app);
        await guest.BootstrapAsync();
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var meal = Lunch with { Items =
        [
            new(true, new(30, "g"), Name: "Ranch"), MeasuredRice,
            new(true, new(1, "g"), Name: "Ranch", ManualPerUnit: new(0)), new(false, new(1, "tbsp"), Name: "Ranch"),
            new(true, new(1, "scoop"), Name: "Ranch"), new(false, new(1, "portion"), Name: "Ranch"),
            new(true, new(1, "portion"), Name: "Ranch", ManualPerUnit: new(0))
        ] };
        var draft = await CreateDraftAsync(alice, meal);
        var path = PathFor(draft) + "/nutrition-review";
        var bobsPath = PathFor(await CreateDraftAsync(bob, meal)) + "/nutrition-review";
        var plain = new { baseRevision = 1 };
        await ProblemAsync(Post(guest, plain), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(Post(bob, plain), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, path, plain, r => r.Headers.Remove("X-CSRF-Token")), HttpStatusCode.Forbidden, "invalid_csrf");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, path, plain, r =>
        {
            r.Headers.Remove("Origin");
            r.Headers.Add("Origin", "https://not-this-site.test");
        }), HttpStatusCode.Forbidden, "invalid_origin");
        await ProblemAsync(Post(alice, new { baseRevision = 2 }), HttpStatusCode.Conflict, "draft_revision_conflict");
        await ProblemAsync(Post(alice, new { baseRevision = 1, sourceProposal = (object?)null }), HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(Post(alice, new { baseRevision = 1, choices = Array.Empty<object>() }), HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(Post(alice, new { baseRevision = 1, total = 123 }), HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, path, null, r =>
            r.Content = new StringContent("""{"baseRevision":1,"baseRevision":1}""", Encoding.UTF8, "application/json")),
            HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, path, null, r =>
            r.Content = new StringContent(new string(' ', 256 * 1024 + 1), Encoding.UTF8, "application/json")),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        var source = Source(await JsonAsync(Post(alice, plain)));
        var editable = source.Document;
        var input = new DraftNutritionReviewInputV1(1, source);
        await ProblemAsync(bob.SendAsync(HttpMethod.Post, bobsPath, input), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        await ProblemAsync(Post(alice, input with { SourceProposal = source with { Document = editable with { Title = "Not signed" } } }),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        var id = Text(Row(draft.GetProperty("document"), 0), "id");
        var choice = new DraftNutritionChoiceV1(id, "fdc-173592", 1);
        foreach (var row in draft.GetProperty("document").GetProperty("items").EnumerateArray())
            await ProblemAsync(Post(alice, new { baseRevision = 1, choices = new[] {
                choice with { ItemId = Text(row, "id"), UseEstimatedPortion = true } } }),
                HttpStatusCode.UnprocessableEntity, "invalid_nutrition_choice");
        DraftNutritionChoiceV1[][] invalid =
        [
            [choice with { FoodId = "fdc-169065" }], [choice with { FoodId = "fdc-2500691" }], [choice with { FoodVersion = 2 }],
            [choice with { FoodId = "label-mila-classic-pork-xlb", Portion = new(1, "piece") }],
            [choice with { Portion = new(1, "tsp") }], [choice with { Portion = new(0, "tbsp") }],
            [choice with { Portion = new(1.0001m, "tbsp") }], [choice, choice], [choice with { ItemId = Guid.NewGuid().ToString("D") }],
            .. Enumerable.Range(1, 3).Select(i => new[] { choice with { ItemId = Text(Row(draft.GetProperty("document"), i), "id") } })
        ];
        foreach (var choices in invalid)
            await ProblemAsync(Post(alice, new { baseRevision = 1, choices }), HttpStatusCode.UnprocessableEntity, "invalid_nutrition_choice");
        site.Clock.Advance(TimeSpan.FromMinutes(16));
        await ProblemAsync(Post(alice, input), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        Assert.Equal(draft.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get, PathFor(draft)))).GetRawText());

        Task<HttpResponseMessage> Post(BrowserClient browser, object body) => browser.SendAsync(HttpMethod.Post, path, body);
    }

    private static DraftNutritionReviewV1 Review(JsonElement result) => result.Deserialize<DraftNutritionReviewV1>(ProposalContracts.StrictJson)!;

    private static string PhotoOf(params PhotoComponent[] foods) => JsonSerializer.Serialize(
        new PhotoProposalV1([new("Plate", foods)], [], []), ProposalContracts.StrictJson);
}
