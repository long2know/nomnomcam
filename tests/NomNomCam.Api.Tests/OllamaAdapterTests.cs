using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;
using static NomNomCam.Api.Tests.InferenceApiTests;

namespace NomNomCam.Api.Tests;

public sealed class OllamaAdapterTests
{
    private const string DigestKey = "NomNomCam:AI:Profiles:test:Digest";
    private static readonly string Digest = new('a', 64);
    private static readonly OllamaProfile Profile = new("test", new("http://127.0.0.1:11434"), "local-model:small", Digest);

    [Theory]
    [InlineData("qwen3.5:9b-q4_K_M", "qwen3.5:9b-q4_k_m", null)]
    [InlineData("qwen3.5:9b-q4_K_M", "qwen3.5:9b-q4_k_m", "")]
    [InlineData("qwen3.5:latest", "qwen3.5:9b-q4_K_M", null)]
    public async Task TagOnlyProfilesRequireAnExactUniqueLocalTagAndShowCapabilities(string model, string otherTag, string? pin)
    {
        var data = Config.ToDictionary(row => row.Item1, row => (string?)row.Item2);
        data["NomNomCam:AI:Profiles:test:Model"] = model;
        if (pin is not null)
            data[DigestKey] = pin;
        var route = new InferenceProfiles(new ConfigurationBuilder().AddInMemoryCollection(data).Build())[InferenceRoute.AnalyzePhoto];
        Assert.Equal(InferenceReason.Ready, route.Reason);
        var profile = Assert.IsType<OllamaProfile>(route.Profile);
        Assert.Equal(model, profile.Model);

        var responses = new ReplyHandler();
        using var provider = new OllamaAdapter(new HttpClient(responses), new ProposalContracts());
        var ct = CancellationToken.None;
        responses.Tags = Tags(otherTag, Digest);
        await Fails(provider.Qualify(profile, route.Capability, ct), InferenceReason.ModelNotInstalled);
        Assert.Equal("/api/tags", Assert.Single(responses.Requests).Path);
        responses.Tags = $$"""{"models":[{"model":"{{model}}"},{"name":"{{model}}"}]}""";
        await Fails(provider.Qualify(profile, route.Capability, ct), InferenceReason.Unavailable);
        responses.Tags = $$"""{"models":[{"model":"{{model}}","remote_model":"other","digest":"{{Digest}}"}]}""";
        await Fails(provider.Qualify(profile, route.Capability, ct), InferenceReason.ModelNotLocal);
        Assert.Equal(new[] { "/api/tags", "/api/tags", "/api/tags" }, responses.Requests.Select(request => request.Path));
        responses.Tags = Tags(model, Digest);
        responses.Show = """{"capabilities":["completion"]}""";
        await Fails(provider.Qualify(profile, route.Capability, ct), InferenceReason.VisionRequired);
        await provider.Qualify(profile, InferenceCapability.Completion, ct);
        responses.Show = """{"capabilities":["vision"]}""";
        await Fails(provider.Qualify(profile, route.Capability, ct), InferenceReason.CompletionRequired);
        responses.Show = """{"capabilities":["completion","vision"],"remote_host":"https://provider.invalid"}""";
        await Fails(provider.Qualify(profile, route.Capability, ct), InferenceReason.ModelNotLocal);
        responses.Show = """{"capabilities":["completion","vision"]}""";
        await provider.Qualify(profile, route.Capability, ct);
        var showCall = responses.Requests.Last();
        Assert.Equal("/api/show", showCall.Path);
        Assert.Equal(model, showCall.Body.GetProperty("model").GetString());
        responses.Tags = Tags(model);
        await provider.Qualify(profile, route.Capability, ct);
        var proposal = Example("photo-proposal.v1");
        responses.Chat = ChatReply(proposal, model);
        Assert.Equal(proposal, await provider.AnalyzePhoto(profile, new byte[] { 1 }, new(1), ct));
        var chatCall = responses.Requests.Last();
        Assert.Equal("/api/chat", chatCall.Path);
        Assert.Equal(model, chatCall.Body.GetProperty("model").GetString());
        responses.Chat = ChatReply(proposal, otherTag);
        await Fails(provider.AnalyzePhoto(profile, new byte[] { 1 }, new(1), ct),
            InferenceReason.InvalidOutput, InferenceOutputStage.Envelope);
    }

    [Fact]
    public async Task ExplicitPinReportsDigestMismatchUnlessTheInstalledDigestMatches()
    {
        using var site = new IdentityTestSite();
        var responses = new ReplyHandler();
        using var app = site.StartWith(services =>
        {
            services.RemoveAll<ILocalInference>();
            services.AddSingleton<ILocalInference>(sp => new OllamaAdapter(new HttpClient(responses),
                sp.GetRequiredService<ProposalContracts>()));
        }, Config.Append((DigestKey, $"sha256:{Digest}")).ToArray());
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, "pin@example.test");

        await AssertRoutes("ready");
        responses.Requests.Clear();
        foreach (var installed in new[] { new string('b', 64), "sha256:short", null })
        {
            responses.Tags = Tags(Profile.Model, installed);
            await AssertRoutes("ai_model_digest_mismatch");
        }
        Assert.Equal(6, responses.Requests.Count);
        Assert.All(responses.Requests, request => Assert.Equal("/api/tags", request.Path));

        async Task AssertRoutes(string code)
        {
            var status = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/availability"));
            foreach (var route in new[] { "analyzePhoto", "proposeEdit" })
            {
                var result = status.GetProperty(route);
                Assert.Equal(code, result.GetProperty("code").GetString());
                Assert.Equal(code == "ready", result.GetProperty("available").GetBoolean());
            }
        }
    }

    [Fact]
    public async Task WireFormatUsesThePublishedSchemasWithoutChatImagesToolsOrOwnerContext()
    {
        var contracts = new ProposalContracts();
        var responses = new ReplyHandler { Chat = ChatReply(Example("photo-proposal.v1")) };
        using var provider = new OllamaAdapter(new HttpClient(responses), contracts);
        var ct = CancellationToken.None;
        var profile = Profile with { Threads = 3 };
        byte[] image = [0xff, 0xd8, 0xff, 0xd9];
        var photo = await provider.AnalyzePhoto(profile, image, new(3), ct);
        Assert.NotEmpty(contracts.Read<PhotoProposalV1>(InferenceRoute.AnalyzePhoto, photo).Groups);
        var draft = DiaryEditor.Save(new("private draft title", "2026-12-05T00:00:00Z", new(2026, 12, 5),
            [new(true, new(1, "g"), Name: "Cooked rice"), new(true, new(1, "portion"), Name: "unrelated-private-name")]), "Etc/UTC");
        responses.Chat = ChatReply(Example("edit-proposal.v1"));
        var edit = await provider.ProposeEdit(profile, draft, "Change rice to 0.5 g.", new("setPortion", draft.Items[0].Id, new(0.5m, "g")), ct);
        Assert.Equal("setPortion", Assert.Single(contracts.Read<EditProposalV1>(InferenceRoute.ProposeEdit, edit).Operations!).Kind);

        Assert.Equal(2, responses.Requests.Count);
        var (p, t) = (responses.Requests[0], responses.Requests[1]);
        foreach (var request in responses.Requests)
        {
            Assert.Equal("/api/chat", request.Path);
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.False(request.Body.GetProperty("stream").GetBoolean());
            Assert.Equal(Profile.Model, request.Body.GetProperty("model").GetString());
            Assert.Equal(3, request.Body.GetProperty("options").GetProperty("num_thread").GetInt32());
            Assert.False(request.Body.TryGetProperty("tools", out _));
            Assert.False(request.Body.TryGetProperty("context", out _));
            Assert.Equal(2, request.Body.GetProperty("messages").GetArrayLength());
        }
        Assert.True(JsonElement.DeepEquals(contracts.Format(InferenceRoute.AnalyzePhoto), p.Body.GetProperty("format")));
        Assert.True(JsonElement.DeepEquals(contracts.Format(InferenceRoute.ProposeEdit), t.Body.GetProperty("format")));
        Assert.Contains("\"Likely <food>\"", p.Body.GetProperty("messages")[0].GetProperty("content").GetString());
        var photoUser = p.Body.GetProperty("messages")[1];
        Assert.Equal(Convert.ToBase64String(image), Assert.Single(photoUser.GetProperty("images").EnumerateArray()).GetString());
        Assert.DoesNotContain("private draft", p.Body.GetRawText(), StringComparison.Ordinal);
        var editUser = t.Body.GetProperty("messages")[1];
        Assert.False(editUser.TryGetProperty("images", out _));
        using var input = JsonDocument.Parse(editUser.GetProperty("content").GetString()!);
        Assert.Equal(draft.Items[0].Id, input.RootElement.GetProperty("itemId").GetString());
        var system = t.Body.GetProperty("messages")[0].GetProperty("content").GetString()!;
        Assert.Contains($"\"kind\":\"setPortion\",\"itemId\":\"{draft.Items[0].Id}\"", system, StringComparison.Ordinal);
        Assert.Contains("\"portion\":{\"quantity\":0.5,\"unit\":\"g\"}", system, StringComparison.Ordinal);
        Assert.DoesNotContain("unrelated-private-name", t.Body.GetRawText(), StringComparison.Ordinal);
        Assert.DoesNotContain("private draft", t.Body.GetRawText(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task ResponseEnvelopeIsBoundedAndDisallowsToolResponses()
    {
        var responses = new ReplyHandler { Chat = ChatReply(new string('x', 100 * 1024)) };
        using var provider = new OllamaAdapter(new HttpClient(responses), new ProposalContracts());
        var ct = CancellationToken.None;
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct),
            InferenceReason.InvalidOutput, InferenceOutputStage.ResponseLimit);
        responses.Chat = """{"message":""";
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct),
            InferenceReason.InvalidOutput, InferenceOutputStage.EnvelopeJson);
        responses.Chat = $$"""{"model":"{{Profile.Model}}","done":true,"message":{"role":"assistant","tool_calls":[],"content":"{}"} }""";
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct),
            InferenceReason.InvalidOutput, InferenceOutputStage.Envelope);
        responses.Chat = $$"""{"model":"{{Profile.Model}}","done":true,"done_reason":"length","message":{"role":"assistant","thinking":"Unfinished.","content":""} }""";
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct),
            InferenceReason.InvalidOutput, InferenceOutputStage.Truncated);
        responses.Chat = $$"""{"model":"{{Profile.Model}}","done":true,"remote_model":"other","message":{"role":"assistant","content":"{}"} }""";
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct), InferenceReason.ModelNotLocal);
        Assert.Equal(5, responses.Requests.Count);
    }

    [Theory]
    [InlineData("photo", HttpStatusCode.ServiceUnavailable, null)]
    [InlineData("photo", HttpStatusCode.TooManyRequests, "1")]
    [InlineData("menu", HttpStatusCode.ServiceUnavailable, "Mon, 01 Jan 2001 00:00:00 GMT")]
    public async Task GenerationRetriesTheSamePrivateRequestOnceOnTransientRejection(string route, HttpStatusCode status, string? retryAfter)
    {
        var responses = new ReplyHandler();
        responses.EnqueueRejection(status, retryAfter);
        using var provider = new OllamaAdapter(new HttpClient(responses), new ProposalContracts());
        var ct = CancellationToken.None;
        var result = await (route == "photo" ? provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct)
            : provider.ReadMenuPhoto(Profile, new byte[] { 2 }, ct));

        Assert.Equal("""{"question":"Which row?"}""", result);
        Assert.Equal(2, responses.Requests.Count);
        var first = responses.Requests[0];
        var second = responses.Requests[1];
        Assert.Equal(new Uri(Profile.Endpoint, "/api/chat"), first.Uri);
        Assert.Equal(first.Uri, second.Uri);
        Assert.Equal(HttpMethod.Post, second.Method);
        Assert.Equal(Profile.Model, second.Body.GetProperty("model").GetString());
        Assert.True(JsonElement.DeepEquals(first.Body, second.Body));
        if (retryAfter == "1")
            Assert.True(Stopwatch.GetElapsedTime(first.At, second.At) >= TimeSpan.FromSeconds(1));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ChatMakesOnlyOneTextRequestEvenWhenOllamaIsBusy(bool dialogue)
    {
        var contracts = new ProposalContracts();
        var responses = new ReplyHandler();
        responses.EnqueueRejection(HttpStatusCode.ServiceUnavailable, "0");
        using var provider = new OllamaAdapter(new HttpClient(responses), contracts);
        var draft = DiaryEditor.Save(new("Synthetic title", "2026-12-05T00:00:00Z", new(2026, 12, 5),
            [new(true, new(1, "g"), Name: "White dipping sauce")]), "Etc/UTC");
        var turn = new MealTurn("Is the sauce ranch?", [new("r1", "White dipping sauce")]);
        await Fails(dialogue ? provider.InterpretMeal(Profile, turn, CancellationToken.None) :
            provider.ProposeEdit(Profile, draft, "Set it to 2 g.", new("setPortion", draft.Items[0].Id, new(2, "g")), CancellationToken.None),
            InferenceReason.Unavailable);
        var request = Assert.Single(responses.Requests);
        Assert.Equal("/api/chat", request.Path);
        Assert.True(JsonElement.DeepEquals(contracts.Format(dialogue ? InferenceRoute.InterpretMeal : InferenceRoute.ProposeEdit),
            request.Body.GetProperty("format")));
        Assert.False(request.Body.TryGetProperty("tools", out _));
        var messages = request.Body.GetProperty("messages");
        Assert.Equal(2, messages.GetArrayLength());
        Assert.False(messages[1].TryGetProperty("images", out _));
        if (dialogue)
        {
            Assert.Equal(JsonSerializer.Serialize(turn, ProposalContracts.StrictJson), messages[1].GetProperty("content").GetString());
            Assert.DoesNotContain(draft.Items[0].Id, request.Body.GetRawText());
        }
    }

    [Fact]
    public async Task AffirmativeFoodIdentityPinsOnlyTheStatedEvidenceNotAnExplanationOrASecondGeneration()
    {
        var responses = new ReplyHandler();
        var contracts = new ProposalContracts();
        using var provider = new OllamaAdapter(new HttpClient(responses), contracts);
        var draft = DiaryEditor.Save(new("Synthetic", "2026-12-05T00:00:00Z", new(2026, 12, 5),
            [new(true, new(1, "portion"), Name: "White dipping sauce")]), "Etc/UTC");
        foreach (var message in new[] { "The white sipping sauce is ranch.", "Is the white dipping sauce ranch?" })
        {
            var turn = new MealDialogue(draft, new ChatInput(1, message)).Turn;
            await provider.InterpretMeal(Profile, turn, CancellationToken.None);
        }
        Assert.Equal(2, responses.Requests.Count);
        var constrained = responses.Requests[0].Body.GetProperty("format");
        var op = constrained.GetProperty("oneOf")[0].GetProperty("properties");
        Assert.Equal("r1", op.GetProperty("row").GetProperty("const").GetString());
        Assert.Equal("The white sipping sauce", op.GetProperty("targetText").GetProperty("const").GetString());
        Assert.Equal("ranch", op.GetProperty("valueText").GetProperty("const").GetString());
        Assert.DoesNotContain("explanation", constrained.GetRawText());
        Assert.DoesNotContain(draft.Items[0].Id, responses.Requests[0].Body.GetRawText());
        Assert.True(JsonElement.DeepEquals(contracts.Format(InferenceRoute.InterpretMeal), responses.Requests[1].Body.GetProperty("format")));
    }

    [Theory]
    [InlineData("initial")]
    [InlineData("conversation")]
    public async Task MealChatSendsOneBoundedTextOnlyRequestToTheChatProfileEvenWhenBusy(string mode)
    {
        const string model = "chosen-text:small";
        const string prefix = "NomNomCam:AI:";
        var responses = new ReplyHandler { Tags = Tags(model), Show = """{"capabilities":["completion"]}""" };
        responses.EnqueueRejection(HttpStatusCode.ServiceUnavailable, "0");
        using var site = new IdentityTestSite();
        using var app = site.StartWith(services =>
        {
            services.RemoveAll<ILocalInference>();
            services.AddSingleton<ILocalInference>(sp => new OllamaAdapter(new HttpClient(responses), sp.GetRequiredService<ProposalContracts>()));
        }, [.. Config.Where(pair => pair.Item1 != prefix + "Routes:ProposeEdit"), (prefix + "Routes:ProposeEdit", "text"),
            (prefix + "Profiles:text:Driver", "Ollama"), (prefix + "Profiles:text:Endpoint", "http://127.0.0.1:11434"),
            (prefix + "Profiles:text:Model", model)]);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, "text@example.test");
        var document = new DiaryDocumentInput("Private title", "2026-12-05T00:00:00Z", new(2026, 12, 5),
            mode == "initial" ? [] : [new(true, new(1, "g"), Name: "Fries via 123 Private Avenue (47.60, -122.3)")],
            Metadata: new(Description: "EXIF_PRIVATE"));
        var draft = await CreateDraftAsync(browser, document);
        var draftId = draft.GetProperty("draftId").GetString();
        var message = mode == "initial" ? "I had fries and bean dip." : "I ate half the fries.";
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, $"/drafts/{draftId}/meal-chat", new { mode, baseRevision = 1, message }),
            HttpStatusCode.ServiceUnavailable, "ai_unavailable");
        Assert.Equal(new[] { "/api/tags", "/api/show", "/api/chat" }, responses.Requests.Select(r => r.Path));
        var chat = responses.Requests.Last().Body;
        Assert.Equal(model, chat.GetProperty("model").GetString());
        Assert.False(chat.GetProperty("stream").GetBoolean());
        Assert.False(chat.GetProperty("think").GetBoolean());
        Assert.False(chat.TryGetProperty("tools", out _));
        var user = chat.GetProperty("messages")[1];
        Assert.False(user.TryGetProperty("images", out _));
        using var data = JsonDocument.Parse(user.GetProperty("content").GetString()!);
        Assert.Equal(message, data.RootElement.GetProperty("message").GetString());
        var rows = data.RootElement.GetProperty("rows");
        Assert.Equal(mode == "initial" ? 0 : 1, rows.GetArrayLength());
        if (mode == "conversation") Assert.Equal("Fries", rows[0].GetProperty("label").GetString());
        foreach (var secret in new[] { "Private Avenue", "Private title", "EXIF_PRIVATE", "47.60", draftId! })
            Assert.DoesNotContain(secret, chat.GetRawText(), StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ComparisonUsesOneSchemaConstrainedVisionTurnWithoutRetryingABusyModel()
    {
        var responses = new ReplyHandler();
        var contracts = new ProposalContracts();
        using var provider = new OllamaAdapter(new HttpClient(responses), contracts);
        var pair = new ComparisonCandidates([new("Red pepper", new(1, "piece"), true)], [new("Green pepper", new(1, "piece"), true)]);
        byte[] image = [0xff, 0xd8, 0xff, 0xd9];
        responses.EnqueueRejection(HttpStatusCode.ServiceUnavailable, "0");
        await Fails(provider.ReviewComparison(Profile, image, pair, CancellationToken.None), InferenceReason.Unavailable);
        var request = Assert.Single(responses.Requests);
        Assert.Equal("/api/chat", request.Path);
        Assert.False(request.Body.TryGetProperty("tools", out _));
        Assert.True(JsonElement.DeepEquals(contracts.Format(InferenceRoute.ReviewComparison), request.Body.GetProperty("format")));
        var user = request.Body.GetProperty("messages")[1];
        Assert.Equal(Convert.ToBase64String(image), Assert.Single(user.GetProperty("images").EnumerateArray()).GetString());
        Assert.Equal(ComparisonReview.User(pair), user.GetProperty("content").GetString());
    }

    [Fact]
    public async Task TwoTransientRejectionsEndWithoutAThirdSend()
    {
        var responses = new ReplyHandler();
        responses.EnqueueRejection(HttpStatusCode.ServiceUnavailable, "0");
        responses.EnqueueRejection(HttpStatusCode.TooManyRequests, "0");
        using var provider = new OllamaAdapter(new HttpClient(responses), new ProposalContracts());
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), CancellationToken.None), InferenceReason.Unavailable);
        Assert.Equal(2, responses.Requests.Count);
    }

    [Theory]
    [InlineData(HttpStatusCode.TooManyRequests, "3", "busy")]
    [InlineData(HttpStatusCode.ServiceUnavailable, "later", "busy")]
    [InlineData(HttpStatusCode.ServiceUnavailable, "1, 0", "busy")]
    [InlineData(HttpStatusCode.ServiceUnavailable, "0", """{"error":"CUDA error: out of memory"}""")]
    [InlineData(HttpStatusCode.InternalServerError, "0", """{"error":"model requires more system memory"}""")]
    [InlineData(HttpStatusCode.Unauthorized, "0", "unauthorized")]
    [InlineData(HttpStatusCode.RequestTimeout, "0", "timed out")]
    public async Task NonRetryableRejectionsSendOnlyOnce(HttpStatusCode status, string retryAfter, string error)
    {
        var responses = new ReplyHandler();
        responses.EnqueueRejection(status, retryAfter, error);
        using var provider = new OllamaAdapter(new HttpClient(responses), new ProposalContracts());
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), CancellationToken.None), InferenceReason.Unavailable);
        Assert.Equal("/api/chat", Assert.Single(responses.Requests).Path);
    }

    [Fact]
    public async Task QualificationAndConnectionResetsAreNotGenerationRetries()
    {
        var responses = new ReplyHandler { TagsStatus = HttpStatusCode.ServiceUnavailable };
        using var provider = new OllamaAdapter(new HttpClient(responses), new ProposalContracts());
        await Fails(provider.Qualify(Profile, InferenceCapability.Vision, CancellationToken.None), InferenceReason.Unavailable);
        responses.GenerationReplies.Enqueue(_ => Task.FromException<HttpResponseMessage>(new HttpRequestException("Synthetic reset.")));
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), CancellationToken.None), InferenceReason.Unavailable);
        Assert.Equal(new[] { "/api/tags", "/api/chat" }, responses.Requests.Select(request => request.Path));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task OriginalDeadlineStopsAStalledGenerationOrRetryDelay(bool duringDelay)
    {
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var responses = new ReplyHandler();
        responses.GenerationReplies.Enqueue(async token =>
        {
            reached.SetResult();
            if (!duringDelay)
                await Task.Delay(Timeout.InfiniteTimeSpan, token);
            return Rejection(HttpStatusCode.ServiceUnavailable, "2", "busy");
        });
        using var provider = new OllamaAdapter(new HttpClient(responses), new ProposalContracts());
        using var deadline = new CancellationTokenSource();
        var operation = provider.ReadMenuPhoto(Profile, new byte[] { 2 }, deadline.Token);
        await reached.Task.WaitAsync(TimeSpan.FromSeconds(5));
        deadline.CancelAfter(TimeSpan.FromMilliseconds(50));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => operation.WaitAsync(TimeSpan.FromSeconds(4)));
        Assert.Equal("/api/chat", Assert.Single(responses.Requests).Path);
    }

    [Fact]
    public async Task HostAcceptsOnlyTwoActiveAndTwoWaitingJobs()
    {
        var limits = InferenceLimits.Default with { Queue = TimeSpan.FromSeconds(15) };
        using var gate = new InferenceAdmission(new TestClock(), limits);
        var ct = CancellationToken.None;
        using var first = await gate.Enter("a", InferenceRoute.AnalyzePhoto, ct);
        using var second = await gate.Enter("b", InferenceRoute.ProposeEdit, ct);
        using var waiting = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var third = gate.Enter("c", InferenceRoute.AnalyzePhoto, waiting.Token);
        var fourth = gate.Enter("d", null, ct);
        Assert.False(third.IsCompleted);
        Assert.False(fourth.IsCompleted);
        var rejected = await Assert.ThrowsAsync<InferenceFailure>(() => gate.Enter("e", null, ct));
        Assert.Equal(InferenceReason.Busy, rejected.Reason);
        await waiting.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => third);
        first.Dispose();
        using var admitted = await fourth.WaitAsync(TimeSpan.FromSeconds(3), ct);
    }

    [Fact]
    public void MissingConfigurationDoesNotOptIntoEitherRoute()
    {
        var profiles = new InferenceProfiles(new ConfigurationBuilder().Build());
        Assert.Equal(InferenceReason.Disabled, profiles[InferenceRoute.AnalyzePhoto].Reason);
        Assert.Equal(InferenceReason.Disabled, profiles[InferenceRoute.ProposeEdit].Reason);
    }

    [Theory]
    [InlineData("3", true)]
    [InlineData("0", false)]
    [InlineData("17", false)]
    public void OperatorControlsOnlyABoundedWorkerCount(string threads, bool available)
    {
        var data = Config.ToDictionary(row => row.Item1, row => (string?)row.Item2);
        data.Add("NomNomCam:AI:Profiles:test:Threads", threads);
        var profiles = new InferenceProfiles(new ConfigurationBuilder().AddInMemoryCollection(data).Build());
        var chat = profiles[InferenceRoute.ProposeEdit];
        Assert.Equal(available ? InferenceReason.Ready : InferenceReason.Misconfigured, chat.Reason);
        if (available)
            Assert.Equal(3, chat.Profile!.Threads);
        else
            Assert.Null(chat.Profile);
    }

    private static async Task Fails(Task task, InferenceReason reason, InferenceOutputStage? stage = null)
    {
        var error = await Assert.ThrowsAsync<InferenceFailure>(() => task);
        Assert.Equal(reason, error.Reason);
        Assert.Equal(stage, error.OutputStage);
    }

    private static string ChatReply(string content, string? model = null) => JsonSerializer.Serialize(new
    {
        model = model ?? Profile.Model, done = true, message = new { role = "assistant", content }
    });

    private static string Tags(string model, string? digest = null) => digest is null
        ? $$"""{"models":[{"model":"{{model}}"}]}"""
        : $$"""{"models":[{"model":"{{model}}","digest":"{{digest}}"}]}""";

    private static HttpResponseMessage Rejection(HttpStatusCode status, string? retryAfter, string error)
    {
        var response = new HttpResponseMessage(status) { Content = new StringContent(error, Encoding.UTF8, "application/json") };
        if (retryAfter is not null)
            response.Headers.TryAddWithoutValidation("Retry-After", retryAfter);
        return response;
    }

    private sealed class ReplyHandler : HttpMessageHandler
    {
        internal string Tags = OllamaAdapterTests.Tags(Profile.Model, Digest);
        internal string Show = """{"capabilities":["completion","vision"]}""";
        internal string Chat = ChatReply("""{"question":"Which row?"}""");
        internal HttpStatusCode TagsStatus = HttpStatusCode.OK;
        internal readonly List<WireRequest> Requests = [];
        internal readonly Queue<Func<CancellationToken, Task<HttpResponseMessage>>> GenerationReplies = new();

        internal void EnqueueRejection(HttpStatusCode status, string? retryAfter, string error = "busy") =>
            GenerationReplies.Enqueue(_ => Task.FromResult(Rejection(status, retryAfter, error)));

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.AbsolutePath;
            using var json = JsonDocument.Parse(request.Content is null ? "{}" : await request.Content.ReadAsStringAsync(cancellationToken));
            Requests.Add(new(request.RequestUri, request.Method, json.RootElement.Clone(), Stopwatch.GetTimestamp()));
            if (path == "/api/chat" && GenerationReplies.TryDequeue(out var reply))
                return await reply(cancellationToken);
            return new(path == "/api/tags" ? TagsStatus : HttpStatusCode.OK)
            {
                Content = new StringContent(path switch
                {
                    "/api/tags" => Tags,
                    "/api/show" => Show,
                    "/api/chat" => Chat,
                    _ => throw new InvalidOperationException("Unexpected provider operation.")
                }, Encoding.UTF8, "application/json")
            };
        }
    }

    private sealed record WireRequest(Uri Uri, HttpMethod Method, JsonElement Body, long At)
    {
        internal string Path => Uri.AbsolutePath;
    }
}
