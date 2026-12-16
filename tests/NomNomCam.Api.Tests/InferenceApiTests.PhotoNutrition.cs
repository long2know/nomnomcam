using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private const string MixedPlate = """
        {"groups":[{"label":"Chicken and sides","components":[
          {"name":"Chicken breast with mushrooms and asparagus","preparation":"cooked","placement":"plate","role":"component",
           "portion":{"quantity":150,"unit":"g"},"nutritionEstimate":{"low":[160,3,22,5],"high":[240,9,38,11]}},
          {"name":"Mashed potatoes","preparation":"cooked","placement":"plate","role":"component",
           "portion":{"quantity":120,"unit":"g"},"nutritionEstimate":{"low":[200,20,3,10],"high":[300,30,6,16]}},
          {"name":"Unidentified sauce","preparation":"unknown","placement":"plate","role":"component",
           "portion":{"quantity":30,"unit":"g"},"nutritionEstimate":null}
        ]}],"assumptions":[],"questions":["What was the sauce?"]}
        """;

    [Fact]
    public async Task PhotoContextSuggestsTwoDistinctCondimentsWithoutIdentifyingEveryPaleDip()
    {
        // A synthetic provider interpretation, not a test of visual recognition accuracy.
        var proposed = new PhotoProposalV1([
            new("Burger", [
                new("Burger patty and bun without spread", "grilled", "plate", "component", new(1, "piece")),
                new("Likely mayonnaise", "unknown", "plate", "component", new(1, "tbsp", new(0.5m, 2)),
                    new([60, 0, 0, 6], [110, 2, 1, 12]))]),
            new("Fries and dips", [
                new("French fries", "fried", "plate", "component", new(1, "portion")),
                new("Likely ranch dressing", "unknown", "plate", "component", new(2, "tbsp", new(1, 3))),
                new("Pale dip", "unknown", "plate", "component", new(1, "portion"), new([40, 0, 0, 3], [90, 2, 2, 8]))])
        ], ["The smooth spread on the burger suggests mayonnaise or aioli; assume one tablespoon.",
            "The speckled dip beside the fries could be ranch; assume two tablespoons."],
            ["What was the other pale dip?"]);
        using var site = new IdentityTestSite();
        var fake = new FakeProvider
        {
            Meal = (_, turn, _) => Task.FromResult(Meaning("rowNutrition", Assert.Single(turn.Rows).Label)),
            Edit = (scope, _) => Task.FromResult(scope.Portion is { } amount ? PortionOperation(scope.ItemId!, amount)
                : ReplacementOperation(scope.ItemId!, scope.ReplacementFood!))
        };
        var sdk = new CopilotSpy { Generate = (_, _, _) => Task.FromResult(JsonSerializer.Serialize(proposed, ProposalContracts.StrictJson)) };
        using var app = site.StartWith(HostedServices(fake, sdk, new CredentialsSpy()), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var photo = await JsonAsync(Photo(browser, path, Encode(16, 16, SKEncodedImageFormat.Jpeg), change: Select("photo-one")));
        var preview = photo.GetProperty("preview");
        var source = Source(photo);
        var rows = preview.GetProperty("items").EnumerateArray().ToArray();
        var mayo = rows[^4];
        var ranch = rows[^2];
        Assert.Equal("Likely mayonnaise", Text(mayo, "name"));
        Assert.Equal("Likely ranch dressing", Text(ranch, "name"));
        Assert.Equal(JsonValueKind.Null, ranch.GetProperty("food").ValueKind);
        Assert.Equal("estimated", Text(ranch.GetProperty("origins").GetProperty("name"), "kind"));
        Assert.Equal(proposed.Assumptions, photo.GetProperty("proposal").GetProperty("assumptions").Deserialize<string[]>());
        Assert.NotEqual(Text(mayo, "groupId"), Text(ranch, "groupId"));
        Assert.Equal(new NutritionFields(60000, 0, 0, 6000), Nutrients(mayo.GetProperty("nutritionEstimate"), "low"));
        Assert.Equal(new NutritionFields(110000, 2000, 1000, 12000), Nutrients(mayo.GetProperty("nutritionEstimate"), "high"));
        Assert.False(Nutrients(rows[^1], "nutrition").HasKnownValue()); // Colour alone supports neither identity nor macros.
        var review = Review(await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/nutrition-review", new DraftNutritionReviewInputV1(1, source))));
        Assert.Equal("fdc-173592", review.Resolutions[^2].SuggestedFoodId);
        Assert.Equal("chooseReference", review.Resolutions[^2].Status);
        Assert.Null(review.Preview.Items[^2].Food);

        var rough = await Ask(mayo);
        Assert.Contains("rough estimate", rough, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("Likely mayonnaise", rough);
        var comparison = await Ask(ranch);
        Assert.Contains("if", comparison, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("USDA", comparison);
        Assert.Contains("2 tbsp (30 g)", comparison);
        Assert.Contains("129 kcal", comparison);
        Assert.DoesNotContain("I can see", comparison);
        var target = new ChatContext(SelectedItemId: Text(ranch, "id"));
        var resized = await JsonAsync(Chat(browser, path, new ChatInput(1, "Set this item to 1 tbsp.", target, source)));
        var stillTentative = resized.GetProperty("preview").GetProperty("items").EnumerateArray().ToArray()[^2];
        Assert.Equal("Likely ranch dressing", Text(stillTentative, "name"));
        Assert.Equal(JsonValueKind.Null, stillTentative.GetProperty("food").ValueKind);
        Assert.Equal(new Portion(1, "tbsp"), stillTentative.GetProperty("portion").Deserialize<Portion>(ProposalContracts.StrictJson));
        var revised = await JsonAsync(Chat(browser, path, new ChatInput(1, "Replace this item with barbecue sauce.",
            target, source)));
        var changed = revised.GetProperty("preview").GetProperty("items").EnumerateArray().ToArray();
        Assert.Equal(Text(ranch, "id"), Text(changed[^2], "id"));
        Assert.Contains("barbecue", Text(changed[^2], "name"), StringComparison.OrdinalIgnoreCase);
        foreach (var i in Enumerable.Range(0, rows.Length).Where(i => i != rows.Length - 2))
            Assert.Equal(rows[i].GetRawText(), changed[i].GetRawText());
        Assert.Contains("\"Likely <food>\"", Assert.Single(sdk.Turns).Prompt.System);
        Assert.Equal(4, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);

        async Task<string> Ask(JsonElement row)
        {
            var answer = AssertAnswer(await JsonAsync(MealTurnRequest(browser, path, $"What nutrition is listed for {Text(row, "name")}?", source)));
            Assert.Equal(Text(row, "id"), Text(answer, "itemId"));
            return Text(answer, "message");
        }
    }

    [Theory]
    [InlineData("Peanut-free spread", "What was the spread?")]
    [InlineData("Likely mayonnaise", "The sauce is safe for anyone with egg allergies.")]
    public void PhotoAppearanceCannotEstablishAllergenSafety(string name, string note)
    {
        var photo = new PhotoProposalV1([new("Burger", [new(name, "unknown", "plate", "component", new(1, "tbsp"))])], [note], []);
        Assert.Equal(InferenceOutputStage.Semantic, Assert.Throws<InferenceFailure>(() =>
            PreviewPhoto(JsonSerializer.Serialize(photo, ProposalContracts.StrictJson))).OutputStage);
    }

    [Fact]
    public async Task RowNutritionAndExplanationShowProjectedBoundsWithoutInventingRangesForManualOrCatalogFields()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider
        {
            Photo = (_, _, _) => Task.FromResult(MixedPlate),
            Meal = (_, turn, _) => Task.FromResult(Meaning("rowNutrition", Assert.Single(turn.Rows).Label)),
            Interpret = (_, _) => Task.FromResult(Explanation(
                string.Concat(Enumerable.Repeat("Chicken preparation can affect the energy estimate. ", 6)), "r1", "chicken", "rowNutrition"))
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var photo = await JsonAsync(Photo(browser, path, Encode(16, 16, SKEncodedImageFormat.Jpeg)));
        const string question = "What are the macros for the chicken?";
        var chicken = AssertAnswer(await JsonAsync(MealTurnRequest(browser, path, question, Source(photo))));
        Assert.Equal(Text(Row(photo.GetProperty("preview"), 0), "id"), Text(chicken, "itemId"));
        var text = Text(chicken, "message");
        Assert.Contains("estimated 150 g", text);
        Assert.Contains("photo model", text);
        Assert.Contains("200 kcal (160–240 kcal)", text);
        Assert.Contains("6 g carbohydrate (3–9 g carbohydrate)", text);
        Assert.Contains("30 g protein (22–38 g protein)", text);
        Assert.Contains("8 g fat (5–11 g fat)", text);
        var potato = Text(AssertAnswer(await JsonAsync(MealTurnRequest(browser, path, "What about the potatoes?", Source(photo)))), "message");
        Assert.Contains("127.2 kcal", potato);
        Assert.Contains("Catalog reference: USDA", potato);
        Assert.DoesNotContain("photo model", potato);
        Assert.DoesNotContain("200–300", potato);

        var saved = (await Apply(browser, path, photo)).GetProperty("document").Deserialize<DiaryDocument>(ProposalContracts.StrictJson)!;
        var items = saved.Items.Select(ProposalPlanner.Editable).ToArray();
        items[0] = items[0] with { Included = false, Portion = new(75, "g"), ManualPerUnit = new(0), EstimateBasis = null };
        var corrected = await JsonAsync(browser.SendAsync(HttpMethod.Patch, path, new
        {
            expectedRevision = 2, document = ProposalPlanner.Document(saved, items)
        }));
        foreach (var reply in new[]
        {
            await JsonAsync(MealTurnRequest(browser, path, question, revision: 3)),
            await JsonAsync(Chat(browser, path, new ChatInput(3, question)))
        })
        {
            var mixed = Text(AssertAnswer(reply), "message");
            Assert.True(mixed.Length <= 600);
            Assert.Contains("0 kcal (manual)", mixed);
            Assert.DoesNotContain("160–240", mixed);
            Assert.DoesNotContain("80–120", mixed);
            Assert.Contains("15 g protein (11–19 g protein)", mixed);
            Assert.Contains("photo model", mixed);
            Assert.Contains("excluded from meal totals", mixed);
        }
        Assert.Equal(corrected.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task InitialPhotoComputesMixedPortionAndRepresentativePotatoesWithoutCountingAnUnknownSauce()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Photo = (_, _, _) => Task.FromResult(MixedPlate),
            Edit = (scope, _) => Task.FromResult(PortionOperation(scope.ItemId!, scope.Portion!)) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [MeasuredRice with { Included = false }] });
        var path = PathFor(draft);
        var image = Encode(16, 16, SKEncodedImageFormat.Jpeg);
        var reply = await JsonAsync(Photo(browser, path, image));
        Assert.Equal(1, fake.Generations);
        Assert.Equal("photo-proposal.v1", Text(reply, "schemaVersion"));
        var preview = reply.GetProperty("preview");
        var chicken = Row(preview, 1);
        var potato = Row(preview, 2);
        Assert.Equal(Row(draft.GetProperty("document"), 0).GetRawText(), Row(preview, 0).GetRawText());
        Assert.Equal(JsonValueKind.Null, chicken.GetProperty("food").ValueKind);
        Assert.Equal(new NutritionFields(200000, 6000, 30000, 8000), Nutrients(chicken, "nutrition"));
        Assert.Equal(new NutritionFields(160000, 3000, 22000, 5000), Nutrients(chicken.GetProperty("nutritionEstimate"), "low"));
        Assert.Equal(new NutritionFields(240000, 9000, 38000, 11000), Nutrients(chicken.GetProperty("nutritionEstimate"), "high"));
        Origins(chicken, "estimated");
        Assert.Equal("fdc-169768", Text(potato.GetProperty("food"), "foodId"));
        Assert.Equal(new NutritionFields(127200, 15960, 2364, 6012), Nutrients(potato, "nutrition"));
        Origins(potato, "catalog");
        Assert.Equal(new NutritionFields(), Nutrients(Row(preview, 3), "nutrition"));
        var issue = Assert.Single(reply.GetProperty("nutritionEstimateIssues").EnumerateArray());
        Assert.Equal((Text(Row(preview, 3), "id"), "unavailable"), (Text(issue, "itemId"), Text(issue, "status")));
        var published = reply.GetProperty("proposal");
        Assert.DoesNotContain("nutritionEstimateStatus", published.GetRawText());
        Assert.NotEmpty(new ProposalContracts().Read<PhotoProposalV1>(InferenceRoute.AnalyzePhoto, published.GetRawText()).Groups);
        Origins(Row(preview, 3), "unknown");
        Assert.Equal(new NutritionFields(), Totals(preview));
        var coverage = preview.GetProperty("nutritionCoverage");
        Assert.Equal(2, coverage.GetProperty("coveredCount").GetInt32());
        Assert.Equal("Unidentified sauce", Assert.Single(coverage.GetProperty("missingNames").EnumerateArray()).GetString());
        Assert.Equal(new NutritionFields(327200, 21960, 32364, 14012), Nutrients(coverage, "subtotal"));
        Assert.Equal(new NutritionFields(287200, 18960, 24364, 11012), Nutrients(coverage, "low"));
        Assert.Equal(new NutritionFields(367200, 24960, 40364, 17012), Nutrients(coverage, "high"));

        var repeat = await JsonAsync(Photo(browser, path, image));
        Assert.Equal(4, repeat.GetProperty("preview").GetProperty("items").GetArrayLength());
        var measured = await JsonAsync(Chat(browser, path, new ChatInput(1, "Set this item to 75 g.",
            new(SelectedItemId: Text(chicken, "id")), Source(reply))));
        var resized = Row(measured.GetProperty("preview"), 1);
        Assert.Equal(new NutritionFields(100000, 3000, 15000, 4000), Nutrients(resized, "nutrition"));
        Origins(resized, "estimated");
        Assert.Equal(3, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        var applied = await Apply(browser, path, measured);
        Assert.Equal(measured.GetProperty("preview").GetRawText(), applied.GetProperty("document").GetRawText());
        await AssertNoMeal(browser);

        var saved = applied.GetProperty("document").Deserialize<DiaryDocument>(ProposalContracts.StrictJson)!;
        var rows = saved.Items.Select(row => ProposalPlanner.Editable(row) with { EstimateBasis = null }).ToArray();
        rows[3] = rows[3] with { Included = false };
        var included = await JsonAsync(browser.SendAsync(HttpMethod.Patch, path, new
        {
            expectedRevision = 2, document = ProposalPlanner.Document(saved, rows)
        }));
        var complete = included.GetProperty("document");
        Assert.Equal(resized.GetRawText(), Row(complete, 1).GetRawText());
        Assert.Equal(new NutritionFields(227200, 18960, 17364, 10012), Totals(complete));
        Assert.Empty(complete.GetProperty("nutritionCoverage").GetProperty("missingNames").EnumerateArray());
        await AssertNoMeal(browser);
        var receipt = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/confirm", new { expectedRevision = 3 },
            request => request.Headers.Add("Idempotency-Key", "explicit-synthetic-log")));
        var meal = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/meals/" + Text(receipt, "mealId")));
        Assert.Equal(complete.GetRawText(), meal.GetProperty("document").GetRawText());
        Origins(Row(meal.GetProperty("document"), 1), "estimated");
    }

    [Fact]
    public async Task OnlyAnOwnedSignedPhotoCanIntroduceAnEstimateAndItIsNotAManualPinOnReplacement()
    {
        using var site = new IdentityTestSite();
        var plate = PhotoOf(new PhotoComponent("White herb sauce", "creamy", "plate", "component", new(30, "g"),
            new([20, 1, 0, 1], [70, 5, 2, 6])));
        var fake = new FakeProvider
        {
            Photo = (_, _, _) => Task.FromResult(plate),
            Edit = (scope, _) => Task.FromResult(ReplacementOperation(scope.ItemId!, scope.ReplacementFood!))
        };
        using var app = site.StartWith(Services(fake), Config);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var empty = Lunch with { Items = [] };
        var path = PathFor(await CreateDraftAsync(alice, empty));
        var bobsPath = PathFor(await CreateDraftAsync(bob, empty));
        var reply = await JsonAsync(Photo(alice, path, Encode(16, 16, SKEncodedImageFormat.Jpeg)));
        var source = Source(reply);
        var input = Assert.Single(source.Document.Items);
        var forged = input with { EstimateBasis = input.EstimateBasis! with { High = new(7_000_000, 10, 10, 10) } };
        var changed = source.Document with { Items = [forged] };
        await ProblemAsync(Patch(alice, path, 1, changed, source.ProposalToken), HttpStatusCode.UnprocessableEntity,
            "invalid_proposal_token");
        await ProblemAsync(Patch(bob, bobsPath, 1, source.Document, source.ProposalToken), HttpStatusCode.UnprocessableEntity,
            "invalid_proposal_token");
        var unsigned = await JsonAsync(Patch(bob, bobsPath, 1, changed, null));
        var notAnEstimate = Row(unsigned.GetProperty("document"), 0);
        Origins(notAnEstimate, "unknown");
        Assert.False(notAnEstimate.TryGetProperty("estimateBasis", out _));
        Assert.Equal(new NutritionFields(), Nutrients(notAnEstimate, "nutrition"));

        var applied = await Apply(alice, path, reply);
        var original = applied.GetProperty("document").Deserialize<DiaryDocument>(ProposalContracts.StrictJson)!;
        var herb = Assert.Single(original.Items);
        Assert.False(herb.ManualPerUnit!.HasKnownValue());
        Assert.Equal(new NutritionFields(45000, 3000, 1000, 3500), herb.Nutrition);
        await ProblemAsync(Patch(alice, path, 2, source.Document, source.ProposalToken), HttpStatusCode.UnprocessableEntity,
            "invalid_proposal_token");
        var correction = await JsonAsync(Chat(alice, path, new ChatInput(2, "Replace this item with ranch.", new(SelectedItemId: herb.Id))));
        var ranch = Row(correction.GetProperty("preview"), 0);
        Assert.Equal(herb.Id, Text(ranch, "id"));
        Assert.Equal("fdc-173592", Text(ranch.GetProperty("food"), "foodId"));
        Assert.Equal(new NutritionFields(129000, 1770, 396, 13350), Nutrients(ranch, "nutrition"));
        Assert.False(ranch.TryGetProperty("nutritionEstimate", out _));
        Origins(ranch, "catalog");
        var entered = input with { Id = herb.Id, EstimateBasis = forged.EstimateBasis, ManualPerUnit = new(KcalMilli: 0) };
        var overrideReply = await JsonAsync(Patch(alice, path, 2, source.Document with { Items = [entered] }, null));
        var overridden = Row(overrideReply.GetProperty("document"), 0);
        Assert.Equal(new NutritionFields(0, 3000, 1000, 3500), Nutrients(overridden, "nutrition"));
        Assert.True(overridden.GetProperty("origins").GetProperty("kcalMilli").GetProperty("pinned").GetBoolean());
        Assert.Equal("estimated", Text(overridden.GetProperty("origins").GetProperty("fatMg"), "kind"));
        Assert.Equal(0, overridden.GetProperty("nutritionEstimate").GetProperty("high").GetProperty("kcalMilli").GetInt64());
        await AssertNoMeal(alice);
        await AssertNoMeal(bob);

        static Task<HttpResponseMessage> Patch(BrowserClient browser, string path, int revision, DiaryDocumentInput document,
            string? token) => browser.SendAsync(HttpMethod.Patch, path, new { expectedRevision = revision, document, proposalToken = token });
    }

    [Theory]
    [InlineData("""{"low":[210,2,20,3],"high":[140,5,30,7]}""")]
    [InlineData("""{"low":[10,1,1,0],"high":[9000,2,2,1]}""")]
    [InlineData("""{"low":[0,0,20,50],"high":[10,1,30,55]}""")]
    [InlineData("""{"low":[0,1,-1,0],"high":[10,2,1,0]}""")]
    [InlineData("""{"low":[-1,2],"high":"untrusted-provider-note"}""")]
    [InlineData("""{"low":[0,0,0,0],"high":[0,0,0,0],"total":200}""")]
    public void MalformedOrImplausibleBoundsCannotDiscardTheRestOfThePlate(string bad)
    {
        var root = JsonNode.Parse(MixedPlate)!;
        root["groups"]![0]!["components"]![0]!["nutritionEstimate"] = JsonNode.Parse(bad);
        var (proposal, preview) = PreviewPhoto(root.ToJsonString());
        var discarded = proposal.Groups[0].Components[0];
        Assert.Equal("invalid", discarded.NutritionEstimateStatus);
        Assert.Null(discarded.NutritionEstimate);
        Assert.Null(preview.Items[0].Nutrition.KcalMilli);
        Assert.Equal("fdc-169768", preview.Items[1].Food?.FoodId);
        Assert.Equal(1, preview.NutritionCoverage.CoveredCount);
        Assert.Equal(new[] { "Chicken breast with mushrooms and asparagus", "Unidentified sauce" }, preview.NutritionCoverage.MissingNames);
        root["totals"] = JsonNode.Parse("""{"kcal":500}""");
        Assert.Equal(InferenceOutputStage.Schema, Assert.Throws<InferenceFailure>(() => PreviewPhoto(root.ToJsonString())).OutputStage);
    }

    [Fact]
    public void UnidentifiedSauceAndNoncountingAlternativesDoNotTurnARealZeroIntoMissingData()
    {
        var zero = new PhotoNutrientBounds([0, 0, 0, 0], [0, 0, 0, 0]);
        var other = new PhotoNutrientBounds([30, 2, 1, 1], [60, 5, 3, 4]);
        var (proposal, preview) = PreviewPhoto(PhotoOf(
            new("Whole meal", "unknown", "plate", "whole", new(1, "portion"), other),
            new("Herbal iced infusion", "unsweetened", "plate", "component", new(1, "portion"), zero),
            new("Sauce", "unknown", "plate", "component", new(30, "g"), other),
            new("Snack mix", "unknown", "background", "component", new(1, "portion"), other)));
        Assert.Equal("unavailable", proposal.Groups[0].Components[2].NutritionEstimateStatus);
        Assert.Null(preview.Items[2].Nutrition.KcalMilli);
        Assert.False(preview.Items[0].Included);
        Assert.False(preview.Items[3].Included);
        Assert.Equal(new NutritionFields(0, 0, 0, 0), preview.Items[1].Nutrition);
        Assert.Equal(FieldOrigin.Estimated, preview.Items[1].Origins.FatMg);
        Assert.Equal(1, preview.NutritionCoverage.CoveredCount);
        Assert.Equal(0, preview.NutritionCoverage.Subtotal?.KcalMilli);
        Assert.Equal(0, preview.NutritionCoverage.High?.FatMg);
        Assert.Equal("Sauce", Assert.Single(preview.NutritionCoverage.MissingNames));
        var unknownOnly = DiaryEditor.Save(ProposalPlanner.Document(preview,
            [ProposalPlanner.Editable(preview.Items[2])]), preview.EntryTimeZone, preview);
        Assert.Null(unknownOnly.NutritionCoverage.Subtotal);
        Assert.Null(unknownOnly.NutritionCoverage.Low);
        Assert.Null(unknownOnly.NutritionCoverage.High);
    }

    [Fact]
    public void SameRowEditsProjectFromOriginalPortionButIdentityAndIncompatibleUnitChangesDropTheEstimate()
    {
        var (_, doc) = PreviewPhoto(PhotoOf(new PhotoComponent("Savory vegetable stew", "simmered", "plate", "component",
            new(1, "cup"), new([100, 8, 3, 2], [180, 16, 7, 6]))));
        var original = Assert.Single(doc.Items);
        var input = ProposalPlanner.Editable(original) with { EstimateBasis = null };
        var spoon = Edit(input with { Portion = new(2, "tbsp") });
        Assert.Equal(new NutritionFields(17500, 1500, 625, 500), spoon.Nutrition);
        Assert.Equal(new NomNomCam.Core.Nutrition(12500, 1000, 375, 250), spoon.NutritionEstimate!.Low);
        Assert.Equal(original.EstimateBasis, spoon.EstimateBasis);
        var tiny = DiaryEditor.Save(ProposalPlanner.Document(doc, [input with { Portion = new(0.001m, "tsp") }]),
            doc.EntryTimeZone, doc);
        Assert.Equal(original.Nutrition, Assert.Single(DiaryEditor.Save(ProposalPlanner.Document(tiny, [input]),
            tiny.EntryTimeZone, tiny).Items).Nutrition);
        foreach (var changed in new[] { input with { Name = "Another stew" }, input with { Preparation = "fried" },
            input with { Portion = new(100, "g") } })
        {
            var cleared = Edit(changed);
            Assert.Null(cleared.EstimateBasis);
            Assert.Equal(new NutritionFields(), cleared.Nutrition);
        }
        DiaryItem Edit(DiaryItemInput item) =>
            Assert.Single(DiaryEditor.Save(ProposalPlanner.Document(doc, [item]), doc.EntryTimeZone, doc).Items);
    }

    [Theory]
    [InlineData("Plain cooked mashed potatoes", "unknown", true)]
    [InlineData("Potatoes", "boiled and mashed", true)]
    [InlineData("Mashed potatoes", "ready-to-eat", true)]
    [InlineData("Instant dry potato flakes", "mashed", false)]
    [InlineData("Mashed potatoes", "fried", false)]
    [InlineData("Mashed potatoes", "restaurant side", false)]
    [InlineData("Sweet mashed potatoes", "cooked", false)]
    public void GenericMashMatchesOnlyTheReadyToEatFood(string name, string prep, bool representative)
    {
        var (_, doc) = PreviewPhoto(PhotoOf(new PhotoComponent(name, prep, "plate", "component", new(1, "cup"))));
        var row = Assert.Single(doc.Items);
        Assert.Equal(representative, row.Food?.FoodId == "fdc-169768");
        if (representative)
        {
            Assert.Equal(229000L, row.WeightMg);
            Assert.Equal(new NutritionFields(242740, 30457, 4511, 11473), row.Nutrition);
        }
    }

    private static (PhotoProposalV1 Proposal, DiaryDocument Preview) PreviewPhoto(string json)
    {
        var proposal = new ProposalContracts().Read<PhotoProposalV1>(InferenceRoute.AnalyzePhoto, json);
        var prior = DiaryEditor.Save(Lunch with { Items = [] }, "Etc/UTC");
        var plan = ProposalPlanner.Photo(prior, proposal);
        return (proposal, ProposalProof.Author(plan.Document!, prior, prior, plan.Estimates).Preview);
    }

    private static NutritionFields Nutrients(JsonElement row, string property) =>
        row.GetProperty(property).Deserialize<NutritionFields>(ProposalContracts.StrictJson)!;

    private static void Origins(JsonElement item, string kind)
    {
        foreach (var field in new[] { "kcalMilli", "carbsMg", "proteinMg", "fatMg" })
        {
            var origin = item.GetProperty("origins").GetProperty(field);
            Assert.Equal(kind, Text(origin, "kind"));
            Assert.False(origin.GetProperty("pinned").GetBoolean());
        }
    }
}
