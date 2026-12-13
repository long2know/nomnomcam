using System.Net;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private static readonly (string, string)[] AzureConfig = [("NomNomCam:Azure:ApiKey", AzureWire.Key),
        ("NomNomCam:Azure:Deployment", AzureWire.Model), ("NomNomCam:Azure:ResourceName", "fixture"), ("NomNomCam:Azure:ApiVersion", "2025-01-01-preview")];
    private static Action<HttpRequestMessage> Azure(string model = AzureWire.Model) => request =>
    {
        request.Headers.Add(InferenceSelection.ProviderHeader, InferenceSelection.Azure);
        request.Headers.Add(InferenceSelection.ModelHeader, model);
    };

    [Fact]
    public async Task AzureChatOnSignedDraftReturnsValidatedUnappliedProposalsWithoutGitHubOrLocalModel()
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var sdk = new CopilotSpy();
        var creds = new CredentialsSpy();
        var logs = new InferenceLog();
        const string followUp = "What foods are in this?", legacy = "Set the rice to 120 g.";
        var wire = new AzureWire(async (request, ct) =>
        {
            Assert.Equal(AzureWire.FoundryOrigin + "/openai/v1/responses", request.RequestUri!.AbsoluteUri);
            Assert.Equal(AzureWire.Key, Assert.Single(request.Headers.GetValues("api-key")));
            var raw = await request.Content!.ReadAsStringAsync(ct);
            foreach (var forbidden in new[] { "PRIVATE_DRAFT_NOTE", "Keep this note.", "proposalToken", "latitude", "eatenAtUtc", Alice, AzureWire.Key })
                Assert.DoesNotContain(forbidden, raw);
            using var json = JsonDocument.Parse(raw);
            var body = json.RootElement;
            Assert.False(body.GetProperty("store").GetBoolean());
            Assert.Equal(AzureWire.Model, Text(body, "model"));
            using var user = JsonDocument.Parse(Text(body.GetProperty("input")[1], "content"));
            var turn = user.RootElement;
            if (Text(turn, "message") == legacy)
            {
                Assert.Equal("setPortion", Text(turn, "intent"));
                return AzureWire.Reply(PortionOperation(Text(turn, "itemId"), new(120, "g")), true);
            }
            Assert.Equal(new[] { "message", "rows" }, turn.EnumerateObject().Select(p => p.Name));
            if (Text(turn, "message") == Narrative)
            {
                Assert.Empty(turn.GetProperty("rows").EnumerateArray());
                return AzureWire.Reply(ParsedLunch, true);
            }
            Assert.Equal(followUp, Text(turn, "message"));
            Assert.DoesNotContain("ranch dressing", turn.GetRawText());
            return AzureWire.Reply("""{"kind":"mealContents","row":"","targetText":"","valueText":""}""", true);
        });
        using var app = site.StartWith(services =>
        {
            HostedServices(local, sdk, creds)(services);
            services.AddSingleton<ILogger<InferenceRuntime>>(logs);
            services.AddHttpClient(AzureChatRequest.ClientName).ConfigurePrimaryHttpMessageHandler(() => wire);
        }, [.. AzureConfig, ("NomNomCam:Azure:Endpoint", AzureWire.FoundryOrigin)]); // No Ollama configuration, GitHub client ID or GitHub grant.
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var status = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/azure-chat"));
        Assert.Equal("ready", Text(status, "code"));
        var deployment = Text(status, "deployment");
        Assert.Equal(AzureWire.Model, deployment);
        Assert.Equal(new[] { "code", "deployment", "guidance" }, status.EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal));
        Assert.DoesNotContain(AzureWire.Key, status.GetRawText());
        Assert.DoesNotContain(AzureWire.FoundryResource, status.GetRawText());
        Assert.Equal(0, wire.Calls);
        var selection = Azure(deployment);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [], Metadata = new(Description: "PRIVATE_DRAFT_NOTE") });
        var path = PathFor(draft);
        var proposal = await JsonAsync(MealTurnRequest(browser, path, Narrative, mode: "initial", headers: selection));
        Assert.Equal("proposal", Text(proposal, "decision"));
        Assert.Equal("initialItems", Text(proposal.GetProperty("proposal"), "kind"));
        Assert.Equal(new[] { "burger", "steak fries", "ranch dressing" },
            proposal.GetProperty("preview").GetProperty("items").EnumerateArray().Select(i => Text(i, "name")));
        var source = Source(proposal);
        Assert.NotEmpty(source.ProposalToken);
        var answer = await JsonAsync(MealTurnRequest(browser, path, followUp, source, headers: selection));
        Assert.Contains("steak fries", Text(AssertAnswer(answer), "message"));

        var saved = await CreateDraftAsync(browser, Lunch);
        var savedPath = PathFor(saved);
        var input = Message(saved) with { Message = legacy };
        var correction = await JsonAsync(browser.SendAsync(HttpMethod.Post, savedPath + "/chat", input, selection));
        var op = Assert.Single(correction.GetProperty("proposal").GetProperty("operations").EnumerateArray());
        Assert.Equal(input.Context!.SelectedItemId, Text(op, "itemId"));
        Assert.Equal(120, op.GetProperty("portion").GetProperty("quantity").GetDecimal());
        foreach (var reply in new[] { proposal, answer, correction })
        {
            var hosted = reply.GetProperty("hosted");
            Assert.Equal(new[] { "source", "model" }, hosted.EnumerateObject().Select(p => p.Name));
            Assert.Equal(("azure-openai", AzureWire.Model), (Text(hosted, "source"), Text(hosted, "model")));
        }
        var localTotals = await JsonAsync(MealTurnRequest(browser, savedPath, "Calculate nutrition", headers: selection));
        AssertAnswer(localTotals);
        Assert.False(localTotals.TryGetProperty("hosted", out _));
        Assert.Equal(3, wire.Calls);
        Assert.All(logs.Rows, row =>
        {
            Assert.Contains("Azure OpenAI", row.Message);
            Assert.DoesNotContain(AzureWire.Key, row.Message);
            Assert.DoesNotContain(AzureWire.FoundryResource, row.Message);
            Assert.DoesNotContain(Narrative, row.Message);
        });
        Assert.Equal(0, local.Generations + local.Qualifications);
        Assert.Empty(sdk.Opened);
        Assert.Empty(creds.Owners);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        Assert.Equal(saved.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, savedPath))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task AzureChatRejectsWrongDeploymentMixedHeadersOtherOperationsAndInvalidAuthorizationBeforeAnyProvider()
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var sdk = new CopilotSpy();
        var wire = new AzureWire((_, _) => throw new InvalidOperationException("Unexpected Azure call"));
        using var app = site.StartWith(services =>
        {
            HostedServices(local, sdk, null)(services);
            services.AddHttpClient(AzureChatRequest.ClientName).ConfigurePrimaryHttpMessageHandler(() => wire);
        }, [.. Config, .. AzureConfig]);
        using var guest = IdentityTestSite.Browser(app);
        await guest.BootstrapAsync();
        await ProblemAsync(guest.SendAsync(HttpMethod.Get, "/inference/azure-chat"), HttpStatusCode.Unauthorized, "authentication_required");
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var path = PathFor(await CreateDraftAsync(alice, Lunch));
        await ProblemAsync(MealTurnRequest(bob, path, Narrative, headers: Azure()), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(MealTurnRequest(guest, path, Narrative, headers: Azure()), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(MealTurnRequest(alice, path, Narrative, headers: r => { Azure()(r); r.Headers.Remove("X-CSRF-Token"); }),
            HttpStatusCode.Forbidden, "invalid_csrf");
        await ProblemAsync(MealTurnRequest(alice, path, Narrative, revision: 2, headers: Azure()), HttpStatusCode.Conflict, "draft_revision_conflict");
        await ProblemAsync(MealTurnRequest(alice, path, Narrative, headers: Azure("GPT-6.2-sol")), HttpStatusCode.UnprocessableEntity, "azure_deployment_changed");
        foreach (var (name, value) in new[] { (InferenceSelection.SourceHeader, "personal"), (InferenceSelection.LocalHeader, "local-model:small"),
            (InferenceSelection.EffortHeader, "low"), (InferenceSelection.ProviderHeader, "github-copilot"), (InferenceSelection.ModelHeader, "other") })
            await ProblemAsync(MealTurnRequest(alice, path, Narrative, headers: r => { Azure()(r); r.Headers.Add(name, value); }),
                HttpStatusCode.BadRequest, "invalid_inference_selection");
        var image = Encode(24, 24, SKEncodedImageFormat.Jpeg);
        await ProblemAsync(Photo(bob, path, image, change: Azure()), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(Photo(alice, path, image, revision: 2, change: Azure()), HttpStatusCode.Conflict, "draft_revision_conflict");
        await ProblemAsync(Photo(alice, path, image, change: Azure("stale")), HttpStatusCode.UnprocessableEntity, "azure_deployment_changed");
        await ProblemAsync(Photo(alice, path, image, change: r => { Azure()(r); r.Headers.Add(InferenceSelection.SourceHeader, "personal"); }),
            HttpStatusCode.BadRequest, "invalid_inference_selection");
        foreach (var route in new[] { path + "/venue", path + "/nutrition-review", path + "/confirm", "/foods/barcode",
            "/inference/menu-photo", "/inference/recipe-text", "/inference/recipe-photo", "/inference/food-aliases",
            "/food-research/google", "/food-research/copilot/references" })
            await ProblemAsync(alice.SendAsync(HttpMethod.Post, route, new { }, Azure()), HttpStatusCode.BadRequest, "invalid_inference_selection");
        Assert.Equal(0, wire.Calls + local.Generations + local.Qualifications);
        Assert.Empty(sdk.Opened);
        await AssertNoMeal(alice);
    }

    [Theory]
    [InlineData(AzureWire.Model, "2025-01-01-preview", "", "/openai/v1/responses", true)]
    [InlineData("vision-alias", "2024-10-21", "", "/openai/deployments/vision-alias/chat/completions?api-version=2024-10-21", false)]
    [InlineData("vision-alias", "v1", "", "/openai/v1/chat/completions", false)]
    [InlineData("vision-alias", "2025-01-01-preview", "responses", "/openai/v1/responses", true)]
    [InlineData(AzureWire.Model, "2025-01-01-preview", "chat-completions", "/openai/deployments/gpt-6.2-sol/chat/completions?api-version=2025-01-01-preview", false)]
    public async Task AzurePhotoAndAdvisorySendOnlySanitizedPixelsAndVerifiedDifferences(string model, string version, string mode, string endpoint, bool responses)
    {
        using var site = new IdentityTestSite();
        var photo = FixturePhotoWithMetadata();
        Assert.True(photo.AsSpan().IndexOf("Exif\0\0"u8) > 0);
        using var input = new PhotoUpload(1, "image/jpeg", new MemoryStream(photo.ToArray(), 0, photo.Length, true, true));
        var clean = input.Sanitize(default);
        var prompts = new InferencePrompts(new ProposalContracts());
        var expected = prompts.AnalyzePhoto(clean, new(24));
        var first = responses ? "Red pepper" : "Green pepper";
        var second = responses ? "Green pepper" : "Red pepper";
        var differences = new ComparisonCandidates([new(first, new(1, "piece"), true)], [new(second, new(1, "piece"), true)]);
        var local = new FakeProvider { Photo = (_, _, _) => Task.FromResult(PepperEstimate("Green pepper")) };
        var sdk = new CopilotSpy();
        var logs = new InferenceLog();
        var wire = new AzureWire(async (request, ct) =>
        {
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal(AzureWire.Origin + endpoint, request.RequestUri!.AbsoluteUri);
            Assert.Equal(AzureWire.Key, Assert.Single(request.Headers.GetValues("api-key")));
            var raw = await request.Content!.ReadAsStringAsync(ct);
            using var json = JsonDocument.Parse(raw);
            var body = json.RootElement;
            Assert.Equal(model, Text(body, "model"));
            string[] fields = responses ? ["input", "max_output_tokens", "model", "store", "stream", "text"] :
                ["max_completion_tokens", "messages", "model", "response_format", "stream"];
            Assert.Equal(fields, body.EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal));
            if (responses) Assert.False(body.GetProperty("store").GetBoolean());
            Assert.False(body.GetProperty("stream").GetBoolean());
            var messages = body.GetProperty(responses ? "input" : "messages");
            Assert.Equal(new[] { "system", "user" }, messages.EnumerateArray().Select(m => Text(m, "role")));
            Assert.Equal(expected.System, Text(messages[0], "content"));
            var parts = messages[1].GetProperty("content");
            Assert.Equal(new[] { responses ? "input_text" : "text", responses ? "input_image" : "image_url" },
                parts.EnumerateArray().Select(p => Text(p, "type")));
            Assert.Equal(expected.User, Text(parts[0], "text"));
            var url = responses ? Text(parts[1], "image_url") : Text(parts[1].GetProperty("image_url"), "url");
            const string prefix = "data:image/jpeg;base64,";
            Assert.StartsWith(prefix, url);
            var sent = Convert.FromBase64String(url[prefix.Length..]);
            Assert.Equal(clean.ToArray(), sent);
            Assert.True(sent.AsSpan().IndexOf("Exif\0\0"u8) < 0 && sent.AsSpan().IndexOf("fixture-notes"u8) < 0);
            using var decoded = SKBitmap.Decode(sent);
            Assert.Equal((640, 1600), (decoded.Width, decoded.Height));
            foreach (var excluded in new[] { AzureWire.Key, "synthetic", "private-fixture-description", "Keep this note.", "proposalToken", "Common tea", Alice, "latitude", "eatenAtUtc" })
                Assert.DoesNotContain(excluded, raw);
            return AzureWire.Reply(expected.User == ComparisonReview.User(differences)
                ? JsonSerializer.Serialize(new ComparisonReviewV1("a", ComparisonReview.Names, []), ProposalContracts.StrictJson)
                : PepperEstimate("Red pepper"), responses);
        });
        using var app = site.StartWith(services =>
        {
            HostedServices(local, sdk, null)(services);
            services.AddSingleton<ILogger<InferenceRuntime>>(logs);
            services.AddHttpClient(AzureChatRequest.ClientName).ConfigurePrimaryHttpMessageHandler(() => wire);
        }, [.. Config, ("NomNomCam:Azure:ResourceName", "fixture"), ("NomNomCam:Azure:ApiKey", AzureWire.Key),
            ("NomNomCam:Azure:Deployment", model), ("NomNomCam:Azure:ApiVersion", version), ("NomNomCam:Azure:ApiMode", mode)]);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [], Metadata = new(Description: "private-fixture-description") });
        var path = PathFor(draft);
        var a = await JsonAsync(Photo(browser, path, photo, change: responses ? Azure(model) : null));
        var b = await JsonAsync(Photo(browser, path, photo, change: responses ? null : Azure(model)));
        var azure = responses ? a : b;
        Assert.Equal("proposal", Text(azure, "decision"));
        Assert.Equal("Red pepper", Text(Row(azure.GetProperty("preview"), 0), "name"));
        Assert.NotEmpty(Source(azure).ProposalToken);
        expected = prompts.ReviewComparison(clean, differences);
        var result = await JsonAsync(Compare(browser, path, photo, Source(a), Source(b), change: Azure(model)));
        Assert.Equal(("a", ComparisonReview.Names), (Text(result, "recommendation"), Text(result, "reason")));
        foreach (var reply in new[] { azure, result })
        {
            var hosted = reply.GetProperty("hosted");
            Assert.Equal(new[] { "source", "model" }, hosted.EnumerateObject().Select(p => p.Name));
            Assert.Equal(("azure-openai", model), (Text(hosted, "source"), Text(hosted, "model")));
        }
        Assert.Equal((2, 1), (wire.Calls, local.Generations));
        Assert.Empty(sdk.Opened);
        foreach (var row in logs.Rows)
            foreach (var excluded in new[] { AzureWire.Key, model, "Red pepper", "private-fixture-description", Text(azure, "proposalToken"), Convert.ToBase64String(clean.Span) })
                Assert.DoesNotContain(excluded, row.Message);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData(true, HttpStatusCode.UnprocessableEntity, "azure_image_rejected")]
    [InlineData(false, HttpStatusCode.BadGateway, "ai_invalid_output")]
    public async Task AzurePhotoFailureRejectsUnusableReviewWithoutTextRetryOrMutation(bool rejectImage, HttpStatusCode status, string code)
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var wire = new AzureWire((_, _) => Task.FromResult(rejectImage
            ? new(HttpStatusCode.BadRequest) { Content = new StringContent("PRIVATE_PROVIDER_DETAIL") }
            : AzureWire.Reply("""{"confirmed":true,"hosted":{"source":"personal","model":"spoof"}}""", true)));
        using var app = site.StartWith(services =>
        {
            Services(local)(services);
            services.AddHttpClient(AzureChatRequest.ClientName).ConfigurePrimaryHttpMessageHandler(() => wire);
        }, AzureConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var failure = await JsonAsync(Photo(browser, path, FixturePhotoWithMetadata(), change: Azure()), status);
        Assert.Equal(code, Text(failure, "code"));
        Assert.DoesNotContain("PRIVATE_PROVIDER_DETAIL", failure.GetRawText());
        Assert.Equal((1, 0), (wire.Calls, local.Generations));
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AzurePhotoDoesNotReleaseAReviewAfterLogoutOrRevisionChange(bool logout)
    {
        using var site = new IdentityTestSite();
        var sent = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var wire = new AzureWire(async (_, ct) =>
        {
            sent.SetResult();
            await release.Task.WaitAsync(ct);
            return AzureWire.Reply(PepperEstimate("Red pepper"), true);
        });
        using var app = site.StartWith(s => s.AddHttpClient(AzureChatRequest.ClientName).ConfigurePrimaryHttpMessageHandler(() => wire), AzureConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var response = Photo(browser, path, FixturePhotoWithMetadata(), change: Azure());
        try
        {
            await sent.Task.WaitAsync(TimeSpan.FromSeconds(10));
            if (logout)
            {
                using var revoked = await browser.SendAsync(HttpMethod.Post, "/auth/sign-out");
                Assert.Equal(HttpStatusCode.NoContent, revoked.StatusCode);
            }
            else
                draft = await JsonAsync(browser.SendAsync(HttpMethod.Patch, path, new { expectedRevision = 1, document = Lunch with { Title = "Hand edit" } }));
        }
        finally { release.SetResult(); }
        await ProblemAsync(response, logout ? HttpStatusCode.Unauthorized : HttpStatusCode.Conflict,
            logout ? "authentication_required" : "draft_revision_conflict");
        Assert.Equal(1, wire.Calls);
        if (logout)
        {
            site.Clock.Advance(TimeSpan.FromMinutes(1));
            await SignInAsync(browser, site.Mail, Alice);
        }
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task AzureChatDatedDeploymentKeepsModelProseButRejectsInvalidOutputAndRedactsProviderErrors()
    {
        using var site = new IdentityTestSite();
        const string model = "operator_alias", prose = "Ranch often gets its creamy body from oil or dairy. Soy sauce is usually thinner.";
        var sdk = new CopilotSpy();
        var local = new FakeProvider();
        var calls = 0;
        var wire = new AzureWire(async (request, ct) =>
        {
            Assert.Equal(AzureWire.Origin + "/openai/deployments/operator_alias/chat/completions?api-version=2025-01-01-preview", request.RequestUri!.AbsoluteUri);
            using var json = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            Assert.Equal(model, Text(json.RootElement, "model"));
            var message = Text(json.RootElement.GetProperty("messages")[1], "content");
            Assert.Contains(ComparisonQuestion, message);
            Assert.DoesNotContain("Steamed dumplings", message);
            return ++calls switch {
                1 => AzureWire.Reply(Explanation(prose), false),
                2 => AzureWire.Reply("""{"kind":"replaceEverything","confirmed":true}""", false),
                _ => new HttpResponseMessage(HttpStatusCode.Unauthorized) { Content = new StringContent("PRIVATE_PROVIDER_DETAIL " + AzureWire.Key) }
            };
        });
        using var app = site.StartWith(services =>
        {
            HostedServices(local, sdk, null)(services);
            services.AddHttpClient(AzureChatRequest.ClientName).ConfigurePrimaryHttpMessageHandler(() => wire);
        }, [.. Config, .. AzureConfig.Where(pair => pair.Item1 != "NomNomCam:Azure:Deployment"), ("NomNomCam:Azure:Deployment", model)]);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Dumplings());
        var path = PathFor(draft);
        Task<HttpResponseMessage> Ask() => browser.SendAsync(HttpMethod.Post, path + "/chat", new ChatInput(1, ComparisonQuestion), Azure(model));
        var reply = await JsonAsync(Ask());
        Assert.Equal(prose, Text(AssertAnswer(reply), "message"));
        Assert.Equal(model, Text(reply.GetProperty("hosted"), "model"));
        await ProblemAsync(Ask(), HttpStatusCode.BadGateway, "ai_invalid_output");
        var failure = await JsonAsync(Ask(), HttpStatusCode.ServiceUnavailable);
        Assert.Equal("azure_authentication_failed", Text(failure, "code"));
        foreach (var secret in new[] { AzureWire.Key, AzureWire.Origin, "PRIVATE_PROVIDER_DETAIL", ComparisonQuestion })
            Assert.DoesNotContain(secret, failure.GetRawText());
        Assert.Equal(3, wire.Calls);
        Assert.Equal(0, local.Generations + local.Qualifications);
        Assert.Empty(sdk.Opened);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData(null, "", "NOMNOMCAM_AZURE_OPENAI_API_KEY")]
    [InlineData("Deployment", "", "deployment name")]
    [InlineData("Endpoint", AzureWire.FoundryOrigin + "/openai/v1", "NOMNOMCAM_AZURE_OPENAI_ENDPOINT")]
    [InlineData("ApiMode", "private-protocol", "NOMNOMCAM_AZURE_OPENAI_API_MODE")]
    [InlineData("ApiVersion", "2025-02-31-preview", "API version")]
    public async Task MissingOrInvalidAzureConfigDisablesOnlyAzureAndStatusNeverDisclosesValues(string? field, string value, string guidance)
    {
        using var site = new IdentityTestSite();
        var setting = $"NomNomCam:Azure:{field}";
        (string, string)[] config = field is null ? [] : [.. AzureConfig.Where(pair => pair.Item1 != setting), (setting, value)];
        var code = field is null ? "azure_not_configured" : "azure_misconfigured";
        var local = new FakeProvider();
        var wire = new AzureWire((_, _) => throw new InvalidOperationException("Unexpected Azure call"));
        using var app = site.StartWith(services =>
        {
            Services(local)(services);
            services.AddHttpClient(AzureChatRequest.ClientName).ConfigurePrimaryHttpMessageHandler(() => wire);
        }, [.. Config, .. config]);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var status = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/azure-chat"));
        Assert.Equal(code, Text(status, "code"));
        Assert.Equal(new[] { "code", "guidance" }, status.EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal));
        Assert.Contains(guidance, Text(status, "guidance"));
        Assert.InRange(Text(status, "guidance").Length, 1, 360);
        Assert.DoesNotContain(AzureWire.FoundryResource, status.GetRawText());
        Assert.DoesNotContain("private-protocol", status.GetRawText());
        Assert.DoesNotContain(AzureWire.Key, status.GetRawText());
        var path = PathFor(await CreateDraftAsync(browser, Lunch));
        await ProblemAsync(MealTurnRequest(browser, path, Narrative, headers: Azure()), HttpStatusCode.ServiceUnavailable, code);
        Assert.Equal(0, wire.Calls + local.Qualifications + local.Generations);
        var availability = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/availability"));
        Assert.True(availability.GetProperty("proposeEdit").GetProperty("available").GetBoolean());
        await AssertNoMeal(browser);
    }
}
