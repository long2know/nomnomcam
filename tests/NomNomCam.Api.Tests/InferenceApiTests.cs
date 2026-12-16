using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private const string Prefix = "NomNomCam:AI:";
    private const string Alice = "w4-alice@example.test";
    private const string Bob = "w4-bob@example.test";
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(8);
    internal static readonly (string, string)[] Config =
    [
        (Prefix + "Enabled", "true"), (Prefix + "Routes:AnalyzePhoto", "test"), (Prefix + "Routes:ProposeEdit", "test"),
        (Prefix + "Profiles:test:Driver", "Ollama"), (Prefix + "Profiles:test:Endpoint", "http://127.0.0.1:11434"),
        (Prefix + "Profiles:test:Model", "local-model:small")
    ];
    private static readonly DiaryDocumentInput Lunch = new("Synthetic lunch", "2026-12-05T00:00:00Z", new(2026, 12, 5),
        [
            new(true, new(1, "cup_cooked"), FoodId: "fdc-168878", FoodVersion: 1),
            new(true, new(1, "portion"), Name: "Vegetable curry", ManualPerUnit: new(200000, 32000, 7000, 4000)),
            new(false, new(1, "tbsp"), Name: "Mango chutney", ManualPerUnit: new(10000, 1000, 0, 0))
        ], ["Keep this note."]);

    [Fact]
    public async Task OwnerRevisionAndAntiforgeryAreCheckedBeforeProviderAndManualReadinessDoesNotCallIt()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var guest = IdentityTestSite.Browser(app);
        await guest.BootstrapAsync();
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var draft = await CreateDraftAsync(alice, Lunch);
        var path = PathFor(draft);
        const HttpStatusCode stale = HttpStatusCode.Conflict;
        var input = Message(draft);
        await ProblemAsync(guest.SendAsync(HttpMethod.Get, "/inference/availability"), HttpStatusCode.Unauthorized,
            "authentication_required");
        await ProblemAsync(Chat(guest, path, input), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(Photo(guest, path, []), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(Chat(bob, path, input), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(Photo(bob, path, []), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(Photo(alice, path, [], change: request => request.Headers.Remove("X-CSRF-Token")),
            HttpStatusCode.Forbidden, "invalid_csrf");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, path + "/chat", input, request =>
        {
            request.Headers.Remove("Origin");
            request.Headers.Add("Origin", "https://another.test");
        }), HttpStatusCode.Forbidden, "invalid_origin");
        await ProblemAsync(Chat(alice, path, input with { BaseRevision = 2 }), stale, "draft_revision_conflict");
        await ProblemAsync(Photo(alice, path, [], revision: 2), stale, "draft_revision_conflict");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, path + "/chat?model=arbitrary", input),
            HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(Chat(alice, path, new { baseRevision = 1, input.Message, model = "arbitrary" }),
            HttpStatusCode.BadRequest, "invalid_request");
        using var ready = await alice.SendAsync(HttpMethod.Get, "/health/ready");
        Assert.Equal(HttpStatusCode.OK, ready.StatusCode);

        var meal = await JsonAsync(alice.SendAsync(HttpMethod.Post, path + "/confirm", new { expectedRevision = 1 },
            request => request.Headers.Add("Idempotency-Key", "explicit-manual-confirm")));
        Assert.NotEmpty(Text(meal, "mealId"));
        Assert.Equal(0, fake.Qualifications);
        Assert.Equal(0, fake.Generations);
    }

    [Fact]
    public async Task AnalysisStaysTransientAndKeepingPhotosDoesNotCallConfiguredProvider()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var photo = Encode(16, 16, SKEncodedImageFormat.Jpeg);
        await JsonAsync(Photo(browser, path, photo));
        await AssertNoMeal(browser);
        Assert.Equal(1, fake.Qualifications);
        Assert.Equal(1, fake.Generations);

        var plain = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/confirm", new { expectedRevision = 1 },
            request => request.Headers.Add("Idempotency-Key", "explicitly-keep-nothing")));
        var plainMeal = $"/meals/{Text(plain, "mealId")}";
        Assert.False((await JsonAsync(browser.SendAsync(HttpMethod.Get, plainMeal))).GetProperty("hasPhoto").GetBoolean());
        await ProblemAsync(browser.SendAsync(HttpMethod.Get, plainMeal + "/photo"), HttpStatusCode.NotFound, "not_found");
        var keepId = Text(await CreateDraftAsync(browser, Lunch), "draftId");
        var kept = await JsonAsync(RequestKeptConfirm(browser, keepId, "keep-without-analysis", photo));
        var keptMeal = $"/meals/{Text(kept, "mealId")}";
        Assert.True((await JsonAsync(browser.SendAsync(HttpMethod.Get, keptMeal))).GetProperty("hasPhoto").GetBoolean());
        using var keptPhoto = await browser.SendAsync(HttpMethod.Get, keptMeal + "/photo");
        Assert.Equal("image/jpeg", keptPhoto.Content.Headers.ContentType?.MediaType);
        await AttachPhotoAsync(browser, Text(plain, "mealId"), photo);
        Assert.True((await JsonAsync(browser.SendAsync(HttpMethod.Get, plainMeal))).GetProperty("hasPhoto").GetBoolean());
        Assert.Equal(1, fake.Qualifications);
        Assert.Equal(1, fake.Generations);
    }

    [Fact]
    public async Task OnlyTheMeasuredRiceChangesAndPatchIsTheOnlyWayToApplyIt()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var original = draft.GetProperty("document");
        var input = Message(draft);
        var riceId = input.Context!.SelectedItemId;
        var spoon = await JsonAsync(Chat(browser, path, input with { Message = "Set rice to two serving spoons." }));
        Assert.Equal("clarification", Text(spoon, "decision"));
        var clarification = spoon.GetProperty("question");
        Assert.Equal("need_portion", Text(clarification, "code"));
        Assert.Equal(riceId, Text(clarification, "itemId"));
        Assert.Equal("cup_cooked", Text(clarification.GetProperty("suggestedPortion"), "unit"));
        Assert.Equal(JsonValueKind.Null, spoon.GetProperty("document").ValueKind);
        var negated = await JsonAsync(Chat(browser, path, input with { Message = "Do not set the rice to half a cup." }));
        AssertClarification(negated, "choose_intent");
        var wrongItem = await JsonAsync(Chat(browser, path, input with { Message = "Set the curry to half a cup." }));
        Assert.Equal("choose_item", Text(wrongItem.GetProperty("question"), "code"));
        var contradictory = await JsonAsync(Chat(browser, path, input with
        {
            Context = input.Context with { Portion = new(0.75m, "cup_cooked") }
        }));
        Assert.Equal("need_portion", Text(contradictory.GetProperty("question"), "code"));
        Assert.Equal(0, fake.Generations);

        var proposal = await JsonAsync(Chat(browser, path, input with { Context = input.Context with { SelectedItemId = null } }));
        Assert.Equal("edit-proposal.v1", Text(proposal, "schemaVersion"));
        Assert.Equal("proposal", Text(proposal, "decision"));
        Assert.Equal(1, proposal.GetProperty("baseRevision").GetInt32());
        var preview = proposal.GetProperty("preview");
        Assert.Equal(riceId, Text(Row(preview, 0), "id"));
        Assert.Equal(79000, Row(preview, 0).GetProperty("weightMg").GetInt64());
        Assert.Equal(102700, Row(preview, 0).GetProperty("nutrition").GetProperty("kcalMilli").GetInt64());
        Assert.Equal(Row(original, 1).GetRawText(), Row(preview, 1).GetRawText());
        Assert.Equal(Row(original, 2).GetRawText(), Row(preview, 2).GetRawText());
        foreach (var root in new[] { "title", "eatenAtUtc", "diaryDate", "entryTimeZone", "assumptions", "questions" })
            Assert.Equal(original.GetProperty(root).GetRawText(), preview.GetProperty(root).GetRawText());
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);

        var editable = proposal.GetProperty("document").Deserialize<DiaryDocumentInput>(ProposalContracts.StrictJson)!;
        await ProblemAsync(browser.SendAsync(HttpMethod.Patch, path, new
        {
            expectedRevision = 1,
            document = editable with { Title = "Tampered root" },
            proposalToken = Text(proposal, "proposalToken")
        }), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        var saved = await Apply(browser, path, proposal);
        Assert.Equal(2, saved.GetProperty("revision").GetInt32());
        Assert.Equal(preview.GetRawText(), saved.GetProperty("document").GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task ChatChainsOnAnUnappliedPhotoAndExplicitPatchKeepsTheExactPreview()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Photo = (_, _, _) => Task.FromResult(RicePhoto()) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var photo = await JsonAsync(Photo(browser, path, Encode(24, 24, SKEncodedImageFormat.Jpeg)));
        var photoPreview = photo.GetProperty("preview");
        var source = Source(photo);
        var rice = Row(photoPreview, 0);
        var riceId = Text(rice, "id");
        var excluded = Row(photoPreview, 1);
        Assert.False(excluded.GetProperty("included").GetBoolean());
        Assert.Equal("fdc-168878", Text(rice.GetProperty("food"), "foodId"));
        Assert.Equal(new NutritionFields(130000, 28200, 2690, 280), Totals(photoPreview));

        var spoon = await JsonAsync(Chat(browser, path,
            new ChatInput(1, "I only ate two serving spoons of the rice.", SourceProposal: source)));
        var question = AssertClarification(spoon, "need_portion");
        Assert.Equal(riceId, Text(question, "itemId"));
        Assert.Equal(rice.GetProperty("portion").GetRawText(), question.GetProperty("suggestedPortion").GetRawText());
        Assert.Equal(1, fake.Generations);

        var first = await JsonAsync(Chat(browser, path,
            new ChatInput(1, "I only ate 120 g of the rice.", SourceProposal: source)));
        var firstPreview = AssertEdit(first, 120, new(156000, 33840, 3228, 336));
        Assert.NotNull(fake.LastEditDraft);
        Assert.Equal(new Portion(100, "g"), fake.LastEditDraft.Items[0].Portion);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);

        var followUp = new ChatInput(1, "Actually, make that 100 g.", SourceProposal: Source(first));
        AssertClarification(await JsonAsync(Chat(browser, path, followUp)), "choose_item");
        followUp = followUp with { Context = new(SelectedItemId: riceId) };
        AssertClarification(await JsonAsync(Chat(browser, path, followUp with { Message = "Actually, don't make that 100 g." })), "choose_intent");
        AssertClarification(await JsonAsync(Chat(browser, path, followUp with { Message = "Actually, make that 100 g or 120 g." })), "choose_intent");
        var second = await JsonAsync(Chat(browser, path, followUp));
        var secondPreview = AssertEdit(second, 100, new(130000, 28200, 2690, 280));
        Assert.Equal(new Portion(120, "g"), fake.LastEditDraft!.Items[0].Portion);
        Assert.Equal(3, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);

        var saved = await Apply(browser, path, second);
        Assert.Equal(2, saved.GetProperty("revision").GetInt32());
        Assert.Equal(secondPreview.GetRawText(), saved.GetProperty("document").GetRawText());
        await AssertNoMeal(browser);

        JsonElement AssertEdit(JsonElement reply, int grams, NutritionFields expected)
        {
            Assert.Equal("edit-proposal.v1", Text(reply, "schemaVersion"));
            Assert.Equal("proposal", Text(reply, "decision"));
            Assert.Equal(1, reply.GetProperty("baseRevision").GetInt32());
            var edit = Assert.Single(reply.GetProperty("proposal").GetProperty("operations").EnumerateArray());
            Assert.Equal("setPortion", Text(edit, "kind"));
            Assert.Equal(riceId, Text(edit, "itemId"));
            Assert.Equal(new Portion(grams, "g"), edit.GetProperty("portion").Deserialize<Portion>(ProposalContracts.StrictJson));
            Assert.All(Source(reply).Document.Items, item => Assert.Null(item.Id));
            var preview = reply.GetProperty("preview");
            Assert.Equal(2, preview.GetProperty("items").GetArrayLength());
            var revised = Row(preview, 0);
            Assert.Equal(riceId, Text(revised, "id"));
            Assert.Equal((long)grams * 1000, revised.GetProperty("weightMg").GetInt64());
            Assert.Equal(expected, revised.GetProperty("nutrition").Deserialize<NutritionFields>(ProposalContracts.StrictJson));
            Assert.Equal(expected, Totals(preview));
            Assert.Equal(excluded.GetRawText(), Row(preview, 1).GetRawText());
            Assert.Equal(rice.GetProperty("food").GetRawText(), revised.GetProperty("food").GetRawText());
            Assert.Equal(Text(rice, "groupId"), Text(revised, "groupId"));
            var origins = revised.GetProperty("origins");
            Assert.Equal("manual", Text(origins.GetProperty("portion"), "kind"));
            Assert.True(origins.GetProperty("portion").GetProperty("pinned").GetBoolean());
            foreach (var field in new[] { "name", "included", "group", "kcalMilli", "carbsMg", "proteinMg", "fatMg" })
                Assert.Equal(rice.GetProperty("origins").GetProperty(field).GetRawText(), origins.GetProperty(field).GetRawText());
            return preview;
        }
    }

    [Fact]
    public async Task ChainedManualPortionDoesNotRegainEstimateOriginWhenItReturnsToTheSavedAmount()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Photo = (_, _, _) => Task.FromResult(RicePhoto()) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = Lunch.Items.Skip(1).ToArray() });
        var path = PathFor(draft);
        var photo = await JsonAsync(Photo(browser, path, Encode(24, 24, SKEncodedImageFormat.Jpeg)));
        var applied = await Apply(browser, path, photo);
        var original = applied.GetProperty("document");
        var rice = Row(original, 2);
        var riceId = Text(rice, "id");
        Assert.Equal("estimated", Text(rice.GetProperty("origins").GetProperty("portion"), "kind"));
        var first = await JsonAsync(Chat(browser, path, new ChatInput(2, "I only ate 120 g of the rice.")));
        var second = await JsonAsync(Chat(browser, path, new ChatInput(2, "It was 100 g.", new(SelectedItemId: riceId), Source(first))));
        var preview = second.GetProperty("preview");
        Assert.Equal(riceId, Text(Row(preview, 2), "id"));
        Assert.Equal(riceId, Source(second).Document.Items[2].Id);
        Assert.Equal("manual", Text(Row(preview, 2).GetProperty("origins").GetProperty("portion"), "kind"));
        foreach (var index in new[] { 0, 1, 3 })
            Assert.Equal(Row(original, index).GetRawText(), Row(preview, index).GetRawText());
        Assert.Equal(Totals(original), Totals(preview));
        Assert.Equal(applied.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        Assert.Equal(preview.GetRawText(), (await Apply(browser, path, second)).GetProperty("document").GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task UntrustedSourceProposalsAreRejectedBeforeTheModelSeesAnEdit()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Photo = (_, _, _) => Task.FromResult(RicePhoto()) };
        using var app = site.StartWith(Services(fake), Config);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var empty = Lunch with { Items = [] };
        var draft = await CreateDraftAsync(alice, empty);
        var other = PathFor(await CreateDraftAsync(alice, empty));
        var bobsDraft = PathFor(await CreateDraftAsync(bob, empty));
        var path = PathFor(draft);
        var photo = await JsonAsync(Photo(alice, path, Encode(24, 24, SKEncodedImageFormat.Jpeg)));
        var source = Source(photo);
        var input = new ChatInput(1, "I only ate 120 g of the rice.", SourceProposal: source);
        var tampered = source.Document.Items.ToArray();
        tampered[0] = tampered[0] with { Portion = new(900, "g") };
        await RejectToken(alice, path, input with { SourceProposal = source with { Document = source.Document with { Items = tampered } } });
        await RejectToken(alice, path, input with { SourceProposal = source with { Document = source.Document with { Items = [null!] } } });
        await RejectToken(alice, other, input);
        await RejectToken(bob, bobsDraft, input);
        await ProblemAsync(Chat(bob, path, input), HttpStatusCode.NotFound, "not_found");
        foreach (var injected in new object[]
        {
            new { input.BaseRevision, input.Message, sourceProposal = new { source.Document, source.ProposalToken, preview = photo.GetProperty("preview") } },
            new { input.BaseRevision, input.Message, sourceProposal = new { source.Document, source.ProposalToken, messages = new[] { "Untrusted history." } } }
        })
            await ProblemAsync(Chat(alice, path, injected), HttpStatusCode.BadRequest, "invalid_request");
        Assert.Equal(draft.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get, path))).GetRawText());

        var saved = await Apply(alice, path, photo);
        await ProblemAsync(Chat(alice, path, input), HttpStatusCode.Conflict, "draft_revision_conflict");
        await RejectToken(alice, path, input with { BaseRevision = 2 });
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var otherPhoto = await JsonAsync(Photo(alice, other, Encode(24, 24, SKEncodedImageFormat.Jpeg)));
        site.Clock.Advance(TimeSpan.FromMinutes(15));
        await RejectToken(alice, other, input with { SourceProposal = Source(otherPhoto) });
        Assert.Equal(2, fake.Generations); // Only the two photos.
        Assert.Equal(saved.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(alice);
        await AssertNoMeal(bob);

        static Task RejectToken(BrowserClient browser, string path, ChatInput input) =>
            ProblemAsync(Chat(browser, path, input), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
    }

    [Fact]
    public async Task OnlySignedSourceRequestsCanUseTheBoundedDiarySizedChatBody()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with
        {
            Items = Lunch.Items.Concat(Enumerable.Range(1, 15).Select(index =>
                new DiaryItemInput(false, new(1, "g"), Name: new string('雪', 140) + index))).ToArray()
        });
        var path = PathFor(draft);
        var input = new ChatInput(1, "I only ate 120 g of the rice.");
        await ProblemAsync(SendRaw(new string(' ', 8 * 1024) + JsonSerializer.Serialize(input, ProposalContracts.StrictJson)),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        await ProblemAsync(Chat(browser, path, input with { Message = new string('x', 601) }),
            HttpStatusCode.BadRequest, "invalid_request");
        var first = await JsonAsync(Chat(browser, path, input));
        var next = input with { Message = "I only ate 100 g of the rice.", SourceProposal = Source(first) };
        var encoded = JsonSerializer.Serialize(next, ProposalContracts.StrictJson);
        Assert.True(Encoding.UTF8.GetByteCount(encoded) > 8 * 1024);
        await ProblemAsync(SendRaw(new string(' ', 256 * 1024) + encoded, streamed: true),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        await ProblemAsync(Chat(browser, path, next with { SourceProposal = next.SourceProposal! with { ProposalToken = new string('x', 8193) } }),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        var second = await JsonAsync(SendRaw(encoded));
        var preview = second.GetProperty("preview");
        Assert.Equal(new Portion(100, "g"), Row(preview, 0).GetProperty("portion").Deserialize<Portion>(ProposalContracts.StrictJson));
        Assert.Equal(draft.GetProperty("document").GetProperty("items").GetArrayLength(), preview.GetProperty("items").GetArrayLength());
        Assert.Equal(2, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);

        Task<HttpResponseMessage> SendRaw(string json, bool streamed = false) => browser.SendAsync(HttpMethod.Post, path + "/chat",
            change: request => request.Content = streamed
                ? new StreamingJson(json) { Headers = { ContentType = new MediaTypeHeaderValue("application/json") } }
                : new StringContent(json, Encoding.UTF8, "application/json"));
    }

    [Fact]
    public void FullChainedEstimateEvidenceFitsTheExistingTokenLimitAndReconstructsAllIds()
    {
        var protection = new EphemeralDataProtectionProvider();
        var proofs = new ProposalProof(protection, new TestClock());
        var persisted = DiaryEditor.Save(Lunch with { Items = [] }, "Etc/UTC");
        var input = Lunch with
        {
            Items = Enumerable.Range(0, 100).Select(_ => new DiaryItemInput(true, new(1, "g"), Name: "Rice")).ToArray()
        };
        var estimates = Enumerable.Range(0, 100).ToDictionary(i => i, _ =>
            EstimateFields.Name | EstimateFields.Portion | EstimateFields.Included | EstimateFields.Group);
        var (authored, preview, rows) = ProposalProof.Author(input, persisted, persisted, estimates);
        var owner = Guid.NewGuid().ToString();
        var draft = new NomNomCam.Api.Diary.Draft(Guid.NewGuid().ToString(), int.MaxValue, DateTimeOffset.MaxValue, null, persisted);
        var token = proofs.Issue(owner, draft, authored, rows);
        var restored = proofs.Rehydrate(new(authored, token), owner, draft);
        Assert.Equal(preview.Items, restored.Items);

        // The pre-chain v1 proof format remains valid for existing issued photos.
        var protector = protection.CreateProtector("NomNomCam.DiaryProposalAcceptance.v1");
        var legacy = JsonNode.Parse(protector.Unprotect(token))!.AsObject();
        legacy.Remove("packedRows");
        legacy["rows"] = JsonSerializer.SerializeToNode(rows.Take(1).Select(row => new { row.Index, row.ItemId, row.Fields }),
            ProposalContracts.StrictJson);
        var legacyToken = protector.Protect(legacy.ToJsonString());
        Assert.Equal(preview.Items[0], proofs.Rehydrate(new(authored, legacyToken), owner, draft).Items[0]);
    }

    [Fact]
    public async Task SignedRestaurantPortionEditRetainsTheSavedMetadataAndReference()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var food = Assert.Single(RestaurantCatalog.Search("In-N-Out", "Cheeseburger Protein Style").Foods);
        var draft = await CreateDraftAsync(browser, Lunch with
        {
            Items = [new(true, new(1, RestaurantCatalog.ServingUnit), FoodId: food.FoodId, FoodVersion: food.Version)],
            Metadata = new("Cheeseburger", "In-N-Out", "Private notebook description.")
        });
        var original = draft.GetProperty("document");
        var metadata = original.GetProperty("metadata").GetRawText();
        var row = Row(original, 0);
        var path = PathFor(draft);
        var proposal = await JsonAsync(Chat(browser, path, new ChatInput(1, "0.5",
            new("setPortion", Text(row, "id"), new(0.5m, RestaurantCatalog.ServingUnit)))));
        Assert.Equal("proposal", Text(proposal, "decision"));
        Assert.Equal(1, fake.Generations);
        Assert.Null(fake.LastEditMetadata);
        var preview = proposal.GetProperty("preview");
        Assert.Equal(metadata, preview.GetProperty("metadata").GetRawText());
        Assert.Equal(metadata, proposal.GetProperty("document").GetProperty("metadata").GetRawText());
        Assert.Equal(row.GetProperty("food").GetRawText(), Row(preview, 0).GetProperty("food").GetRawText());
        Assert.Equal(140000, Row(preview, 0).GetProperty("nutrition").GetProperty("kcalMilli").GetInt64());

        var editable = proposal.GetProperty("document").Deserialize<DiaryDocumentInput>(ProposalContracts.StrictJson)!;
        await ProblemAsync(browser.SendAsync(HttpMethod.Patch, path, new
        {
            expectedRevision = 1,
            document = editable with { Metadata = editable.Metadata! with { Description = "Changed" } },
            proposalToken = Text(proposal, "proposalToken")
        }), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        var saved = await Apply(browser, path, proposal);
        Assert.Equal(preview.GetRawText(), saved.GetProperty("document").GetRawText());
        Assert.Equal(saved.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task AutoServingSpoonContrastAsksThenMeasuredRepliesProposeOnlyRice()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var created = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(created);
        var draft = await JsonAsync(browser.SendAsync(HttpMethod.Get, path));
        var original = draft.GetProperty("document");
        var rice = Row(original, 0);
        var riceId = Text(rice, "id");
        var revision = draft.GetProperty("revision").GetInt32();

        var reply = await JsonAsync(Chat(browser, path, new
        {
            baseRevision = revision,
            message = "It was two serving spoons of rice, not a cup."
        }));
        var question = AssertClarification(reply, "need_portion");
        Assert.Equal("edit-proposal.v1", Text(reply, "schemaVersion"));
        Assert.Equal(revision, reply.GetProperty("baseRevision").GetInt32());
        Assert.Equal(riceId, Text(question, "itemId"));
        Assert.Equal(rice.GetProperty("portion").GetRawText(), question.GetProperty("suggestedPortion").GetRawText());
        Assert.Equal(new[] { "g", "cup_cooked" }, question.GetProperty("units").EnumerateArray().Select(unit => unit.GetString()));
        Assert.Equal(0, fake.Qualifications);
        Assert.Equal(0, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());

        var measured = new Portion(0.5m, "cup_cooked");
        var measuredContext = new ChatContext("setPortion", riceId, measured);
        var disagreement = await JsonAsync(Chat(browser, path, new ChatInput(revision, "0.75", measuredContext)));
        Assert.Equal(riceId, Text(AssertClarification(disagreement, "need_portion"), "itemId"));
        Assert.Equal(0, fake.Generations);

        ChatInput[] followUps =
        [
            new(revision, "0.5", measuredContext),
            new(revision, "half a cup", new(SelectedItemId: riceId)),
            new(revision, "Actually, half a cup.", new(SelectedItemId: riceId)),
            new(revision, "It was half a cup", new(SelectedItemId: riceId)),
            new(revision, "Set rice to half a cup."),
            new(revision, $"It was half a cup of {Text(rice, "name").ToUpperInvariant()}.")
        ];
        foreach (var followUp in followUps)
        {
            var proposal = await JsonAsync(Chat(browser, path, followUp));
            Assert.Equal("proposal", Text(proposal, "decision"));
            Assert.Equal(revision, proposal.GetProperty("baseRevision").GetInt32());
            Assert.Equal(JsonValueKind.Null, proposal.GetProperty("question").ValueKind);
            Assert.NotEmpty(Text(proposal, "proposalToken"));
            var operation = Assert.Single(proposal.GetProperty("proposal").GetProperty("operations").EnumerateArray());
            Assert.Equal("setPortion", Text(operation, "kind"));
            Assert.Equal(riceId, Text(operation, "itemId"));
            Assert.Equal(measured, operation.GetProperty("portion").Deserialize<Portion>(ProposalContracts.StrictJson));

            var preview = proposal.GetProperty("preview");
            Assert.Equal(3, preview.GetProperty("items").GetArrayLength());
            Assert.Equal(riceId, Text(Row(preview, 0), "id"));
            Assert.Equal(rice.GetProperty("food").GetRawText(), Row(preview, 0).GetProperty("food").GetRawText());
            Assert.Equal(measured, Row(preview, 0).GetProperty("portion").Deserialize<Portion>(ProposalContracts.StrictJson));
            Assert.True(Row(preview, 0).GetProperty("included").GetBoolean());
            Assert.Equal(79000, Row(preview, 0).GetProperty("weightMg").GetInt64());
            Assert.Equal(102700, Row(preview, 0).GetProperty("nutrition").GetProperty("kcalMilli").GetInt64());
            Assert.Equal(Row(original, 1).GetRawText(), Row(preview, 1).GetRawText()); // Pinned curry nutrition.
            Assert.Equal(Row(original, 2).GetRawText(), Row(preview, 2).GetRawText()); // Excluded chutney.
            foreach (var field in new[] { "title", "eatenAtUtc", "diaryDate", "entryTimeZone", "assumptions", "questions" })
                Assert.Equal(original.GetProperty(field).GetRawText(), preview.GetProperty(field).GetRawText());
        }

        Assert.Equal(followUps.Length, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task AutoNeverScopesNegatedAmbiguousOrUnrelatedRequests()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        foreach (var (message, code) in new[]
        {
            ("Don’t set rice to half a cup.", "choose_intent"),
            ("It was two serving spoons of rice, not a cup, and include chutney.", "choose_intent"),
            ("It was two serving spoons of rice and vegetable curry, not a cup.", "choose_item"),
            ("Set rice to half a cup and curry to one portion.", "choose_item"),
            ("I only ate 120 g of the rice and 30 g of curry.", "choose_item"),
            ("I did not eat 120 g of the rice.", "choose_intent"),
            ("I was thinking of rice.", "choose_intent"),
            ("half a cup", "choose_item")
        })
        {
            var question = AssertClarification(await JsonAsync(Chat(browser, path, new { baseRevision = 1, message })), code);
            Assert.Equal(JsonValueKind.Null, question.GetProperty("itemId").ValueKind);
        }

        Assert.Equal(0, fake.Qualifications);
        Assert.Equal(0, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task AutoDoesNotGuessWhichRiceAnAliasMeansAndAcceptsAWholeRowImperative()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider
        {
            Edit = (scope, _) => Task.FromResult(JsonSerializer.Serialize(
                new { operations = new[] { new { kind = scope.Intent, itemId = scope.ItemId } } }, ProposalContracts.StrictJson))
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with
        {
            Items = [.. Lunch.Items, new(true, new(1, "cup"), Name: "Brown rice")]
        });
        var path = PathFor(draft);
        var original = draft.GetProperty("document");
        var brownRice = Row(original, 3);

        AssertClarification(await JsonAsync(Chat(browser, path, new ChatInput(1, "Exclude rice."))), "choose_item");
        Assert.Equal(0, fake.Generations);
        var proposal = await JsonAsync(Chat(browser, path, new ChatInput(1, "Exclude the brown-rice.")));
        Assert.Equal("proposal", Text(proposal, "decision"));
        var operation = Assert.Single(proposal.GetProperty("proposal").GetProperty("operations").EnumerateArray());
        Assert.Equal("exclude", Text(operation, "kind"));
        Assert.Equal(Text(brownRice, "id"), Text(operation, "itemId"));
        Assert.False(Row(proposal.GetProperty("preview"), 3).GetProperty("included").GetBoolean());
        for (var index = 0; index < 3; index++)
            Assert.Equal(Row(original, index).GetRawText(), Row(proposal.GetProperty("preview"), index).GetRawText());
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
    }

    [Fact]
    public async Task AutoNaturalCorrectionReplacesOnlyTheNamedRowAndLeavesUnknownNutrition()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var group = Guid.NewGuid().ToString("D");
        var draft = await CreateDraftAsync(browser, Lunch with
        {
            Items = [.. Lunch.Items, new(false, new(1, "tbsp"), Name: "Thai Basil Leaves", GroupId: group, GroupRole: "component")]
        });
        var path = PathFor(draft);
        var original = draft.GetProperty("document");
        var herb = Row(original, 3);
        var input = new ChatInput(1, "The thai basil leaves are actually cilantro.");

        fake.Edit = (scope, _) => Task.FromResult(ReplacementOperation(scope.ItemId!, "Thai Basil Leaves"));
        await ProblemAsync(Chat(browser, path, input), HttpStatusCode.BadGateway, "ai_invalid_output");
        fake.Edit = (scope, _) => Task.FromResult(ReplacementOperation(scope.ItemId!, "cilantro"));
        var result = await JsonAsync(Chat(browser, path, input));
        Assert.Equal("proposal", Text(result, "decision"));
        var operation = Assert.Single(result.GetProperty("proposal").GetProperty("operations").EnumerateArray());
        Assert.Equal("replaceFood", Text(operation, "kind"));
        Assert.Equal(Text(herb, "id"), Text(operation, "itemId"));
        var preview = result.GetProperty("preview");
        var replacement = Row(preview, 3);
        Assert.Equal("cilantro", Text(replacement, "name"));
        foreach (var preserved in new[] { "id", "portion", "included", "groupId", "groupRole" })
            Assert.Equal(herb.GetProperty(preserved).GetRawText(), replacement.GetProperty(preserved).GetRawText());
        Assert.Equal(JsonValueKind.Null, replacement.GetProperty("food").ValueKind);
        Assert.Equal(new NutritionFields(), replacement.GetProperty("nutrition").Deserialize<NutritionFields>(ProposalContracts.StrictJson));
        for (var index = 0; index < 3; index++)
            Assert.Equal(Row(original, index).GetRawText(), Row(preview, index).GetRawText());
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        var saved = await Apply(browser, path, result);
        Assert.Equal(2, saved.GetProperty("revision").GetInt32());
        Assert.Equal(preview.GetRawText(), saved.GetProperty("document").GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task AutoReplacementClarifiesConflictingOrCompoundRequestsBeforeInference()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with
        {
            Items =
            [
                .. Lunch.Items, new(true, new(1, "cup"), Name: "Brown rice"),
                new(true, new(1, "tbsp"), Name: "Thai basil leaves"),
                new(true, new(1, "tbsp"), Name: "Thai basil leaves")
            ]
        });
        var path = PathFor(draft);
        var riceId = Text(Row(draft.GetProperty("document"), 0), "id");
        foreach (var (message, context, code) in new (string, ChatContext?, string)[]
        {
            ("The Thai basil leaves are actually cilantro.", null, "choose_item"),
            ("Replace rice with tofu.", null, "choose_item"),
            ("Replace brown rice with tofu.", new(SelectedItemId: riceId), "choose_item"),
            ("Replace brown rice with tofu?", null, "choose_intent"),
            ("Do not replace brown rice with tofu.", null, "choose_intent"),
            ("Brown rice is actually tofu and remove the chutney.", null, "choose_intent"),
            ("Brown rice is actually tofu or tempeh.", null, "choose_intent"),
            ("The vegetable curry is actually lentils.", null, "manual_nutrition_pinned")
        })
            AssertClarification(await JsonAsync(Chat(browser, path, new ChatInput(1, message, context))), code);
        Assert.Equal(0, fake.Qualifications);
        Assert.Equal(0, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task AppliedAutoReplacementRecalculatesCatalogTotalsAndScopesTheNextSavedRevision()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider
        {
            Edit = (scope, _) => Task.FromResult(scope.Intent == "replaceFood"
                ? ReplacementOperation(scope.ItemId!, "lentils", "cooked without salt")
                : PortionOperation(scope.ItemId!, scope.Portion!))
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with
        {
            Items = [Lunch.Items[0] with { Portion = new(100, "g") }, .. Lunch.Items.Skip(1)]
        });
        var path = PathFor(draft);
        var original = draft.GetProperty("document");
        var rice = Row(original, 0);
        Assert.Equal(new NutritionFields(330000, 60200, 9690, 4280), Totals(original));

        await ProblemAsync(Chat(browser, path, new ChatInput(1, "Replace rice with lentils.")),
            HttpStatusCode.BadGateway, "ai_invalid_output");
        var result = await JsonAsync(Chat(browser, path, new ChatInput(1, "Replace rice with lentils cooked without salt.")));
        Assert.Equal("proposal", Text(result, "decision"));
        var preview = result.GetProperty("preview");
        var lentils = Row(preview, 0);
        Assert.Equal(Text(rice, "id"), Text(lentils, "id"));
        Assert.Equal("fdc-172421", Text(lentils.GetProperty("food"), "foodId"));
        Assert.True(lentils.GetProperty("included").GetBoolean());
        Assert.Equal(rice.GetProperty("portion").GetRawText(), lentils.GetProperty("portion").GetRawText());
        Assert.Equal(new NutritionFields(316000, 52100, 16020, 4380), Totals(preview));
        for (var index = 1; index < 3; index++)
            Assert.Equal(Row(original, index).GetRawText(), Row(preview, index).GetRawText());
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());

        var saved = await Apply(browser, path, result);
        Assert.Equal(2, saved.GetProperty("revision").GetInt32());
        Assert.Equal(preview.GetRawText(), saved.GetProperty("document").GetRawText());
        var followUp = new ChatInput(1, "Set lentils to 50 g.");
        await ProblemAsync(Chat(browser, path, followUp), HttpStatusCode.Conflict, "draft_revision_conflict");
        Assert.Equal(2, fake.Generations);
        var next = await JsonAsync(Chat(browser, path, followUp with { BaseRevision = 2 }));
        Assert.Equal("proposal", Text(next, "decision"));
        Assert.Equal(2, next.GetProperty("baseRevision").GetInt32());
        Assert.Equal(Text(lentils, "id"), Text(Assert.Single(next.GetProperty("proposal").GetProperty("operations").EnumerateArray()), "itemId"));
        Assert.Equal(new NutritionFields(258000, 42050, 11510, 4190), Totals(next.GetProperty("preview")));
        Assert.Equal(saved.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);

        static NutritionFields? Totals(JsonElement document) =>
            document.GetProperty("totals").Deserialize<NutritionFields>(ProposalContracts.StrictJson);
    }

    [Fact]
    public async Task MistargetedAndMalformedProposalsAreNeverReturnedOrSaved()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        var log = new InferenceLog();
        using var app = site.StartWith(Services(fake, log: log), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var input = Message(draft);
        var rice = input.Context!.SelectedItemId;
        var other = Text(Row(draft.GetProperty("document"), 2), "id");
        var edit = PortionOperation(rice!, new(0.5m, "cup_cooked"));
        var outputs = new (string Output, InferenceOutputStage Stage)[]
        {
            (PortionOperation(other, new(0.5m, "cup_cooked")), InferenceOutputStage.Semantic),
            (PortionOperation(Guid.NewGuid().ToString("D"), new(0.5m, "cup_cooked")), InferenceOutputStage.Semantic),
            (PortionOperation(rice!, new(0.5m, "unqualified spoons")), InferenceOutputStage.Semantic),
            (PortionOperation(rice!, new(0.6m, "cup_cooked")), InferenceOutputStage.Semantic),
            ($$"""{"operations":[{"kind":"include","itemId":"{{rice}}"}]}""", InferenceOutputStage.Semantic),
            (edit.Replace("\"kind\":", "\"origins\":\"model-secret\",\"kind\":", StringComparison.Ordinal), InferenceOutputStage.Schema),
            ("""{"question":"model-secret","operations":[]}""", InferenceOutputStage.Schema),
            ("""{"question":"model-secret","question":"Which row?"}""", InferenceOutputStage.ProposalJson)
        };
        foreach (var (output, stage) in outputs)
        {
            fake.Edit = (_, _) => Task.FromResult(output);
            var problem = await LoggedProblem(Chat(browser, path, input), HttpStatusCode.BadGateway, "ai_invalid_output", log, stage);
            Assert.DoesNotContain("model-secret", problem.GetRawText(), StringComparison.Ordinal);
        }
        Assert.All(log.Rows, row => Assert.DoesNotContain("model-secret", row.Message, StringComparison.Ordinal));
        Assert.Equal(outputs.Length, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        await ProblemAsync(Chat(browser, path, input), HttpStatusCode.TooManyRequests, "ai_quota");
        Assert.Equal(outputs.Length, fake.Generations);
    }

    [Fact]
    public async Task LongProviderDoesNotBlockManualPatchAndLateReplyCannotBeUsed()
    {
        using var site = new IdentityTestSite();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var fake = new FakeProvider
        {
            Edit = async (_, cancellation) =>
            {
                entered.SetResult();
                await release.Task.WaitAsync(cancellation);
                return "not valid JSON";
            }
        };
        var log = new InferenceLog();
        using var app = site.StartWith(Services(fake, log: log), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var pending = Chat(browser, path, Message(draft));
        try
        {
            await entered.Task.WaitAsync(Wait);
            await ProblemAsync(Chat(browser, path, Message(draft)), HttpStatusCode.ServiceUnavailable, "ai_busy");
            var manual = await JsonAsync(browser.SendAsync(HttpMethod.Patch, path,
                new { expectedRevision = 1, document = Lunch with { Title = "New manual title" } }));
            Assert.Equal(2, manual.GetProperty("revision").GetInt32());
        }
        finally
        {
            release.TrySetResult();
        }
        await LoggedProblem(pending, HttpStatusCode.Conflict, "draft_revision_conflict", log, null);
        var current = await JsonAsync(browser.SendAsync(HttpMethod.Get, path));
        Assert.Equal("New manual title", Text(current.GetProperty("document"), "title"));
        Assert.Equal(1m, Row(current.GetProperty("document"), 0).GetProperty("portion").GetProperty("quantity").GetDecimal());
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData("false", "false", "http://127.0.0.1:11434", "local-model:small", null, "ai_disabled")]
    [InlineData("true", "true", "http://127.0.0.1:11434", "local-model:small", null, "ai_cloud_disallowed")]
    [InlineData("true", "false", "http://user:pass@127.0.0.1:11434", "local-model:small", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://8.8.8.8:11434", "local-model:small", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "local-model:small-cloud", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "local-model:small-CLOUD", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "local-model:latest", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "local-model:Latest", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "qwen3.5:Latest", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "owner/qwen3.5:latest", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "qwen3.5", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "Owner/local-model:small", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "owner/Local-model:small", null, "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "qwen3.5:9b-q4_K_M", "sha256:abc", "ai_misconfigured")]
    [InlineData("true", "false", "http://127.0.0.1:11434", "qwen3.5:9b-q4_K_M", " ", "ai_misconfigured")]
    public async Task DisabledOrUnsafeProfilesDoNotCallProvider(string enabled, string cloud, string endpoint, string model,
        string? pin, string code)
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        var config = Config.Where(row => row.Item1 is not (Prefix + "Enabled" or Prefix + "Profiles:test:Endpoint" or
                Prefix + "Profiles:test:Model")).Concat(new[]
            {
                (Prefix + "Enabled", enabled), (Prefix + "CloudAllowed", cloud), (Prefix + "Profiles:test:Endpoint", endpoint),
                (Prefix + "Profiles:test:Model", model)
            });
        if (pin is not null)
            config = config.Append((Prefix + "Profiles:test:Digest", pin));
        using var app = site.StartWith(Services(fake), config.ToArray());
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var status = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/availability"));
        Assert.Equal(code, Text(status.GetProperty("analyzePhoto"), "code"));
        Assert.False(status.GetProperty("proposeEdit").GetProperty("available").GetBoolean());
        Assert.DoesNotContain("user:pass", status.GetRawText(), StringComparison.Ordinal);
        var draft = await CreateDraftAsync(browser, Lunch);
        await ProblemAsync(Chat(browser, PathFor(draft), Message(draft)), HttpStatusCode.ServiceUnavailable, code);
        Assert.Equal(0, fake.Qualifications);
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task AvailabilitySeparatesTextFromVisionAndOfflineCircuitRecoversAfterCooldown()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider
        {
            Qualification = (capability, _) => capability == InferenceCapability.Vision
                ? Task.FromException(new InferenceFailure(InferenceReason.VisionRequired)) : Task.CompletedTask
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var status = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/availability"));
        Assert.Equal("ai_vision_required", Text(status.GetProperty("analyzePhoto"), "code"));
        Assert.False(status.GetProperty("analyzePhoto").TryGetProperty("localModel", out _));
        Assert.Equal("local-model:small", Text(status.GetProperty("proposeEdit"), "localModel"));
        Assert.True(status.GetProperty("proposeEdit").GetProperty("available").GetBoolean());
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        await ProblemAsync(Photo(browser, path, Encode(20, 20, SKEncodedImageFormat.Jpeg), change: r =>
            r.Headers.Add("X-NomNomCam-Expected-Local-Model", "previous-model:small")),
            HttpStatusCode.PreconditionFailed, "local_model_changed");
        foreach (var chat in new[] { "/chat", "/meal-chat" })
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, path + chat, Message(draft),
                r => r.Headers.Add(InferenceSelection.LocalHeader, "previous-model:small")), HttpStatusCode.PreconditionFailed, "local_model_changed");
        await ProblemAsync(Photo(browser, path, Encode(20, 20, SKEncodedImageFormat.Jpeg)),
            HttpStatusCode.ServiceUnavailable, "ai_vision_required");
        Assert.Equal(0, fake.Generations);
        fake.Qualification = (_, _) => Task.FromException(new InferenceFailure(InferenceReason.Unavailable));
        for (var attempt = 0; attempt < 4; attempt++)
            await ProblemAsync(Chat(browser, path, Message(draft)), HttpStatusCode.ServiceUnavailable, "ai_unavailable");
        Assert.Equal(6, fake.Qualifications);
        site.Clock.Advance(TimeSpan.FromSeconds(31));
        fake.Qualification = (_, _) => Task.CompletedTask;
        Assert.Equal("proposal", Text(await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/chat", Message(draft),
            r => r.Headers.Add(InferenceSelection.LocalHeader, "local-model:small"))), "decision"));
        Assert.Equal(7, fake.Qualifications);
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task ClientDisconnectCancelsProviderAndReleasesAdmissionWithoutMutation()
    {
        using var site = new IdentityTestSite();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var providerCancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var requestFinished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var fake = new FakeProvider
        {
            Edit = (_, cancellation) =>
            {
                entered.TrySetResult();
                return AwaitCancellation(providerCancelled, cancellation);
            }
        };
        using var app = site.StartWith(services =>
        {
            Services(fake)(services);
            services.AddSingleton<IStartupFilter>(new ObserveDisconnect(requestFinished));
        }, Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        using var disconnect = new CancellationTokenSource();
        var pending = Chat(browser, path, Message(draft), disconnect.Token);
        await entered.Task.WaitAsync(Wait);
        await disconnect.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
        // The normal chat deadline is longer than these waits; it cannot satisfy this assertion.
        await providerCancelled.Task.WaitAsync(Wait);
        await requestFinished.Task.WaitAsync(Wait);

        fake.Edit = (scope, _) => Task.FromResult(PortionOperation(scope.ItemId!, scope.Portion!));
        Assert.Equal("proposal", Text(await JsonAsync(Chat(browser, path, Message(draft))), "decision"));
        Assert.Equal(2, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task ProviderDeadlineCancelsOngoingWorkWithoutMutation()
    {
        using var site = new IdentityTestSite();
        var stopped = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var fake = new FakeProvider
        {
            Edit = (_, cancellation) => AwaitCancellation(stopped, cancellation)
        };
        var limits = InferenceLimits.Default with { Chat = TimeSpan.FromSeconds(2) };
        using var app = site.StartWith(Services(fake, limits), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        await ProblemAsync(Chat(browser, path, Message(draft)), HttpStatusCode.GatewayTimeout, "ai_timeout");
        Assert.True(stopped.Task.IsCompletedSuccessfully);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData("ResponseLimit", "model-response", "unexpected reply")]
    [InlineData("EnvelopeJson", "model-response", "unexpected reply")]
    [InlineData("Envelope", "model-response", "unexpected reply")]
    [InlineData("Truncated", "truncated", "stopped before finishing")]
    [InlineData("ProposalLimit", "invalid-proposal", "didn’t pass review")]
    [InlineData("ProposalJson", "invalid-proposal", "didn’t pass review")]
    [InlineData("Schema", "invalid-proposal", "didn’t pass review")]
    [InlineData("Semantic", "invalid-proposal", "didn’t pass review")]
    public async Task PhotoOutputRejectionsGiveSafeGuidanceButOversizeUploadsNeverReachInference(
        string stage, string problemKind, string guidance)
    {
        using var site = new IdentityTestSite();
        const string marker = "private-photo-output-marker";
        var example = Example("photo-proposal.v1");
        var output = stage switch
        {
            "ProposalLimit" => new string('x', ProposalContracts.MaxProposalBytes) + marker,
            "ProposalJson" => $"{{\"{marker}\":",
            "Schema" => example.Replace("\"groups\":", $"\"{marker}\":", StringComparison.Ordinal),
            "Semantic" => example.Replace("\"assumptions\": [", $"\"assumptions\": [\"{marker}\",", StringComparison.Ordinal)
                .Replace("\"min\": 0.5", "\"min\": 1.25", StringComparison.Ordinal),
            _ => null
        };
        var outputStage = Enum.Parse<InferenceOutputStage>(stage);
        var fake = new FakeProvider
        {
            Photo = (_, _, _) => output is null
                ? Task.FromException<string>(InferenceFailure.InvalidOutput(outputStage))
                : Task.FromResult(output)
        };
        var log = new InferenceLog();
        using var app = site.StartWith(Services(fake, log: log), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var oversize = await JsonAsync(Photo(browser, path, new byte[PhotoUpload.MaxImageBytes + 1]),
            HttpStatusCode.RequestEntityTooLarge);
        Assert.Equal("request_too_large", Text(oversize, "code"));
        Assert.Equal("about:blank", Text(oversize, "type"));
        Assert.Empty(log.Rows);
        Assert.Equal(0, fake.Qualifications);

        var problem = await LoggedProblem(Photo(browser, path, Encode(24, 24, SKEncodedImageFormat.Jpeg)),
            HttpStatusCode.BadGateway, "ai_invalid_output", log, outputStage);
        Assert.Equal("urn:nomnomcam:problem:photo-review-" + problemKind, Text(problem, "type"));
        Assert.Contains(guidance, Text(problem, "detail"), StringComparison.Ordinal);
        Assert.Contains("keep editing manually", Text(problem, "detail"), StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(marker, problem.GetRawText(), StringComparison.Ordinal);
        Assert.DoesNotContain(marker, Assert.Single(log.Rows).Message, StringComparison.Ordinal);
        Assert.Equal(1, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData("incompleteJson", "ProposalJson")]
    [InlineData("multipleWholeEntries", "Semantic")]
    [InlineData("approximationSymbol", "Semantic")]
    public async Task PhotoPromptGuidesCompatibilityWithoutAcceptingInvalidReplies(string issue, string stage)
    {
        const string model = "qwen3.5:9b-q4_K_M";
        var format = new ProposalContracts().Format(InferenceRoute.AnalyzePhoto);
        var goodOutput = Example("photo-proposal.v1");
        var conflictingProposal = JsonNode.Parse(goodOutput)!;
        var components = conflictingProposal["groups"]![0]!["components"]!;
        components[0]!["role"] = "whole";
        components[1]!["role"] = "whole";
        var invalidOutput = issue switch
        {
            "incompleteJson" => """{"groups":[""",
            "multipleWholeEntries" => conflictingProposal.ToJsonString(),
            "approximationSymbol" => goodOutput.Replace("estimate is approximate without a scale", "estimate is ~1 cup",
                StringComparison.Ordinal),
            _ => throw new ArgumentOutOfRangeException(nameof(issue))
        };
        var calls = 0;
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
        await using var endpoint = builder.Build();
        endpoint.MapGet("/api/tags", () => Results.Json(new { models = new[] { new { model } } }));
        endpoint.MapPost("/api/show", () => Results.Json(new { capabilities = new[] { "completion", "vision" } }));
        endpoint.MapPost("/api/chat", async (HttpRequest request) =>
        {
            using var json = await JsonDocument.ParseAsync(request.Body, cancellationToken: request.HttpContext.RequestAborted);
            var input = json.RootElement;
            var options = input.GetProperty("options");
            if (input.GetProperty("model").GetString() != model || input.GetProperty("stream").GetBoolean() ||
                input.GetProperty("think").GetBoolean() || options.GetProperty("num_ctx").GetInt32() != 4096 ||
                options.GetProperty("num_predict").GetInt32() != 1400 || !JsonElement.DeepEquals(input.GetProperty("format"), format))
                return Results.BadRequest();

            var messages = input.GetProperty("messages");
            if (messages.GetArrayLength() != 2 || Text(messages[0], "role") != "system" || Text(messages[1], "role") != "user")
                return Results.BadRequest();

            var system = Text(messages[0], "content");
            var user = Text(messages[1], "content");
            var attempt = Interlocked.Increment(ref calls);
            // After demonstrating the rejection, this provider fixture follows the guidance in the prompt rather than format.
            var content = attempt > 1 && HasSchema(system) && HasGuidance(system, user) &&
                system.Contains("nutritionEstimate for the entire proposed portion", StringComparison.Ordinal) &&
                !system.Contains("Do not give calorie or macro", StringComparison.OrdinalIgnoreCase) &&
                system.Contains("A group label is not evidence for ingredients.", StringComparison.Ordinal) &&
                user.Contains("Estimate only visible food and drink", StringComparison.Ordinal) ? goodOutput : invalidOutput;
            return Results.Json(new { model, done = true, done_reason = "stop", message = new { role = "assistant", content } });
        });
        await endpoint.StartAsync();

        using var site = new IdentityTestSite();
        var config = Config.ToDictionary(row => row.Item1, row => row.Item2);
        config[Prefix + "Profiles:test:Endpoint"] = endpoint.Urls.Single();
        config[Prefix + "Profiles:test:Model"] = model;
        var log = new InferenceLog();
        using var app = site.StartWith(services => services.AddSingleton<ILogger<InferenceRuntime>>(log),
            config.Select(row => (row.Key, row.Value)).ToArray());
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var image = Encode(24, 24, SKEncodedImageFormat.Jpeg);

        await LoggedProblem(Photo(browser, path, image), HttpStatusCode.BadGateway,
            "ai_invalid_output", log, Enum.Parse<InferenceOutputStage>(stage));
        Assert.Equal(1, Volatile.Read(ref calls));
        var result = await JsonAsync(Photo(browser, path, image));
        Assert.Equal("proposal", Text(result, "decision"));
        var group = Assert.Single(result.GetProperty("proposal").GetProperty("groups").EnumerateArray());
        Assert.Equal("Plated lunch", Text(group, "label"));
        var componentsOut = group.GetProperty("components");
        var portion = componentsOut[0].GetProperty("portion");
        Assert.Equal("cup_cooked", Text(portion, "unit"));
        Assert.Equal(1m, portion.GetProperty("quantity").GetDecimal());
        Assert.Equal(0.5m, portion.GetProperty("range").GetProperty("min").GetDecimal());
        Assert.Equal(1.5m, portion.GetProperty("range").GetProperty("max").GetDecimal());
        Assert.Equal("background", Text(componentsOut[2], "placement"));
        var preview = result.GetProperty("preview");
        Assert.Equal(3, preview.GetProperty("items").GetArrayLength());
        var rice = Row(preview, 0);
        Assert.Equal("fdc-168878", Text(rice.GetProperty("food"), "foodId"));
        Assert.True(rice.GetProperty("included").GetBoolean());
        Assert.All(preview.GetProperty("items").EnumerateArray(), item =>
        {
            Assert.Equal("component", Text(item, "groupRole"));
            Assert.Equal(Text(rice, "groupId"), Text(item, "groupId"));
        });
        Assert.Equal(JsonValueKind.Null, Row(preview, 1).GetProperty("nutrition").GetProperty("kcalMilli").ValueKind);
        Assert.False(Row(preview, 2).GetProperty("included").GetBoolean());
        Assert.False(string.IsNullOrEmpty(Text(result, "proposalToken")));
        Assert.Equal(2, Volatile.Read(ref calls));
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);

        bool HasGuidance(string system, string user) => issue switch
        {
            "multipleWholeEntries" => user.Contains("""Use role "component" for every food.""", StringComparison.Ordinal),
            "approximationSymbol" => system.Contains("Write \"about\" instead of \"~\"", StringComparison.Ordinal),
            _ => true
        };

        bool HasSchema(string system)
        {
            try
            {
                using var json = JsonDocument.Parse(system[(system.LastIndexOf('\n') + 1)..]);
                return JsonElement.DeepEquals(format, json.RootElement);
            }
            catch (JsonException)
            {
                return false;
            }
        }
    }

    [Fact]
    public async Task PinnedReplacementNeedsClarificationAndCatalogReplacementCannotInventFood()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var document = draft.GetProperty("document");
        var rice = Text(Row(document, 0), "id");
        var curry = Text(Row(document, 1), "id");
        var pinned = await JsonAsync(Chat(browser, path, new ChatInput(1, "Replace curry with tofu.", new("replaceFood", curry))));
        Assert.Equal("manual_nutrition_pinned", Text(pinned.GetProperty("question"), "code"));
        Assert.Equal(0, fake.Generations);
        fake.Edit = (_, _) => Task.FromResult($$"""
            {"operations":[{"kind":"replaceFood","itemId":"{{rice}}","food":{"name":"broccoli","preparation":"steamed"} }]}
            """);
        await ProblemAsync(Chat(browser, path, new ChatInput(1, "Replace rice with tofu.", new("replaceFood", rice))),
            HttpStatusCode.BadGateway, "ai_invalid_output");
        fake.Edit = (scope, _) => Task.FromResult(ReplacementOperation(scope.ItemId!, "tofu"));
        var valid = await JsonAsync(Chat(browser, path, new ChatInput(1, "Replace it with tofu.", new("replaceFood", rice))));
        Assert.Equal("proposal", Text(valid, "decision"));
        Assert.Equal(rice, Text(Row(valid.GetProperty("preview"), 0), "id"));
        Assert.Equal("tofu", Text(Row(valid.GetProperty("preview"), 0), "name"));
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
    }

    [Theory]
    [InlineData(SKEncodedImageFormat.Jpeg, "image/jpeg")]
    [InlineData(SKEncodedImageFormat.Png, "image/png")]
    [InlineData(SKEncodedImageFormat.Webp, "image/webp")]
    public async Task SupportedPhotosAreStrippedResizedAndAcceptedWithStableServerIds(SKEncodedImageFormat format, string media)
    {
        var photo = Encode(1650, 660, format);
        if (format == SKEncodedImageFormat.Jpeg)
        {
            byte[] orientation =
            [
                0xFF, 0xE1, 0, 34, 69, 120, 105, 102, 0, 0,
                73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0
            ];
            photo = photo[..2].Concat(orientation).Concat(new byte[] { 0xFF, 0xFE, 0, 15 })
                .Concat("private-notes"u8.ToArray()).Concat(photo[2..]).ToArray();
        }
        using var site = new IdentityTestSite();
        byte[]? sent = null;
        var fake = new FakeProvider
        {
            Photo = (image, _, _) =>
            {
                sent = image.ToArray();
                return Task.FromResult(Example("photo-proposal.v1"));
            }
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var proposal = await JsonAsync(Photo(browser, path, photo, media));
        Assert.Equal("photo-proposal.v1", Text(proposal, "schemaVersion"));
        Assert.Equal("proposal", Text(proposal, "decision"));
        Assert.NotNull(sent);
        Assert.True(sent.AsSpan().StartsWith(new byte[] { 0xFF, 0xD8, 0xFF }));
        Assert.Equal(-1, sent.AsSpan().IndexOf("private-notes"u8));
        Assert.Equal(-1, sent.AsSpan().IndexOf("Exif\0\0"u8));
        using var decoded = SKBitmap.Decode(sent);
        Assert.Equal(format == SKEncodedImageFormat.Jpeg ? (640, 1600) : (1600, 640), (decoded.Width, decoded.Height));
        var preview = proposal.GetProperty("preview");
        var rice = Row(preview, 0);
        Assert.Equal("fdc-168878", Text(rice.GetProperty("food"), "foodId"));
        Assert.Equal("estimated", Text(rice.GetProperty("origins").GetProperty("portion"), "kind"));
        Assert.Equal(JsonValueKind.Null, Row(preview, 1).GetProperty("nutrition").GetProperty("kcalMilli").ValueKind);
        Assert.Equal(JsonValueKind.Null, preview.GetProperty("totals").GetProperty("kcalMilli").ValueKind);
        Assert.False(Row(preview, 2).GetProperty("included").GetBoolean());
        Assert.Equal(Text(rice, "groupId"), Text(Row(preview, 2), "groupId"));
        Assert.Empty((await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetProperty("document").GetProperty("items").EnumerateArray());
        await AssertNoMeal(browser);

        var saved = await Apply(browser, path, proposal);
        Assert.Equal(preview.GetRawText(), saved.GetProperty("document").GetRawText());
        var editable = proposal.GetProperty("document").Deserialize<DiaryDocumentInput>(ProposalContracts.StrictJson)!;
        var items = editable.Items.Select((item, index) => item with { Id = Text(Row(preview, index), "id") }).ToArray();
        items[0] = items[0] with { Portion = new(0.75m, "cup_cooked") };
        var manual = await JsonAsync(browser.SendAsync(HttpMethod.Patch, path,
            new { expectedRevision = 2, document = editable with { Items = items } }));
        var changed = manual.GetProperty("document");
        Assert.Equal("manual", Text(Row(changed, 0).GetProperty("origins").GetProperty("portion"), "kind"));
        Assert.Equal("estimated", Text(Row(changed, 1).GetProperty("origins").GetProperty("portion"), "kind"));
        await AssertNoMeal(browser);
        var receipt = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/confirm", new { expectedRevision = 3 },
            request => request.Headers.Add("Idempotency-Key", "incomplete-photo")));
        var logged = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/meals/" + Text(receipt, "mealId")));
        Assert.Equal(changed.GetRawText(), logged.GetProperty("document").GetRawText());
        Assert.False(logged.GetProperty("hasPhoto").GetBoolean());
    }

    [Theory]
    [InlineData("Steamed White Rice", "Plain steamed rice, likely jasmine or long-grain variety", "g", true)]
    [InlineData("Steamed White Rice", "Plain steamed rice, likely jasmine or long-grain variety", "cup", true)]
    [InlineData("Plain Cooked White Rice", "Cooked white rice", "g", true)]
    [InlineData("White rice grains", "Cooked, plain", "g", true)]
    [InlineData("Steamed jasmine rice", "Cooked, plain", "cup", true)]
    [InlineData("Long-grain rice", "boiled", "g", true)]
    [InlineData("Rice", "Plain steamed white rice", "g", true)]
    [InlineData("Rice", "cooked", "g", false)]
    [InlineData("Steamed White Rice", "Plain steamed rice", "tbsp", false)]
    [InlineData("White rice grains", "Cooked, plain", "portion", false)]
    [InlineData("Steamed Brown Rice", "Plain steamed rice", "cup", false)]
    [InlineData("Brown jasmine rice", "Cooked, plain", "g", false)]
    [InlineData("White Rice", "Fried rice", "g", false)]
    [InlineData("White Rice", "Raw", "g", false)]
    [InlineData("Steamed White Rice with Chicken", "Plain steamed rice", "g", false)]
    [InlineData("White rice grains", "Cooked, plain, with oil", "g", false)]
    [InlineData("Steamed White Rice", "Plain steamed rice, likely jasmine or long-grain variety, with butter", "g", false)]
    [InlineData("Steamed White Rice", "Plain steamed rice, likely jasmine or brown rice", "g", false)]
    public async Task PhotoCatalogMatchRequiresPlainCookedWhiteRice(string name, string preparation, string unit, bool matched)
    {
        using var site = new IdentityTestSite();
        var estimate = unit == "g" ? new PhotoPortion(180, unit, new(160, 200)) : new(1, unit, new(0.75m, 1.25m));
        PhotoComponent backgroundCandidate = unit == "cup"
            ? new("Steamed White Rice", "Plain steamed rice", "background", "component", new(1, "cup"))
            : new("Unidentified drink", "unknown", "background", "component", new(1, "portion"));
        var output = new PhotoProposalV1(
            [new("Plated meal", [new(name, preparation, "plate", "component", estimate), backgroundCandidate])], [], []);
        var fake = new FakeProvider
        {
            Photo = (_, _, _) => Task.FromResult(JsonSerializer.Serialize(output, ProposalContracts.StrictJson))
        };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);

        var result = await JsonAsync(Photo(browser, path, Encode(24, 24, SKEncodedImageFormat.Jpeg)));
        Assert.Equal("proposal", Text(result, "decision"));
        var suggestion = result.GetProperty("proposal").GetProperty("groups")[0].GetProperty("components")[0];
        Assert.Equal(estimate, suggestion.GetProperty("portion").Deserialize<PhotoPortion>(ProposalContracts.StrictJson));
        var preview = result.GetProperty("preview");
        Assert.Equal(2, preview.GetProperty("items").GetArrayLength());
        var rice = Row(preview, 0);
        Assert.True(rice.GetProperty("included").GetBoolean());
        NutritionFields expected = (matched, unit) switch
        {
            (false, _) => new(),
            (true, "cup") => new(205400, 44556, 4250, 442),
            _ => new(234000, 50760, 4842, 504)
        };
        var expectedPortion = new Portion(estimate.Quantity, matched && unit == "cup" ? "cup_cooked" : unit);
        Assert.Equal(expectedPortion, rice.GetProperty("portion").Deserialize<Portion>(ProposalContracts.StrictJson));
        Assert.Equal(expectedPortion, Row(result.GetProperty("document"), 0).GetProperty("portion").Deserialize<Portion>(ProposalContracts.StrictJson));
        if (matched)
            Assert.Equal("fdc-168878", Text(rice.GetProperty("food"), "foodId"));
        else
        {
            Assert.Equal(JsonValueKind.Null, rice.GetProperty("food").ValueKind);
            Assert.Equal(name, Text(rice, "name"));
        }
        Assert.Equal(expected, rice.GetProperty("nutrition").Deserialize<NutritionFields>(ProposalContracts.StrictJson));
        var background = Row(preview, 1);
        Assert.False(background.GetProperty("included").GetBoolean());
        Assert.Equal(JsonValueKind.Null, background.GetProperty("food").ValueKind);
        Assert.Equal(expected, preview.GetProperty("totals").Deserialize<NutritionFields>(ProposalContracts.StrictJson));
        Assert.Equal(1, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task UploadBoundsAndActualSignaturesRejectBeforeProvider()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var jpeg = Encode(16, 16, SKEncodedImageFormat.Jpeg);
        await ProblemAsync(Photo(browser, path, jpeg, "image/heic"), HttpStatusCode.UnsupportedMediaType, "unsupported_image");
        await ProblemAsync(Photo(browser, path, jpeg, "image/png"), HttpStatusCode.UnsupportedMediaType, "unsupported_image");
        await ProblemAsync(Photo(browser, path, jpeg.Concat(jpeg).ToArray()), HttpStatusCode.UnprocessableEntity, "invalid_image");
        await ProblemAsync(Photo(browser, path, jpeg, extra: true), HttpStatusCode.TooManyRequests, "ai_quota");
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await ProblemAsync(Photo(browser, path, jpeg, extra: true), HttpStatusCode.BadRequest, "invalid_multipart");
        await ProblemAsync(Photo(browser, path, new byte[PhotoUpload.MaxImageBytes + 1]),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        var png = Encode(4, 4, SKEncodedImageFormat.Png);
        BinaryPrimitives.WriteInt32BigEndian(png.AsSpan(16), 5000);
        BinaryPrimitives.WriteInt32BigEndian(png.AsSpan(20), 5000);
        BinaryPrimitives.WriteUInt32BigEndian(png.AsSpan(29), Crc(png.AsSpan(12, 17)));
        await ProblemAsync(Photo(browser, path, png, "image/png"), HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        Assert.Equal(0, fake.Qualifications);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SlowUploadsReportTheSameSafeTimeoutWithOrWithoutATransportDeadline(bool transportTimeout)
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        var limits = InferenceLimits.Default with { Upload = TimeSpan.FromMilliseconds(200) };
        using var app = site.StartWith(services =>
        {
            Services(fake, limits)(services);
            services.AddSingleton<IStartupFilter>(new SlowBodyFilter(transportTimeout));
        }, Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        await ProblemAsync(Photo(browser, path, []), HttpStatusCode.RequestTimeout, "ai_input_timeout");
        Assert.Equal(0, fake.Qualifications);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
    }

    private static uint Crc(ReadOnlySpan<byte> bytes)
    {
        var crc = uint.MaxValue;
        foreach (var value in bytes)
        {
            crc ^= value;
            for (int bit = 0; bit < 8; bit++)
                crc = (crc >> 1) ^ ((crc & 1) == 1 ? 0xEDB88320 : 0u);
        }
        return ~crc;
    }

    private static async Task AssertNoMeal(BrowserClient browser) =>
        Assert.Empty((await JsonAsync(browser.SendAsync(HttpMethod.Get, "/meals"))).GetProperty("meals").EnumerateArray());

    private static JsonElement AssertClarification(JsonElement reply, string code)
    {
        Assert.Equal("clarification", Text(reply, "decision"));
        foreach (var field in new[] { "proposal", "preview", "document", "proposalToken" })
            Assert.Equal(JsonValueKind.Null, reply.GetProperty(field).ValueKind);
        var question = reply.GetProperty("question");
        Assert.Equal(code, Text(question, "code"));
        return question;
    }

    private static Task<JsonElement> Apply(BrowserClient browser, string path, JsonElement proposal) =>
        JsonAsync(browser.SendAsync(HttpMethod.Patch, path, new
        {
            expectedRevision = proposal.GetProperty("baseRevision").GetInt32(),
            document = proposal.GetProperty("document"),
            proposalToken = Text(proposal, "proposalToken")
        }));

    internal static string Example(string name) => File.ReadAllText(System.IO.Path.Combine(AppContext.BaseDirectory, "contracts", name + ".json"));
    private static string Text(JsonElement json, string name) => json.GetProperty(name).GetString()!;
    private static JsonElement Row(JsonElement document, int index) => document.GetProperty("items")[index];
    private static NutritionFields Totals(JsonElement preview) =>
        preview.GetProperty("totals").Deserialize<NutritionFields>(ProposalContracts.StrictJson)!;
    private static ChatSourceProposal Source(JsonElement proposal) =>
        new(proposal.GetProperty("document").Deserialize<DiaryDocumentInput>(ProposalContracts.StrictJson)!, Text(proposal, "proposalToken"));
    private static string RicePhoto() => JsonSerializer.Serialize(new PhotoProposalV1(
        [new("Rice", [new("White rice grains", "Cooked, plain", "plate", "component", new(100, "g", new(80, 120))),
            new("Iced tea", "unknown", "background", "component", new(1, "cup"))])], [], []), ProposalContracts.StrictJson);
    private static string PathFor(JsonElement draft) => $"/drafts/{Text(draft, "draftId")}";
    private static ChatInput Message(JsonElement draft) =>
        new(1, "Set the rice to half a cup.", new("setPortion", Text(Row(draft.GetProperty("document"), 0), "id")));

    private static Task<HttpResponseMessage> Chat(BrowserClient browser, string path, object input, CancellationToken cancellation = default) =>
        browser.SendAsync(HttpMethod.Post, path + "/chat", input, cancellation: cancellation);

    private static Task<HttpResponseMessage> Photo(BrowserClient browser, string path, byte[] bytes, string media = "image/jpeg",
        int revision = 1, bool extra = false, Action<HttpRequestMessage>? change = null) =>
        browser.SendAsync(HttpMethod.Post, path + "/analyze", change: request =>
        {
            var body = new MultipartFormDataContent();
            var image = new ByteArrayContent(bytes);
            image.Headers.ContentType = new MediaTypeHeaderValue(media);
            body.Add(image, "image", "synthetic");
            body.Add(new StringContent(revision.ToString(), Encoding.ASCII), "baseRevision");
            if (extra)
                body.Add(new StringContent("unused", Encoding.ASCII), "imageUrl");
            request.Content = body;
            change?.Invoke(request);
        });

    internal static byte[] Encode(int width, int height, SKEncodedImageFormat format)
    {
        using var pixels = new SKBitmap(width, height);
        pixels.Erase(SKColors.Coral);
        using var encoded = pixels.Encode(format, 82);
        return encoded.ToArray();
    }

    private static Action<IServiceCollection> Services(FakeProvider fake, InferenceLimits? limits = null, InferenceLog? log = null) => services =>
    {
        services.RemoveAll<ILocalInference>();
        services.AddSingleton<ILocalInference>(fake);
        if (log is not null)
            services.AddSingleton<ILogger<InferenceRuntime>>(log);
        if (limits is not null)
        {
            services.RemoveAll<InferenceLimits>();
            services.AddSingleton(limits);
        }
    };

    private static async Task<JsonElement> LoggedProblem(Task<HttpResponseMessage> request, HttpStatusCode status,
        string code, InferenceLog log, InferenceOutputStage? stage)
    {
        using var response = await request;
        var requestId = Assert.Single(response.Headers.GetValues("X-Request-ID"));
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        var problem = await JsonAsync(Task.FromResult(response), status);
        Assert.Equal(code, Text(problem, "code"));
        Assert.Equal(requestId, Text(problem, "requestId"));
        Assert.False(problem.TryGetProperty("outputStage", out _));
        var row = Assert.Single(log.Rows, row => Equals(row.Fields["RequestId"], requestId));
        Assert.Equal(code, row.Fields["Outcome"]);
        Assert.Equal(stage, (InferenceOutputStage?)row.Fields["OutputStage"]);
        Assert.Equal(new[] { "ElapsedMs", "Outcome", "OutputStage", "RequestId", "SchemaVersion", "{OriginalFormat}" },
            row.Fields.Keys.Order(StringComparer.Ordinal));
        Assert.Null(row.Error);
        return problem;
    }

    private sealed class InferenceLog : ILogger<InferenceRuntime>
    {
        internal record Row(string Message, Exception? Error, IReadOnlyDictionary<string, object?> Fields);
        internal readonly ConcurrentQueue<Row> Rows = new();

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (state is IEnumerable<KeyValuePair<string, object?>> fields)
                Rows.Enqueue(new(formatter(state, exception), exception, fields.ToDictionary(StringComparer.Ordinal)));
        }
    }

    private static string PortionOperation(string id, Portion portion) => JsonSerializer.Serialize(
        new { operations = new[] { new { kind = "setPortion", itemId = id, portion } } }, ProposalContracts.StrictJson);

    private static string ReplacementOperation(string id, string name, string preparation = "unknown") => JsonSerializer.Serialize(
        new { operations = new[] { new { kind = "replaceFood", itemId = id, food = new { name, preparation } } } }, ProposalContracts.StrictJson);

    private static async Task<string> AwaitCancellation(TaskCompletionSource stopped, CancellationToken cancellation)
    {
        try
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellation);
            return "";
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
        {
            stopped.TrySetResult();
            throw;
        }
    }

    private sealed class ObserveDisconnect(TaskCompletionSource finished) : IStartupFilter
    {
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use(async (http, run) =>
            {
                try
                {
                    await run(http);
                }
                finally
                {
                    if (http.RequestAborted.IsCancellationRequested)
                        finished.TrySetResult();
                }
            });
            next(app);
        };
    }

    private sealed class SlowBodyFilter(bool transportTimeout) : IStartupFilter
    {
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use(async (http, run) =>
            {
                if (!http.Request.Path.Value!.EndsWith("/analyze", StringComparison.Ordinal))
                {
                    await run(http);
                    return;
                }
                using var stalled = new SlowBody(transportTimeout);
                http.Request.Body = stalled;
                await run(http);
            });
            next(app);
        };
    }

    private sealed class SlowBody(bool transportTimeout) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => throw new NotSupportedException();
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            await ReadAsync(buffer.AsMemory(offset, count), cancellationToken);

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (transportTimeout)
                throw new BadHttpRequestException("Synthetic transport timeout.", 408);
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return 0;
        }
    }

    private sealed class StreamingJson(string body) : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            stream.WriteAsync(Encoding.UTF8.GetBytes(body)).AsTask();

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }
    }

    private sealed class FakeProvider : IComparisonInference, IMealChatInference
    {
        private int qualifications, generations;
        internal int Qualifications => Volatile.Read(ref qualifications);
        internal int Generations => Volatile.Read(ref generations);
        internal DiaryDocument? LastEditDraft;
        internal MealMetadata? LastEditMetadata { get; private set; }
        internal Func<InferenceCapability, CancellationToken, Task> Qualification = (_, _) => Task.CompletedTask;
        internal Func<EditScope, CancellationToken, Task<string>> Edit = (scope, _) =>
            Task.FromResult(PortionOperation(scope.ItemId!, scope.Portion!));
        internal Func<MealTurn, CancellationToken, Task<string>> Interpret = (_, _) =>
            throw new InvalidOperationException("The request unexpectedly reached language interpretation.");
        internal Func<InferenceRoute, MealTurn, CancellationToken, Task<string>> Meal = (_, _, _) =>
            throw new InvalidOperationException("The request unexpectedly reached meal chat.");
        internal Func<ReadOnlyMemory<byte>, PhotoContext, CancellationToken, Task<string>> Photo = (_, _, _) =>
            Task.FromResult(Example("photo-proposal.v1"));
        internal Func<ReadOnlyMemory<byte>, ComparisonCandidates, CancellationToken, Task<string>> Review = (_, _, _) =>
            Task.FromResult(JsonSerializer.Serialize(new ComparisonReviewV1("uncertain", ComparisonReview.Unclear, []), ProposalContracts.StrictJson));

        public Task Qualify(OllamaProfile profile, InferenceCapability capability, CancellationToken cancellation)
        {
            Interlocked.Increment(ref qualifications);
            return Qualification(capability, cancellation);
        }

        public Task<string> AnalyzePhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, PhotoContext context, CancellationToken cancellation)
        {
            Interlocked.Increment(ref generations);
            return Photo(image, context, cancellation);
        }

        public Task<string> ProposeEdit(OllamaProfile profile, DiaryDocument draft, string message, EditScope context, CancellationToken cancellation)
        {
            LastEditMetadata = draft.Metadata;
            Interlocked.Increment(ref generations);
            LastEditDraft = draft;
            return Edit(context, cancellation);
        }

        public Task<string> InterpretMeal(OllamaProfile profile, MealTurn turn, CancellationToken cancellation)
        {
            Interlocked.Increment(ref generations);
            return Interpret(turn, cancellation);
        }

        public Task<string> MealChat(OllamaProfile profile, InferenceRoute route, MealTurn turn, CancellationToken cancellation)
        {
            Interlocked.Increment(ref generations);
            return Meal(route, turn, cancellation);
        }

        public Task<string> ReadMenuPhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, CancellationToken cancellation) =>
            throw new NotSupportedException();

        public Task<string> ReviewComparison(OllamaProfile profile, ReadOnlyMemory<byte> image, ComparisonCandidates candidates,
            CancellationToken cancellation)
        {
            Interlocked.Increment(ref generations);
            return Review(image, candidates, cancellation);
        }
    }
}
