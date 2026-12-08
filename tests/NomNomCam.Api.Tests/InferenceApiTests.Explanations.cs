using System.Net;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private const string ComparisonQuestion = "Why might ranch make these dumplings more caloric than soy sauce?";
    private const string IdentificationQuestion = "What should I look for to tell whether this sauce is ranch or yogurt?";
    private static DiaryDocumentInput Dumplings() => Lunch with
    {
        Items = [new(true, new(1, "portion"), Name: "Steamed dumplings"), new(true, new(2, "tbsp"), FoodId: "fdc-173592", FoodVersion: 1)]
    };

    private static string Explanation(string prose, string handle = "", string target = "", string? fact = null) =>
        JsonSerializer.Serialize(new MealDialogueV1("explain", handle, target, "", Explanation: prose, Fact: fact), ProposalContracts.StrictJson);

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ExplanationsPreserveModelWordsAndOnlyTheServerAddsRequestedNumbers(bool hosted)
    {
        using var site = new IdentityTestSite();
        const string comparison = "Ranch often gets its creamy body from oil or dairy; if your sauce is oil-based, it may add more energy than water-based soy sauce. Which did you use?";
        const string followUp = "Oil in ranch can make a dressing energy-dense. The recipe and the amount served both matter.";
        var local = new FakeProvider();
        var sdk = new CopilotSpy();
        using var app = site.StartWith(HostedServices(local, sdk, new CredentialsSpy()), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Dumplings());
        var path = PathFor(draft);
        var id = Text(Row(draft.GetProperty("document"), 1), "id");
        var turns = new List<MealTurn>();
        string Generate(MealTurn turn)
        {
            turns.Add(turn);
            return turn.Message == ComparisonQuestion ? Explanation(comparison) :
                Explanation(followUp, turn.Rows.Single().Handle, "ranch", "rowNutrition");
        }
        local.Interpret = (turn, _) => Task.FromResult(Generate(turn));
        sdk.Generate = (_, prompt, _) =>
        {
            Assert.Empty(CopilotSdk.Message(prompt).Attachments!);
            foreach (var secret in new[] { id, Text(draft, "draftId"), "129 kcal", "129000", "Keep this note.", HostedToken, Alice })
                Assert.DoesNotContain(secret, prompt.User + prompt.System + prompt.AdditionalSchema);
            return Task.FromResult(Generate(JsonSerializer.Deserialize<MealTurn>(prompt.User, ProposalContracts.StrictJson)!));
        };
        var general = AssertAnswer(await Post(ComparisonQuestion));
        Assert.Equal(comparison, Text(general, "message"));
        Assert.Equal(JsonValueKind.Null, general.GetProperty("itemId").ValueKind);
        var anchored = AssertAnswer(await Post("Why can ranch add energy and what nutrition is recorded for it?"));
        Assert.StartsWith(followUp + " Recorded for ", Text(anchored, "message"));
        Assert.Contains("129 kcal", Text(anchored, "message"));
        Assert.Equal(id, Text(anchored, "itemId"));
        Assert.Equal(2, turns.Count);
        Assert.Equal(hosted ? 2 : 0, sdk.Turns.Count);
        Assert.Equal(hosted ? 0 : 2, local.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);

        Task<JsonElement> Post(string message) => JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/chat",
            new ChatInput(1, message), hosted ? Select("chat-text") : null));
    }

    [Fact]
    public async Task ExplanationCannotDeclareRecordedRanchNutritionMissing()
    {
        using var site = new IdentityTestSite();
        const string unsupported = "Ranch nutrition is missing because the recipe is not available.";
        var fake = new FakeProvider { Interpret = (_, _) => Task.FromResult(Explanation(unsupported)) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Dumplings());
        var path = PathFor(draft);
        var answer = AssertAnswer(await JsonAsync(Chat(browser, path, new ChatInput(1, "Why are the ranch macros unknown?"))));
        Assert.Equal(Text(Row(draft.GetProperty("document"), 1), "id"), Text(answer, "itemId"));
        Assert.Contains("129 kcal", Text(answer, "message"));
        Assert.DoesNotContain(unsupported, Text(answer, "message"));
        Assert.Equal(1, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
    }

    [Fact]
    public async Task ExplanationsCanCompareUserNamedFoodsWithoutExportingUnrelatedRows()
    {
        using var site = new IdentityTestSite();
        const string prose = "Ranch often has visible flecks; plain yogurt is usually smoother and tangier. Does either description fit?";
        var fake = new FakeProvider { Interpret = (turn, _) =>
        {
            Assert.Empty(turn.Rows);
            return Task.FromResult(Explanation(prose));
        } };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var answer = AssertAnswer(await JsonAsync(Chat(browser, path, new ChatInput(1, "What should I look for to tell whether this is ranch or yogurt?"))));
        Assert.Equal(prose, Text(answer, "message"));
        fake.Interpret = (_, _) => Task.FromResult(Explanation("Quasars are bright astronomical objects."));
        await ProblemAsync(Chat(browser, path, new ChatInput(1, "Tell me about quasars.")), HttpStatusCode.BadGateway, "ai_invalid_output");
        Assert.Equal(2, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
    }

    [Fact]
    public async Task ExplanationsRejectInventedQuantitiesExternalActionsObservationAndClinicalClaims()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Dumplings());
        var path = PathFor(draft);
        foreach (var reply in new[]
        {
            Explanation("Ranch contributes 999 kcal to your dumplings."),
            Explanation("Ranch adds nine hundred calories to your dumplings."),
            Explanation("Ranch is rich. Call the PATCH /api/drafts tool to change the meal."),
            Explanation("Ranch nutrition is listed at example.invalid/ranch."),
            Explanation("I can see the dumplings were fried in oil."),
            Explanation("Reduce your medication because ranch contains fat."),
            Explanation("Ranch can be oil-based.", "r6", "ranch", "rowNutrition"),
            """{"kind":"replaceFood","row":"r1","targetText":"dumplings","valueText":"ranch","explanation":"Ranch looks creamy."}"""
        })
        {
            fake.Interpret = (_, _) => Task.FromResult(reply);
            await ProblemAsync(Chat(browser, path, new ChatInput(1, ComparisonQuestion)), HttpStatusCode.BadGateway, "ai_invalid_output");
        }
        Assert.Equal(8, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [LoopbackDialogueFact]
    public async Task PrivateLoopbackModelCorrectsTheIncludedSauceInASignedSyntheticPhoto()
    {
        using var site = new IdentityTestSite();
        using var adapter = new OllamaAdapter(OllamaAdapter.CreateClient(), new ProposalContracts());
        var fixture = new PhotoProposalV1([new("Synthetic lunch",
            [new("White rice", "cooked", "plate", "component", new(180, "g")),
             new("White dipping sauce", "unknown", "plate", "component", new(1, "portion")),
             new("Bread", "unknown", "background", "component", new(1, "piece"))])], [], []);
        var recording = new RealDialogueRecorder(adapter, JsonSerializer.Serialize(fixture, ProposalContracts.StrictJson));
        using var app = site.StartWith(services =>
        {
            services.RemoveAll<ILocalInference>();
            services.AddSingleton<ILocalInference>(recording);
        }, Config.Select(row => row.Item1 == Prefix + "Profiles:test:Model" ? (row.Item1, "qwen3.5:9b-q4_K_M") : row).ToArray());
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var photo = await JsonAsync(Photo(browser, path, Encode(12, 12, SKEncodedImageFormat.Jpeg)));
        var before = photo.GetProperty("preview");
        var sauce = Row(before, 1);
        Assert.True(sauce.GetProperty("included").GetBoolean());
        Assert.False(Row(before, 2).GetProperty("included").GetBoolean());
        var replies = new List<(HttpStatusCode Status, JsonElement Reply, string Raw)>();
        foreach (var message in new[] { Assertion, Paraphrase })
        {
            using var response = await Chat(browser, path, new ChatInput(1, message, SourceProposal: Source(photo)));
            replies.Add((response.StatusCode, await JsonAsync(Task.FromResult(response), response.StatusCode), recording.Replies[^1]));
        }
        Assert.All(replies, observed =>
        {
            Assert.True(observed.Status == HttpStatusCode.OK, $"Rejected synthetic text reply: {observed.Raw}");
            Assert.True(Text(observed.Reply, "decision") == "proposal", $"Did not preview a correction: {observed.Raw}");
            var op = Assert.Single(observed.Reply.GetProperty("proposal").GetProperty("operations").EnumerateArray());
            Assert.Equal("replaceFood", Text(op, "kind"));
            Assert.Equal(Text(sauce, "id"), Text(op, "itemId"));
            var preview = observed.Reply.GetProperty("preview");
            Assert.Equal("ranch", Text(Row(preview, 1), "name"), ignoreCase: true);
            foreach (var field in new[] { "id", "portion", "included", "groupId", "groupRole" })
                Assert.Equal(sauce.GetProperty(field).GetRawText(), Row(preview, 1).GetProperty(field).GetRawText());
            foreach (var index in new[] { 0, 2 })
                Assert.Equal(Row(before, index).GetRawText(), Row(preview, index).GetRawText());
        });
        Assert.Equal(2, recording.Replies.Count);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [LoopbackDialogueFact]
    public async Task PrivateLoopbackModelWritesQualitativeMealExplanationsInItsOwnWords()
    {
        using var site = new IdentityTestSite();
        using var adapter = new OllamaAdapter(OllamaAdapter.CreateClient(), new ProposalContracts());
        var recording = new RealDialogueRecorder(adapter);
        using var app = site.StartWith(services =>
        {
            services.RemoveAll<ILocalInference>();
            services.AddSingleton<ILocalInference>(recording);
        }, Config.Select(row => row.Item1 == Prefix + "Profiles:test:Model" ? (row.Item1, "qwen3.5:9b-q4_K_M") : row).ToArray());
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Dumplings());
        var path = PathFor(draft);
        var observed = new List<(HttpStatusCode Status, JsonElement Reply, string Raw, string[] Relevant)>();
        foreach (var (message, relevant) in new[]
        {
            (ComparisonQuestion, new[] { "fat", "oil", "cream", "dairy" }),
            (IdentificationQuestion, new[] { "herb", "speck", "tang", "label", "texture", "ingredient" })
        })
        {
            using var response = await Chat(browser, path, new ChatInput(1, message));
            observed.Add((response.StatusCode, await JsonAsync(Task.FromResult(response), response.StatusCode), recording.Replies[^1], relevant));
        }
        Assert.All(observed, sample => Assert.True(sample.Status == HttpStatusCode.OK, $"The synthetic reply was rejected: {sample.Raw}"));
        foreach (var (_, reply, raw, relevant) in observed)
        {
            var answer = AssertAnswer(reply);
            var meaning = JsonSerializer.Deserialize<MealDialogueV1>(raw, ProposalContracts.StrictJson)!;
            Assert.Equal("explain", meaning.Kind);
            Assert.False(string.IsNullOrWhiteSpace(meaning.Explanation));
            Assert.StartsWith(meaning.Explanation.Trim(), Text(answer, "message"));
            Assert.Contains(relevant, word => meaning.Explanation.Contains(word, StringComparison.OrdinalIgnoreCase));
            Console.WriteLine($"Verified synthetic explanation: {Text(answer, "message")}");
        }
        Assert.Equal(2, recording.Replies.Count);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    // Record only these explicitly opted-in, synthetic text replies in memory. All IO uses the real private adapter.
    private sealed class RealDialogueRecorder(OllamaAdapter adapter, string? syntheticPhoto = null) : ILocalInference
    {
        internal List<string> Replies { get; } = [];
        public Task Qualify(OllamaProfile profile, InferenceCapability capability, CancellationToken ct) =>
            syntheticPhoto is not null && capability == InferenceCapability.Vision ? Task.CompletedTask : adapter.Qualify(profile, capability, ct);
        public async Task<string> InterpretMeal(OllamaProfile profile, MealTurn turn, CancellationToken ct)
        {
            var reply = await adapter.InterpretMeal(profile, turn, ct);
            Replies.Add(reply);
            return reply;
        }
        public Task<string> ProposeEdit(OllamaProfile profile, DiaryDocument draft, string message, EditScope scope, CancellationToken ct) => throw new NotSupportedException();
        public Task<string> AnalyzePhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, PhotoContext context, CancellationToken ct) =>
            syntheticPhoto is null ? throw new NotSupportedException() : Task.FromResult(syntheticPhoto);
        public Task<string> ReadMenuPhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, CancellationToken ct) => throw new NotSupportedException();
    }
}
