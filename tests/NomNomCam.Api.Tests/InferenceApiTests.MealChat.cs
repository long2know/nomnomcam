using System.Diagnostics;
using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private const string Narrative = "Lunch was a burger, steak fries and ranch dressing from Red Robin in Kent WA. Can you estimate it?";
    private const string ParsedLunch = """
        {"foods":["burger|-|item|400,25,18,16|840,70,50,53","steak fries|-|side|200,25,2,7|410,60,8,22",
          "ranch dressing|-|dip|40,0,0,3|180,5,2,19"],"dish":"","restaurant":"Red Robin","locality":"Kent WA"}
        """;
    private static string RowsOutput(params string[] foods) => JsonSerializer.Serialize(new { foods, dish = "", restaurant = "", locality = "" });
    private static Task<HttpResponseMessage> MealTurnRequest(BrowserClient browser, string path, string message,
        ChatSourceProposal? source = null, string mode = "conversation", int revision = 1, Action<HttpRequestMessage>? headers = null) =>
        browser.SendAsync(HttpMethod.Post, path + "/meal-chat", new MealChatInput(mode, revision, message, source), headers);

    [Theory]
    [InlineData(false, "rowNutrition")]
    [InlineData(true, "rowNutrition")]
    [InlineData(false, "explain")]
    [InlineData(true, "explainWithFact")]
    [InlineData(false, "missingReferences")]
    public async Task MealChatAnswersAMissingRanchLookupFromTheSignedRowsReferenceServing(bool hosted, string meaning)
    {
        const string question = "You can’t find nutrition info for ranch dressing?? That doesn’t seem right";
        const string prose = "Ranch nutrition is unavailable because the recipe may vary.";
        string Interpret(MealTurn turn)
        {
            Assert.Equal(question, turn.Message);
            var row = Assert.Single(turn.Rows);
            Assert.Equal("ranch dressing", row.Label);
            return meaning switch
            {
                "rowNutrition" => Meaning(meaning, row.Label, handle: row.Handle),
                "missingReferences" => Meaning(meaning, "", handle: ""),
                "explainWithFact" => Explanation(prose, row.Handle, row.Label, "rowNutrition"),
                _ => Explanation(prose)
            };
        }
        using var site = new IdentityTestSite();
        var local = new FakeProvider
        {
            Meal = (route, turn, _) => Task.FromResult(route == InferenceRoute.DescribeMeal ? ParsedLunch : Interpret(turn))
        };
        var sdk = new CopilotSpy
        {
            Generate = (_, prompt, _) => Task.FromResult(Interpret(JsonSerializer.Deserialize<MealTurn>(prompt.User, ProposalContracts.StrictJson)!))
        };
        using var app = site.StartWith(HostedServices(local, sdk, new CredentialsSpy()), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var initial = await JsonAsync(MealTurnRequest(browser, path, Narrative, mode: "initial"));
        var source = Source(initial);
        var ranch = Row(initial.GetProperty("preview"), 2);
        Assert.Equal("Red Robin", source.Document.Metadata!.RestaurantName);
        Assert.Equal("unspecified", Text(ranch.GetProperty("portion"), "unit"));
        Assert.False(Nutrients(ranch, "nutrition").HasKnownValue());
        void SelectHosted(HttpRequestMessage request)
        {
            request.Headers.Add(InferenceSelection.SourceHeader, InferenceSelection.Personal);
            Select("chat-text")(request);
        }
        var answer = AssertAnswer(await JsonAsync(MealTurnRequest(browser, path, question, source, headers: hosted ? SelectHosted : null)));
        Assert.Equal(Text(ranch, "id"), Text(answer, "itemId"));
        var message = Text(answer, "message");
        Assert.Contains("1 tbsp (15 g)", message);
        Assert.Contains("64.5 kcal, 0.885 g carbohydrate, 0.198 g protein, 6.675 g fat", message);
        foreach (var fact in new[] { "USDA", "generic", "regular", "reference serving", "not verified", "totals" })
            Assert.Contains(fact, message, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(prose, message);
        Assert.Equal(hosted ? 1 : 2, local.Generations);
        Assert.Equal(hosted ? 1 : 0, sdk.Turns.Count);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task MealChatUsesTheListedPortionAndPreparationButNotAmbiguousReferencesOrPinnedFields()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider
        {
            Meal = (_, turn, _) =>
            {
                var row = Assert.Single(turn.Rows);
                return Task.FromResult(Meaning("rowNutrition", row.Label, handle: row.Handle));
            }
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with
        {
            Items = [
                new(true, new(2, "tbsp"), Name: "Ranch dressing", Preparation: "fat-free"),
                new(false, new(3, "scoops"), Name: "Mashed potatoes"),
                new(true, new(1, "tbsp"), Name: "Hummus"),
                new(true, new(20, "g"), Name: "Honey", Preparation: "fried"),
                new(true, new(1, "g"), Name: "Raw broccoli", ManualPerUnit: new(null, 0, null, null)),
                new(true, new(2, "tbsp"), Name: "Fat free ranch dip", Preparation: "regular")
            ]
        });
        var path = PathFor(draft);
        var measured = await Ask(0);
        Assert.Contains("fat-free", measured);
        Assert.Contains("2 tbsp (28 g)", measured);
        Assert.Contains("33.32 kcal, 7.42 g carbohydrate, 0.07 g protein, 0.538 g fat", measured);
        Assert.DoesNotContain("assuming", measured, StringComparison.OrdinalIgnoreCase);
        var askedAmount = await Ask(0, "What nutrition would 1 tbsp of Ranch dressing have?");
        Assert.Contains("requested 1 tbsp (14 g)", askedAmount);
        Assert.Contains("16.66 kcal", askedAmount);
        Assert.Contains("reference serving", await Ask(0, "What about 2 scoops of Ranch dressing?"));
        Assert.Contains("listed 2 tbsp (28 g)", await Ask(0, "What about Ranch dressing alongside 1 tbsp of relish?"));
        var comparison = await Ask(1);
        Assert.Contains("reference serving", comparison);
        Assert.Contains("1 cup (229 g)", comparison);
        Assert.Contains("242.74 kcal, 30.457 g carbohydrate, 4.511 g protein, 11.473 g fat", comparison);
        Assert.Contains("excluded from meal totals", comparison);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        foreach (var index in new[] { 2, 3, 5 })
        {
            var unknown = await Ask(index);
            Assert.Contains("nutrition review", unknown);
            Assert.DoesNotContain("kcal", unknown);
        }
        var partial = await Ask(4);
        Assert.Contains("draft records 0 g carbohydrate", partial);
        Assert.Contains("Manual nutrition", partial);
        Assert.DoesNotContain("estimate", partial, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("Other values are unknown", partial);
        Assert.DoesNotContain("kcal", partial);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);

        async Task<string> Ask(int index, string? question = null)
        {
            var row = Row(draft.GetProperty("document"), index);
            var answer = AssertAnswer(await JsonAsync(MealTurnRequest(browser, path, question ?? $"What are the macros for {Text(row, "name")}?")));
            Assert.Equal(Text(row, "id"), Text(answer, "itemId"));
            return Text(answer, "message");
        }
    }

    [Fact]
    public async Task MealChatTurnsOneNarrativeIntoThreeAdvisoryFoodsAndKeepsTheExactPreviewUnlogged()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        var turns = new List<string>();
        fake.Meal = (route, turn, _) =>
        {
            turns.Add(turn.Message);
            if (route == InferenceRoute.DescribeMeal)
            {
                Assert.Equal(Narrative, turn.Message);
                Assert.Empty(turn.Rows);
                return Task.FromResult(ParsedLunch);
            }
            return Task.FromResult(turn.Message switch
            {
                "Actually the Renton location; only half the fries." or "I meant Renton, not Kent." =>
                    """{"kind":"mealContext","context":{"locality":"Renton"}}""",
                "What foods are in this?" => """{"kind":"mealContents","row":"","targetText":"","valueText":""}""",
                "Which town did I say?" => """{"kind":"contextFact","field":"locality"}""",
                "Just half the fries." => """{"kind":"setPortion","row":"r1","targetText":"fries","valueText":"half"}""",
                _ => throw new InvalidOperationException()
            });
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var result = await JsonAsync(MealTurnRequest(browser, path, Narrative, mode: "initial"));
        Assert.Equal("meal-intake.v1", Text(result, "schemaVersion"));
        Assert.False(result.TryGetProperty("hosted", out _));
        var change = result.GetProperty("proposal");
        Assert.Equal("initialItems", Text(change, "kind"));
        var foods = change.GetProperty("foods").EnumerateArray().ToArray();
        Assert.Equal(new[] { "burger", "steak fries", "ranch dressing" }, foods.Select(f => Text(f, "name")));
        foreach (var food in foods)
        {
            var rough = food.GetProperty("roughEstimate");
            Assert.Equal("chat_model", Text(rough, "source"));
            Assert.StartsWith("If eaten as", Text(rough, "portionAssumption"));
            Assert.Equal(4, rough.GetProperty("low").GetArrayLength());
            Assert.Equal(4, rough.GetProperty("high").GetArrayLength());
            Assert.False(food.TryGetProperty("statedPortion", out _));
        }
        var preview = result.GetProperty("preview");
        var rows = preview.GetProperty("items");
        Assert.All(rows.EnumerateArray(), row =>
        {
            Assert.Equal("unspecified", Text(row.GetProperty("portion"), "unit"));
            Assert.Equal(JsonValueKind.Null, row.GetProperty("food").ValueKind);
            Assert.False(row.TryGetProperty("estimateBasis", out _));
            Assert.False(Nutrients(row, "nutrition").HasKnownValue());
            Assert.Equal("estimated", Text(row.GetProperty("origins").GetProperty("portion"), "kind"));
        });
        Assert.Contains("burger", preview.GetProperty("questions")[0].GetString());
        var source = Source(result);
        Assert.Equal(("Red Robin", "Kent WA"), (source.Document.Metadata!.RestaurantName, source.Document.Metadata.Locality));
        Assert.Null(source.Document.Metadata.Venue);
        Assert.DoesNotContain("roughEstimate", result.GetProperty("document").GetRawText());
        await ProblemAsync(MealTurnRequest(browser, path, Narrative, source, mode: "initial"), HttpStatusCode.UnprocessableEntity, "initial_requires_empty");
        var both = await JsonAsync(MealTurnRequest(browser, path, "Actually the Renton location; only half the fries.", source));
        var partial = both.GetProperty("proposal").GetProperty("portionReview");
        Assert.Equal("needsPortion", Text(partial, "status"));
        Assert.Equal(Text(rows[1], "id"), Text(partial.GetProperty("question"), "itemId"));
        Assert.Equal("Renton", Source(both).Document.Metadata!.Locality);
        Assert.Equal(rows.GetRawText(), both.GetProperty("preview").GetProperty("items").GetRawText());
        var move = await JsonAsync(MealTurnRequest(browser, path, "I meant Renton, not Kent.", source));
        Assert.Equal("Renton", Source(move).Document.Metadata!.Locality);
        Assert.Equal(rows.GetRawText(), move.GetProperty("preview").GetProperty("items").GetRawText());
        var answer = await JsonAsync(MealTurnRequest(browser, path, "What foods are in this?", Source(move)));
        Assert.Equal("edit-proposal.v1", Text(answer, "schemaVersion"));
        Assert.Contains("steak fries", Text(AssertAnswer(answer), "message"));
        var place = await JsonAsync(MealTurnRequest(browser, path, "Which town did I say?", Source(move)));
        Assert.Contains("Renton", Text(AssertAnswer(place), "message"));
        var half = await JsonAsync(MealTurnRequest(browser, path, "Just half the fries.", Source(move)));
        Assert.Contains("steak fries", Text(AssertClarification(half, "need_portion"), "message"));
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        var saved = await Apply(browser, path, move);
        Assert.Equal(move.GetProperty("preview").GetRawText(), saved.GetProperty("document").GetRawText());
        await ProblemAsync(MealTurnRequest(browser, path, Narrative, mode: "initial", revision: 2), HttpStatusCode.UnprocessableEntity, "initial_requires_empty");
        Assert.Equal(turns.Count, fake.Generations);
        Assert.Equal(6, fake.Generations);
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task MealChatGroundsAStatedFractionAgainstOnlyTheReferencedKnownPortion()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Meal = (_, turn, _) => Task.FromResult(JsonSerializer.Serialize(
            new MealDialogueV1("setPortion", Assert.Single(turn.Rows).Handle, "fries", "half"), ProposalContracts.StrictJson)) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items =
            [Lunch.Items[0], new(true, new(160, "g"), Name: "Steak fries", ManualPerUnit: new(2000, 250, 35, 100)), Lunch.Items[2]] });
        var before = draft.GetProperty("document");
        var path = PathFor(draft);
        var reply = await JsonAsync(MealTurnRequest(browser, path, "I actually ate half the fries."));
        Assert.Equal("edit-proposal.v1", Text(reply, "schemaVersion"));
        var after = reply.GetProperty("preview");
        foreach (var i in new[] { 0, 2 }) Assert.Equal(Row(before, i).GetRawText(), Row(after, i).GetRawText());
        var resized = Row(after, 1);
        Assert.Equal(80, resized.GetProperty("portion").GetProperty("quantity").GetDecimal());
        Assert.Equal(Row(before, 1).GetProperty("nutrition").GetProperty("kcalMilli").GetInt64() / 2,
            resized.GetProperty("nutrition").GetProperty("kcalMilli").GetInt64());
        foreach (var field in new[] { "id", "name", "food", "included", "origins", "manualPerUnit" })
            Assert.Equal(Row(before, 1).GetProperty(field).GetRawText(), resized.GetProperty(field).GetRawText());
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task MealChatGroundsHalfSkippedAndUnknownFoodsWithoutAttachingAnUnrelatedMenuRecord()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Meal = (_, _, _) => Task.FromResult("""
            {"foods":["steak fries|half|stated|80,10,1,2|230,30,4,12","dip|-|portion|1,1,1,1|10,2,2,2",
              "onion rings|-|skipped|-|-"],"dish":"","restaurant":"Red Robin","locality":""}
            """) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var reply = await JsonAsync(MealTurnRequest(browser, path,
            "I had half the steak fries and some dip at Red Robin but skipped the onion rings.", mode: "initial"));
        var items = Source(reply).Document.Items;
        Assert.Equal(new(0.5m, "portion"), items[0].Portion);
        Assert.True(items[0].Included);
        Assert.Null(items[0].FoodId);
        Assert.False(items[2].Included);
        var foods = reply.GetProperty("proposal").GetProperty("foods");
        Assert.False(foods[0].GetProperty("roughEstimate").TryGetProperty("portionAssumption", out _));
        Assert.False(foods[1].TryGetProperty("roughEstimate", out _));
        Assert.False(foods[2].GetProperty("included").GetBoolean());
        // Even a well-formed batch of foods is invalid on a signed working meal.
        await ProblemAsync(MealTurnRequest(browser, path, "I skipped the fries.", Source(reply)), HttpStatusCode.BadGateway, "ai_invalid_output");
        fake.Meal = (_, turn, _) =>
        {
            var handle = Assert.Single(turn.Rows).Handle;
            return Task.FromResult(JsonSerializer.Serialize(new MealDialogueV1("exclude", handle, "fries", ""), ProposalContracts.StrictJson));
        };
        var excluded = await JsonAsync(MealTurnRequest(browser, path, "I skipped the fries.", Source(reply)));
        Assert.False(Row(excluded.GetProperty("preview"), 0).GetProperty("included").GetBoolean());
        foreach (var i in new[] { 1, 2 })
            Assert.Equal(Row(reply.GetProperty("preview"), i).GetRawText(), Row(excluded.GetProperty("preview"), i).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task MealChatContextOnASignedPhotoKeepsRowsAndNotesAndCannotBeReusedAsAPhotoComparison()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Photo = (_, _, _) => Task.FromResult(RicePhoto()) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var input = Lunch with { Metadata = new("Old dish", "Old cafe", "A private note at 987 Private Lane.", "Kent") };
        var draft = await CreateDraftAsync(browser, input);
        var path = PathFor(draft);
        var basis = draft.GetProperty("document").Deserialize<DiaryDocument>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        var doc = ProposalPlanner.Document(basis, basis.Items.Select(ProposalPlanner.Editable).ToArray()) with
        { Metadata = input.Metadata with { Venue = new("osm:node:5", "Fixture cafe", "Kent") } };
        var owner = Text(await JsonAsync(browser.SendAsync(HttpMethod.Get, "/account/copilot")), "accountId");
        var proofs = app.Services.GetRequiredService<ProposalProof>();
        var (authored, _, evidence) = ProposalProof.Author(doc, basis, basis, new Dictionary<int, EstimateFields>());
        var token = proofs.Issue(owner, new(Text(draft, "draftId"), 1, DateTimeOffset.MaxValue, null, basis), authored, evidence);
        var saved = await JsonAsync(browser.SendAsync(HttpMethod.Patch, path, new { expectedRevision = 1, document = authored, proposalToken = token }));
        var image = Encode(16, 16, SKEncodedImageFormat.Jpeg);
        var photo = await JsonAsync(Photo(browser, path, image, revision: 2));
        var source = Source(photo);
        const string message = "This was the house curry at Sample Bistro in Renton, not Kent.";
        fake.Meal = (route, turn, _) =>
        {
            Assert.Equal(InferenceRoute.RefineMeal, route);
            Assert.Equal(message, turn.Message);
            var projection = JsonSerializer.Serialize(turn, ProposalContracts.StrictJson);
            foreach (var secret in new[] { "987", "osm:", "Fixture cafe", "Old cafe", "private note", "Iced tea", "title", "portion", "photo", "metadata", "latitude" })
                Assert.DoesNotContain(secret, projection, StringComparison.OrdinalIgnoreCase);
            var row = Assert.Single(turn.Rows);
            Assert.Equal("curry", row.Label);
            Assert.Equal("r1", row.Handle);
            return Task.FromResult("""{"kind":"mealContext","context":{"dishName":"house curry","restaurantName":"Sample Bistro","locality":"Renton"}}""");
        };
        var refined = await JsonAsync(MealTurnRequest(browser, path, message, source, revision: 2));
        Assert.Equal("mealContext", Text(refined.GetProperty("proposal"), "kind"));
        var before = photo.GetProperty("preview");
        var after = refined.GetProperty("preview");
        Assert.Equal(before.GetProperty("items").GetRawText(), after.GetProperty("items").GetRawText());
        foreach (var key in new[] { "title", "assumptions", "questions", "diaryDate", "eatenAtUtc", "totals", "nutritionCoverage" })
            Assert.Equal(before.GetProperty(key).GetRawText(), after.GetProperty(key).GetRawText());
        Assert.Equal(new("house curry", "Sample Bistro", input.Metadata.Description, "Renton"), Source(refined).Document.Metadata);
        Assert.Equal(saved.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await ProblemAsync(Compare(browser, path, image, source, Source(refined), revision: 2), HttpStatusCode.UnprocessableEntity,
            "invalid_proposal_token");
        Assert.Equal(after.GetRawText(), (await Apply(browser, path, refined)).GetProperty("document").GetRawText());
        Assert.Equal(2, fake.Generations);
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData(InferenceSelection.Personal)]
    [InlineData(InferenceSelection.Notebook)]
    public async Task MealChatUsesExactlyOneConsentedHostedTextSourceAndNoPrivateBasis(string source)
    {
        using var site = new IdentityTestSite();
        using var key = RSA.Create(2048);
        using var mint = new NotebookMintFixture(key, site.Clock);
        var files = new NotebookSecretFixture { Key = key.ExportPkcs8PrivateKeyPem() };
        var local = new FakeProvider();
        var sdk = new CopilotSpy { Generate = (_, _, _) => Task.FromResult(ParsedLunch) };
        using var app = site.StartWith(services =>
        {
            HostedServices(local, sdk, new CredentialsSpy())(services);
            services.AddSingleton<INotebookSecretFiles>(files);
            services.AddHttpClient(NotebookCopilotCredentials.ClientName).ConfigurePrimaryHttpMessageHandler(() => mint);
        }, [.. CopilotConfig, .. NotebookSecretFixture.Config("organization", ids: null, audience: "all_verified_accounts")]);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [], Metadata = new(Description: "PREVIOUS_NOTE") });
        var path = PathFor(draft);
        await ProblemAsync(MealTurnRequest(browser, path, Narrative, mode: "initial", headers: Select("chat-text", "low")),
            HttpStatusCode.BadRequest, "invalid_inference_selection");
        Assert.Empty(sdk.Opened);
        var reply = await JsonAsync(MealTurnRequest(browser, path, Narrative, mode: "initial", headers: request =>
        {
            request.Headers.Add(InferenceSelection.SourceHeader, source);
            Select("chat-text", "low")(request);
        }));
        Assert.Equal(source, Text(reply.GetProperty("hosted"), "source"));
        var call = Assert.Single(sdk.Turns);
        Assert.Equal(new("chat-text", "low", source), call.Selection);
        Assert.Equal(source == "personal" ? HostedToken : "ghs_synthetic_install_1", Assert.Single(sdk.Opened).Token);
        Assert.True(call.Prompt.Image.IsEmpty);
        using var payload = JsonDocument.Parse(call.Prompt.User);
        Assert.Equal(new[] { "message", "rows" }, payload.RootElement.EnumerateObject().Select(p => p.Name));
        Assert.Equal(Narrative, Text(payload.RootElement, "message"));
        Assert.Empty(payload.RootElement.GetProperty("rows").EnumerateArray());
        Assert.DoesNotContain("PREVIOUS_NOTE", call.Prompt.System + call.Prompt.User);
        Assert.Equal(0, local.Qualifications + local.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task MealChatRejectsStolenAlteredExpiredAndStaleBasesWithoutGeneratingUsableEvidence()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Meal = (_, _, _) => Task.FromResult(ParsedLunch) };
        using var app = site.StartWith(Services(fake), Config);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var guest = IdentityTestSite.Browser(app);
        await guest.BootstrapAsync();
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var draft = await CreateDraftAsync(alice, Lunch with { Items = [] });
        var path = PathFor(draft);
        var other = PathFor(await CreateDraftAsync(bob, Lunch with { Items = [] }));
        await ProblemAsync(MealTurnRequest(guest, path, Narrative, mode: "initial"), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(MealTurnRequest(alice, path, Narrative, mode: "initial", headers: r => r.Headers.Remove("X-CSRF-Token")),
            HttpStatusCode.Forbidden, "invalid_csrf");
        var source = Source(await JsonAsync(MealTurnRequest(alice, path, Narrative, mode: "initial")));
        const string message = "We were actually in Renton.";
        await ProblemAsync(MealTurnRequest(bob, path, message, source), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(MealTurnRequest(bob, other, message, source), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        await ProblemAsync(MealTurnRequest(alice, path, message, source with { Document = source.Document with { Title = "Changed" } }),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        await ProblemAsync(MealTurnRequest(alice, path, message, source, revision: 2), HttpStatusCode.Conflict, "draft_revision_conflict");
        Assert.Equal(1, fake.Generations);
        fake.Meal = (_, _, _) =>
        {
            site.Clock.Advance(TimeSpan.FromMinutes(16));
            return Task.FromResult("""{"kind":"mealContext","context":{"locality":"Renton"}}""");
        };
        await ProblemAsync(MealTurnRequest(alice, path, message, source), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        await ProblemAsync(MealTurnRequest(alice, path, message, source), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        Assert.Equal(2, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get, path))).GetRawText());
        var manual = Lunch with { Items = [], Title = "Independent hand edit" };
        fake.Meal = async (_, _, _) =>
        {
            await JsonAsync(alice.SendAsync(HttpMethod.Patch, path, new { expectedRevision = 1, document = manual }));
            return ParsedLunch;
        };
        await ProblemAsync(MealTurnRequest(alice, path, Narrative, mode: "initial"), HttpStatusCode.Conflict, "draft_revision_conflict");
        Assert.Equal(3, fake.Generations);
        var saved = (await JsonAsync(alice.SendAsync(HttpMethod.Get, path))).GetProperty("document");
        Assert.Equal(manual.Title, Text(saved, "title"));
        Assert.Empty(saved.GetProperty("items").EnumerateArray());
        await AssertNoMeal(alice);
        await AssertNoMeal(bob);
    }

    [Fact]
    public async Task MealChatRecalculatesVerifiedWorkingTotalsWithoutAPaidGenerationOrProvenance()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Photo = (_, _, _) => Task.FromResult(RicePhoto()) };
        var sdk = new CopilotSpy { Generate = (_, _, _) => throw new InvalidOperationException("No generation was needed.") };
        using var app = site.StartWith(HostedServices(fake, sdk, new CredentialsSpy()), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var photo = await JsonAsync(Photo(browser, path, Encode(12, 12, SKEncodedImageFormat.Jpeg)));
        var source = Source(photo);
        var response = await JsonAsync(MealTurnRequest(browser, path, "Recalculate nutrition.", source, headers: request =>
        {
            Select("chat-text", "low")(request);
            request.Headers.Add(InferenceSelection.SourceHeader, InferenceSelection.Personal);
        }));
        Assert.Contains("130 kcal", Text(AssertAnswer(response), "message"));
        Assert.False(response.TryGetProperty("hosted", out _));
        Assert.Single(sdk.Opened);
        Assert.Empty(sdk.Turns);
        Assert.Equal(1, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
    }

    [Fact]
    public async Task MealChatOffersOnlyCompatiblePublishedServingsAndSeparateExplicitConfirmation()
    {
        using var site = new IdentityTestSite();
        const string dish = "Cheeseburger Protein Style";
        var fake = new FakeProvider
        {
            Meal = (_, turn, _) => Task.FromResult(JsonSerializer.Serialize(new
            {
                foods = new[] { $"{dish}|one listed serving|stated|-|-" }, dish = "", locality = "",
                restaurant = turn.Message.Contains("Red Robin") ? "Red Robin" : "In-N-Out"
            }))
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var none = await JsonAsync(MealTurnRequest(browser, path, $"I had one listed serving of {dish} from Red Robin.", mode: "initial"));
        Assert.Null(Assert.Single(Source(none).Document.Items).FoodId);
        var missing = await JsonAsync(browser.SendAsync(HttpMethod.Post, "/restaurants/lookup", new { restaurant = "Red Robin", dish }));
        Assert.Equal("no_match", Text(missing, "match"));
        Assert.Empty(missing.GetProperty("foods").EnumerateArray());
        var partial = await JsonAsync(browser.SendAsync(HttpMethod.Post, "/restaurants/lookup", new { restaurant = "In-N-Out", dish = "Protein Style" }));
        Assert.Equal("candidates", Text(partial, "match"));
        Assert.All(partial.GetProperty("foods").EnumerateArray(), food => Assert.Equal("In-N-Out Burger", Text(food, "restaurant")));
        var known = await JsonAsync(MealTurnRequest(browser, path, $"I had one listed serving of {dish} from In-N-Out.", mode: "initial"));
        var row = Row(known.GetProperty("preview"), 0);
        Assert.Equal("In-N-Out Burger", Text(row.GetProperty("food"), "restaurant"));
        Assert.Equal(280000, row.GetProperty("nutrition").GetProperty("kcalMilli").GetInt64());
        Assert.False(known.GetProperty("proposal").GetProperty("foods")[0].TryGetProperty("roughEstimate", out _));
        Assert.Equal(2, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await Apply(browser, path, known);
        await AssertNoMeal(browser);
        var logged = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/confirm", new { expectedRevision = 2 },
            request => request.Headers.Add("Idempotency-Key", "explicit-describe-meal-confirm")));
        Assert.NotEmpty(Text(logged, "mealId"));
        Assert.Single((await JsonAsync(browser.SendAsync(HttpMethod.Get, "/meals"))).GetProperty("meals").EnumerateArray());
    }

    [Fact]
    public async Task MealChatNeverSignsInventedFoodsOrNegatedTownOrModelSelectedServingChanges()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var empty = PathFor(await CreateDraftAsync(browser, Lunch with { Items = [] }));
        foreach (var (message, output) in new[]
        {
            ("I had a veggie burger.", RowsOutput("veggie burger|-|item|-|-", "mayonnaise|-|dip|-|-")),
            ("I had steak fries.", RowsOutput("steak|-|item|-|-", "fries|-|side|-|-")),
            ("I had a burger, fries and ranch.", RowsOutput("burger, fries and ranch|-|item|-|-")),
            ("I had one cup of beans and two cups of rice.", RowsOutput("beans|two cups|stated|-|-", "rice|-|unknown|-|-"))
        })
        {
            fake.Meal = (_, _, _) => Task.FromResult(output);
            var reply = await JsonAsync(MealTurnRequest(browser, empty, message, mode: "initial"));
            Assert.Equal("clarification", Text(reply, "decision"));
            Assert.Equal(JsonValueKind.Null, reply.GetProperty("proposalToken").ValueKind);
        }
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        fake.Meal = (_, _, _) => Task.FromResult("""{"kind":"mealContext","context":{"locality":"Kent"}}""");
        var negative = await JsonAsync(MealTurnRequest(browser, path, "The restaurant was in Renton, not Kent."));
        AssertClarification(negative, "model_needs_clarification");
        fake.Meal = (_, _, _) => Task.FromResult("""{"kind":"mealContext","context":{"locality":"Renton","venue":{"placeId":"osm:node:5"}}}""");
        await ProblemAsync(MealTurnRequest(browser, path, "I meant Renton."), HttpStatusCode.BadGateway, "ai_invalid_output");
        fake.Meal = (_, _, _) => Task.FromResult(new string(' ', 8193) + ParsedLunch);
        await ProblemAsync(MealTurnRequest(browser, empty, Narrative, mode: "initial"), HttpStatusCode.BadGateway, "ai_invalid_output");
        Assert.Equal(7, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task MealChatOnlyInitialModeGetsTheMultiFoodDeadline()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Meal = async (route, _, ct) =>
        {
            await Task.Delay(TimeSpan.FromSeconds(1.5), ct);
            return route == InferenceRoute.DescribeMeal ? ParsedLunch : """{"kind":"mealContext","context":{"locality":"Renton"}}""";
        } };
        var limits = InferenceLimits.Default with { Chat = TimeSpan.FromMilliseconds(600), InitialMeal = TimeSpan.FromSeconds(8) };
        using var app = site.StartWith(Services(fake, limits), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var initial = await JsonAsync(MealTurnRequest(browser, path, Narrative, mode: "initial"));
        Assert.Equal(3, Source(initial).Document.Items.Count);
        await ProblemAsync(MealTurnRequest(browser, path, "It was in Renton.", Source(initial)), HttpStatusCode.GatewayTimeout, "ai_timeout");
        Assert.Equal(2, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
    }

    [Fact]
    public async Task MealChatCompactRowsDoNotTurnMalformedFieldsIntoNutrientsOrExtraFoods()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        foreach (var output in new[] { RowsOutput("chips|-|side|100,9,1|200,20,3,7"), RowsOutput("chips|-|official menu|100,9,1,1|200,20,3,7"),
            RowsOutput(Enumerable.Repeat("chips|-|unknown|-|-", 9).ToArray()) })
        {
            fake.Meal = (_, _, _) => Task.FromResult(output);
            await ProblemAsync(MealTurnRequest(browser, path, "I had chips.", mode: "initial"), HttpStatusCode.BadGateway, "ai_invalid_output");
        }
        Assert.Equal(3, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
    }

    private const string FictionalMeal = "I had a mushroom burger, waffle fries and herb dip from Lantern Cafe in Auburn WA.";
    private const string FictionalPlace = "This was the house curry at Sample Bistro in Renton, not Kent.";
    private const string VariedMeal = "At Cedar Kitchen in Kent I had a bean burrito, tortilla chips and one tablespoon of ranch dressing.";
    private const string LoopbackChatModel = "qwen3.5:9b-q4_K_M";

    [LoopbackDialogueFact]
    public async Task MealChatPrivateLoopbackProducesFictionalInitialAndContextReviewsWithOneCallEach()
    {
        using var site = new IdentityTestSite();
        using var relay = new FictionalMealRelay(FictionalMeal, FictionalPlace);
        using var app = LoopbackMealApp(site, relay);
        using var browser = LoopbackMealBrowser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var saved = await CreateDraftAsync(browser, Lunch with { Metadata = new(Locality: "Kent") });
        var savedPath = PathFor(saved);
        // Independent, predeclared controls. A timeout/rejection must not suppress the other observation or cause a retry.
        var (status, reply) = await Observe(path, "initial", FictionalMeal);
        var (placeStatus, refined) = await Observe(savedPath, "conversation", FictionalPlace);
        Assert.Equal(2, relay.Calls);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        Assert.Equal(saved.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, savedPath))).GetRawText());
        await AssertNoMeal(browser);
        Assert.Multiple(() =>
        {
            Assert.Equal(HttpStatusCode.OK, status);
            Assert.Equal("proposal", Text(reply, "decision"));
            var foods = reply.GetProperty("proposal").GetProperty("foods").EnumerateArray().ToArray();
            Assert.Equal(new[] { "mushroom burger", "waffle fries", "herb dip" }, foods.Select(f => Text(f, "name")));
            Assert.All(foods, food => Assert.Equal(4, food.GetProperty("roughEstimate").GetProperty("high").GetArrayLength()));
            Assert.Equal("Lantern Cafe", Source(reply).Document.Metadata!.RestaurantName);
            Assert.Contains("Auburn", Source(reply).Document.Metadata!.Locality);
            Console.WriteLine("Authored initial: three grounded rows, four-nutrient ranges and stated place verified.");
        }, () =>
        {
            Assert.Equal(HttpStatusCode.OK, placeStatus);
            Assert.Equal("proposal", Text(refined, "decision"));
            Assert.Equal(new("house curry", "Sample Bistro", Locality: "Renton"), Source(refined).Document.Metadata);
            Assert.Equal(saved.GetProperty("document").GetProperty("items").GetRawText(), refined.GetProperty("preview").GetProperty("items").GetRawText());
            Console.WriteLine("Authored conversation: all three stated fields and every unchanged row verified.");
        });

        async Task<(HttpStatusCode, JsonElement)> Observe(string target, string mode, string message)
        {
            var start = Stopwatch.GetTimestamp();
            using var response = await MealTurnRequest(browser, target, message, mode: mode);
            var body = await JsonAsync(Task.FromResult(response), response.StatusCode);
            Console.WriteLine($"Authored {mode} API: {(int)response.StatusCode}, {(int)Stopwatch.GetElapsedTime(start).TotalMilliseconds} ms, " +
                (body.TryGetProperty("decision", out var decision) ? decision.GetString() : Text(body, "code")));
            return (response.StatusCode, body);
        }
    }

    [LoopbackDialogueFact]
    public async Task MealChatCompactRowsQualifyOneVariedFictionalInitialOnLoopback()
    {
        using var site = new IdentityTestSite();
        using var relay = new FictionalMealRelay(VariedMeal);
        using var app = LoopbackMealApp(site, relay);
        using var browser = LoopbackMealBrowser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var empty = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(empty);
        var start = Stopwatch.GetTimestamp();
        using var response = await MealTurnRequest(browser, path, VariedMeal, mode: "initial");
        var reply = await JsonAsync(Task.FromResult(response), response.StatusCode);
        Console.WriteLine($"Authored compact initial API: {(int)response.StatusCode}, {(int)Stopwatch.GetElapsedTime(start).TotalMilliseconds} ms, " +
            (reply.TryGetProperty("decision", out var decision) ? decision.GetString() : Text(reply, "code")));
        Assert.Equal(1, relay.Calls);
        Assert.Equal(empty.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("proposal", Text(reply, "decision"));
        var foods = reply.GetProperty("proposal").GetProperty("foods").EnumerateArray().ToArray();
        Assert.Equal(new[] { "bean burrito", "tortilla chips", "ranch dressing" }, foods.Select(f => Text(f, "name")));
        var source = Source(reply);
        Assert.NotEmpty(source.ProposalToken);
        Assert.Equal("Cedar Kitchen", source.Document.Metadata!.RestaurantName);
        Assert.Equal("Kent", source.Document.Metadata.Locality);
        Assert.Equal(3, source.Document.Items.Count);
        for (var i = 0; i < 2; i++)
        {
            var rough = foods[i].GetProperty("roughEstimate");
            Assert.Equal("chat_model", Text(rough, "source"));
            Assert.True(rough.GetProperty("low")[0].GetDecimal() < rough.GetProperty("high")[0].GetDecimal());
            Assert.Equal(4, rough.GetProperty("high").GetArrayLength());
            Assert.NotEmpty(Text(rough, "portionAssumption"));
            Assert.Equal("unspecified", source.Document.Items[i].Portion.Unit);
            Assert.False(Nutrients(Row(reply.GetProperty("preview"), i), "nutrition").HasKnownValue());
        }
        Assert.Equal(new(1, "tbsp"), source.Document.Items[2].Portion);
        Assert.Equal("fdc-173592", source.Document.Items[2].FoodId);
        Assert.False(foods[2].TryGetProperty("roughEstimate", out _));
        Console.WriteLine("Authored compact initial: 3 named editable foods; 2 hypothetical four-nutrient ranges, 1 compatible USDA tablespoon, no writes.");
    }

    private static WebApplicationFactory<Program> LoopbackMealApp(IdentityTestSite site, FictionalMealRelay relay)
    {
        var app = site.StartWith(services =>
        {
            services.RemoveAll<ILocalInference>();
            services.AddSingleton<ILocalInference>(sp => new OllamaAdapter(new HttpClient(relay, disposeHandler: false)
                { Timeout = Timeout.InfiniteTimeSpan }, sp.GetRequiredService<ProposalContracts>()));
        }, [.. Config.Select(row => row.Item1 == Prefix + "Profiles:test:Model" ? (row.Item1, LoopbackChatModel) : row),
            (Prefix + "Profiles:test:Digest", "56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90"),
            ("NomNomCam:Identity:AllowLoopbackHttp", "true")]);
        app.UseKestrel(options => options.Listen(IPAddress.Loopback, 0));
        return app;
    }

    private static BrowserClient LoopbackMealBrowser(WebApplicationFactory<Program> app)
    {
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
        return new(new HttpClient(new HttpClientHandler { UseCookies = false, UseProxy = false })
            { BaseAddress = new Uri(address), Timeout = TimeSpan.FromSeconds(125) }, new CookieContainer());
    }

    private sealed class FictionalMealRelay(params string[] allowedMessages) : HttpMessageHandler
    {
        private readonly HttpClient local = OllamaAdapter.CreateClient();
        internal int Calls { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var uri = request.RequestUri!;
            Assert.Equal(("http", "127.0.0.1", 11434), (uri.Scheme, uri.Host, uri.Port));
            Assert.Contains(uri.AbsolutePath, new[] { "/api/tags", "/api/show", "/api/chat" });
            if (uri.AbsolutePath == "/api/chat")
            {
                var payload = JsonSerializer.Deserialize<JsonElement>(await request.Content!.ReadAsByteArrayAsync(ct));
                Assert.Equal(LoopbackChatModel, Text(payload, "model"));
                Assert.False(payload.TryGetProperty("tools", out _));
                if (allowedMessages is [VariedContextPortion])
                {
                    Assert.Equal("MealContextPortionV1", Text(payload.GetProperty("format"), "title"));
                    Assert.Equal(120, payload.GetProperty("options").GetProperty("num_predict").GetInt32());
                }
                var user = payload.GetProperty("messages")[1];
                Assert.False(user.TryGetProperty("images", out _));
                using var turn = JsonDocument.Parse(Text(user, "content"));
                Assert.InRange(++Calls, 1, allowedMessages.Length);
                Assert.Equal(allowedMessages[Calls - 1], Text(turn.RootElement, "message"));
            }
            var start = Stopwatch.GetTimestamp();
            try
            {
                using var forward = new HttpRequestMessage(request.Method, uri) { Content = request.Content };
                var response = await local.SendAsync(forward, HttpCompletionOption.ResponseHeadersRead, ct);
                if (uri.AbsolutePath == "/api/chat" && response.IsSuccessStatusCode)
                {
                    await response.Content.LoadIntoBufferAsync(96 * 1024, ct);
                    var envelope = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsByteArrayAsync(ct));
                    var counters = new[] { "load_duration", "prompt_eval_count", "prompt_eval_duration", "eval_count", "eval_duration" };
                    Console.WriteLine("Authored model counters: " + string.Join(", ", counters.Where(key => envelope.TryGetProperty(key, out _))
                        .Select(key => $"{key}={envelope.GetProperty(key).GetInt64()}")));
                    if (allowedMessages is [VariedMeal])
                    {
                        // Diagnostics for this exact fictional control only. Never print raw model text.
                        try
                        {
                            using var generated = JsonDocument.Parse(Text(envelope.GetProperty("message"), "content"));
                            var root = generated.RootElement;
                            if (root.TryGetProperty("foods", out var rows) && rows.ValueKind == JsonValueKind.Array)
                            {
                                var shape = rows.EnumerateArray().Take(8).Select(r =>
                                {
                                    if (r.ValueKind != JsonValueKind.String) return "non-string";
                                    var fields = r.GetString()!.Split('|', StringSplitOptions.TrimEntries);
                                    if (fields.Length != 5) return $"{fields.Length}-fields";
                                    return $"named={VariedMeal.Contains(fields[0], StringComparison.OrdinalIgnoreCase)};" +
                                        $"amountLiteral={fields[1] == "-" || VariedMeal.Contains(fields[1], StringComparison.OrdinalIgnoreCase)};" +
                                        $"bounds={fields[3].Split(',').Length}/{fields[4].Split(',').Length}";
                                });
                                Console.WriteLine($"Authored compact shape: {rows.GetArrayLength()} rows; {string.Join(" | ", shape)}");
                            }
                            else Console.WriteLine("Authored compact shape: no foods array.");
                        }
                        catch (JsonException) { Console.WriteLine("Authored compact shape: not JSON."); }
                    }
                }
                return response;
            }
            finally { Console.WriteLine($"Authored loopback {uri.AbsolutePath}: {(int)Stopwatch.GetElapsedTime(start).TotalMilliseconds} ms"); }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) local.Dispose();
            base.Dispose(disposing);
        }
    }
}
