using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Copilot;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private const string HostedToken = "ghu_synthetic_test_token";
    private static (string, string)[] CopilotConfig =>
        [.. Config, ("NomNomCam:AI:CloudAllowed", "false"), ("NomNomCam:Copilot:Enabled", "true"),
            ("NomNomCam:Copilot:ClientId", "SyntheticGitHubApp")];

    [Theory]
    [InlineData(InferenceSelection.Personal)]
    [InlineData(InferenceSelection.Notebook)]
    public async Task SignedKestrelPhotoAcceptsOnlyTheSelectedPayersVerifiedResponse(string source)
    {
        const string model = "gpt-6.2-sol";
        using var site = new IdentityTestSite();
        using var key = RSA.Create(2048);
        using var mint = new NotebookMintFixture(key, site.Clock);
        var files = new NotebookSecretFixture { Key = key.ExportPkcs8PrivateKeyPem() };
        var personal = new CredentialsSpy();
        var local = new FakeProvider();
        var sdk = new CopilotSpy { FirstModel = model };
        Action<HttpRequestMessage> payer = request => request.Headers.Add(InferenceSelection.SourceHeader, source);
        Action<HttpRequestMessage> choose = request => { payer(request); Select(model, "max")(request); };
        var turns = 0;
        sdk.Generate = (selection, prompt, ct) =>
        {
            Assert.Equal(new(model, "max", source), selection);
            var file = Assert.IsType<AttachmentBlob>(Assert.Single(CopilotSdk.Message(prompt).Attachments!));
            Assert.Equal("image/jpeg", file.MimeType);
            Assert.True(Convert.FromBase64String(file.Data!).AsSpan().StartsWith(new byte[] { 0xff, 0xd8, 0xff }));
            Assert.Null(file.DisplayName);
            var (reply, wire) = CopilotSdkTests.FinalEvent(new() { ["model"] = model, ["messageId"] = "m", ["content"] = RicePhoto(),
                ["serverTools"] = ++turns == 1 ? new { provider = "openai-responses", futureTool = true } : (object)new { provider = "openai-responses" } });
            return CopilotSdk.FinalText(selection, reply, false, _ => Task.FromResult<IReadOnlyList<JsonElement>>([wire]),
                _ => throw new InvalidOperationException(), ct);
        };
        using var app = site.StartWith(services =>
        {
            HostedServices(local, sdk, personal)(services);
            services.AddSingleton<INotebookSecretFiles>(files);
            services.AddHttpClient(NotebookCopilotCredentials.ClientName).ConfigurePrimaryHttpMessageHandler(() => mint);
        }, [.. CopilotConfig, .. NotebookSecretFixture.Config("organization", ids: null, audience: "all_verified_accounts"),
            ("NomNomCam:Identity:AllowLoopbackHttp", "true")]);
        app.UseKestrel(options => options.Listen(IPAddress.Loopback, 0));
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
        using var browser = new BrowserClient(new HttpClient(new HttpClientHandler { UseCookies = false })
            { BaseAddress = new Uri(address) }, new CookieContainer());
        await SignInAsync(browser, site.Mail, Alice);
        var catalog = await JsonAsync(browser.SendAsync(HttpMethod.Get, Models, change: payer));
        Assert.Equal(source, Text(catalog, "source"));
        Assert.Contains(catalog.GetProperty("models").EnumerateArray(), m => Text(m, "id") == model &&
            m.GetProperty("supportsVision").GetBoolean() && m.GetProperty("reasoningEfforts").EnumerateArray().Any(e => e.GetString() == "max"));
        Assert.Empty(sdk.Turns);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        var jpeg = Encode(16, 16, SKEncodedImageFormat.Jpeg);
        using var failed = await Photo(browser, path, jpeg, change: choose);
        Assert.Equal(HttpStatusCode.BadGateway, failed.StatusCode);
        var problem = await JsonAsync(Task.FromResult(failed), HttpStatusCode.BadGateway);
        Assert.Equal("ai_invalid_output", Text(problem, "code"));
        Assert.Equal("urn:nomnomcam:problem:photo-review-tool-activity", Text(problem, "type"));
        Assert.Equal(failed.Headers.GetValues("X-Request-ID").Single(), Text(problem, "requestId"));
        var proposal = await JsonAsync(Photo(browser, path, jpeg, change: choose));
        Assert.Equal("proposal", Text(proposal, "decision"));
        var provenance = proposal.GetProperty("hosted");
        Assert.Equal((source, model, "max"), (Text(provenance, "source"), Text(provenance, "model"), Text(provenance, "reasoningEffort")));
        Assert.NotEmpty(Text(proposal, "proposalToken"));
        Assert.NotEmpty(proposal.GetProperty("preview").GetProperty("items").EnumerateArray());
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        Assert.Equal(2, turns);
        sdk.Generate = (_, _, _) => throw CopilotSdk.ProviderError(401, "authentication", "no_account");
        await ProblemAsync(Photo(browser, path, jpeg, change: choose), HttpStatusCode.Conflict, "copilot_authentication_failed");
        var notebook = source == InferenceSelection.Notebook;
        Assert.Equal(4, sdk.Opened.Count); // One catalog and three user-initiated submissions.
        Assert.All(sdk.Opened, opened => Assert.Equal(notebook ? ((string?)null, "ghs_synthetic_install_1") :
            ("SyntheticGitHubApp", HostedToken), opened));
        Assert.Equal(notebook ? 0 : 4, personal.Owners.Count);
        Assert.Equal(notebook ? 1 : 0, mint.Calls);
        if (notebook)
        {
            await JsonAsync(browser.SendAsync(HttpMethod.Get, Models, change: Notebook));
            Assert.Equal("ghs_synthetic_install_2", sdk.Opened.Last().Token); // Only a new explicit request reacquires a grant.
            await JsonAsync(browser.SendAsync(HttpMethod.Get, Models));
            Assert.Equal(HostedToken, sdk.Opened.Last().Token);
        }
        Assert.Equal(0, local.Generations);
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task HostedPhotoModelsAndTextModelUseOnlyTheirOwnInputsAndChainFromOneSignedBasis()
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var sdk = new CopilotSpy
        {
            Generate = (selection, prompt, _) => Task.FromResult(selection.Model == "chat-text"
                ? ApprovedCorrection(prompt) : selection.Model == "photo-two" ? MixedPlate : RicePhoto())
        };
        using var app = site.StartWith(HostedServices(local, sdk, new CredentialsSpy()), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = Lunch.Items.Skip(1).ToArray() });
        var path = PathFor(draft);
        var image = Encode(24, 24, SKEncodedImageFormat.Png);
        await JsonAsync(Photo(browser, path, image, "image/png"));
        Assert.Equal(1, local.Generations);
        Assert.Empty(sdk.Opened);

        var first = await JsonAsync(Photo(browser, path, image, "image/png", change: Select("photo-one", "max")));
        var second = await JsonAsync(Photo(browser, path, image, "image/png", change: Select("photo-two")));
        Assert.Equal("photo-proposal.v1", Text(first, "schemaVersion"));
        Assert.Equal("proposal", Text(second, "decision"));
        var rough = Row(second.GetProperty("preview"), 2);
        Assert.Equal(new NutritionFields(200000, 6000, 30000, 8000), Nutrients(rough, "nutrition"));
        Origins(rough, "estimated");
        Assert.NotEqual(Text(first, "proposalToken"), Text(second, "proposalToken"));
        var row = Row(first.GetProperty("preview"), 2);
        var itemId = Text(row, "id");
        var correction = new ChatInput(1, "I only ate 120 g of the rice.", new(SelectedItemId: itemId), Source(first));
        var reply = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/chat", correction, Select("chat-text", "low")));
        Assert.Equal("edit-proposal.v1", Text(reply, "schemaVersion"));
        Assert.Equal(itemId, Text(Row(reply.GetProperty("preview"), 2), "id"));
        Assert.Equal(120000, Row(reply.GetProperty("preview"), 2).GetProperty("weightMg").GetInt64());
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        Assert.Equal(1, local.Generations);
        Assert.Equal(1, local.Qualifications);

        Assert.Equal(new[] { "photo-one", "photo-two", "chat-text" }, sdk.Turns.Select(turn => turn.Selection.Model));
        Assert.Equal(new[] { "max", null, "low" }, sdk.Turns.Select(turn => turn.Selection.Effort));
        Assert.Equal(3, sdk.Closed);
        foreach (var turn in sdk.Turns.Take(2))
        {
            Assert.StartsWith("Propose a rough estimate", turn.Prompt.System);
            Assert.Contains("nutritionEstimate for the entire proposed portion", turn.Prompt.System);
            Assert.DoesNotContain("Synthetic lunch", turn.Prompt.User);
            var blob = Assert.IsType<AttachmentBlob>(Assert.Single(CopilotSdk.Message(turn.Prompt).Attachments!));
            Assert.Equal("image/jpeg", blob.MimeType);
            Assert.Null(blob.DisplayName);
            var bytes = Convert.FromBase64String(blob.Data!);
            Assert.True(bytes.AsSpan().StartsWith(new byte[] { 0xff, 0xd8, 0xff }));
            Assert.Equal(turn.Prompt.Image.ToArray(), bytes);
        }
        var edit = sdk.Turns.Last().Prompt;
        var privateDocument = draft.GetProperty("document");
        Assert.Empty(CopilotSdk.Message(edit).Attachments!);
        Assert.Contains(itemId, edit.User);
        foreach (var secret in new[] { "Synthetic lunch", "Keep this note.", "Mango chutney", "Vegetable curry",
            Text(draft, "draftId"), Text(Row(privateDocument, 0), "id"), Text(first, "proposalToken"), Text(second, "proposalToken"), HostedToken })
            Assert.DoesNotContain(secret, edit.User + edit.System);
        var applied = await Apply(browser, path, reply);
        Assert.Equal(reply.GetProperty("preview").GetRawText(), applied.GetProperty("document").GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task HostedCatalogAndAvailabilityUseOnlyTheAuthorizedOwnerAndDoNotSendInputs()
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var credentials = new CredentialsSpy();
        var sdk = new CopilotSpy();
        using var app = site.StartWith(HostedServices(local, sdk, credentials), CopilotConfig);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var guest = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var path = PathFor(await CreateDraftAsync(alice, Lunch));
        var bytes = Encode(24, 24, SKEncodedImageFormat.Jpeg);

        await ProblemAsync(guest.SendAsync(HttpMethod.Get, "/account/copilot/models"), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(Photo(bob, path, bytes, change: Select("photo-one")), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(Photo(alice, path, bytes, change: request =>
        {
            Select("photo-one")(request);
            request.Headers.Remove("X-CSRF-Token");
        }), HttpStatusCode.Forbidden, "invalid_csrf");
        Assert.Empty(credentials.Owners);

        using var response = await alice.SendAsync(HttpMethod.Get, "/account/copilot/models");
        Assert.True(response.Headers.CacheControl?.Private);
        Assert.True(response.Headers.CacheControl?.NoStore);
        var catalog = await JsonAsync(Task.FromResult(response));
        var first = Assert.Single(catalog.GetProperty("models").EnumerateArray(), model => Text(model, "id") == "photo-one");
        Assert.Equal("photo-one", Text(first, "id"));
        Assert.True(first.GetProperty("supportsVision").GetBoolean());
        Assert.True(first.GetProperty("supportsCompletion").GetBoolean());
        Assert.Equal("max", first.GetProperty("reasoningEfforts")[1].GetString());
        var aliceId = Assert.Single(credentials.Owners);
        credentials.Connect = owner => owner == aliceId ? HostedToken : throw CopilotInference.NotConnected();
        await ProblemAsync(bob.SendAsync(HttpMethod.Get, "/account/copilot/models"), HttpStatusCode.Conflict,
            "copilot_not_connected");
        Assert.NotEqual(aliceId, credentials.Owners[1]);
        var availability = await JsonAsync(alice.SendAsync(HttpMethod.Get, "/inference/availability", change: Select("chat-text")));
        Assert.Equal("copilot_vision_required", Text(availability.GetProperty("analyzePhoto"), "code"));
        Assert.True(availability.GetProperty("proposeEdit").GetProperty("available").GetBoolean());
        Assert.All(sdk.Opened, open =>
        {
            Assert.Equal("SyntheticGitHubApp", open.ClientId);
            Assert.Equal(HostedToken, open.Token);
        });
        Assert.Equal(2, sdk.Opened.Count);
        Assert.Equal(2, sdk.Closed);
        Assert.Empty(sdk.Turns);
        Assert.Equal(0, local.Qualifications);
        Assert.Equal(0, local.Generations);
    }

    [Theory]
    [InlineData(null, "photo-one", null)]
    [InlineData("github-copilot", null, null)]
    [InlineData("ollama", "photo-one", null)]
    [InlineData("github-copilot", "photo-one,photo-two", null)]
    [InlineData("github-copilot", "photo-one", "MAX")]
    public async Task MalformedProviderHeadersAreRejectedBeforeAnyProvider(string? provider, string? model, string? effort)
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var sdk = new CopilotSpy();
        var credentials = new CredentialsSpy();
        using var app = site.StartWith(HostedServices(local, sdk, credentials), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        await ProblemAsync(browser.SendAsync(HttpMethod.Get, "/inference/availability", change: request =>
        {
            if (provider is not null) request.Headers.Add(InferenceSelection.ProviderHeader, provider);
            if (model is not null) request.Headers.Add(InferenceSelection.ModelHeader, model);
            if (effort is not null) request.Headers.Add(InferenceSelection.EffortHeader, effort);
        }), HttpStatusCode.BadRequest, "invalid_inference_selection");
        Assert.Empty(credentials.Owners);
        Assert.Empty(sdk.Opened);
        Assert.Equal(0, local.Qualifications);
    }

    [Theory]
    [InlineData("ghu_not=header-safe")]
    [InlineData("ghu_synthetic\r\nControl")]
    [InlineData("github_pat_synthetic")]
    [InlineData("ghp_synthetic")]
    [InlineData("gho_synthetic")]
    public async Task UnsafeOrNonDeviceCredentialsNeverReachTheSdk(string invalidToken)
    {
        using var site = new IdentityTestSite();
        var sdk = new CopilotSpy();
        var credentials = new CredentialsSpy { Connect = _ => invalidToken };
        using var app = site.StartWith(HostedServices(new FakeProvider(), sdk, credentials), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        await ProblemAsync(browser.SendAsync(HttpMethod.Get, "/account/copilot/models"), HttpStatusCode.Conflict, "copilot_not_connected");
        Assert.Single(credentials.Owners);
        Assert.Empty(sdk.Opened);
    }

    [Theory]
    [InlineData("copilot_model_unavailable", "photo-unknown", null, 422)]
    [InlineData("copilot_vision_required", "chat-text", null, 422)]
    [InlineData("copilot_reasoning_effort_unsupported", "photo-two", "max", 422)]
    [InlineData("copilot_not_connected", "photo-one", null, 409)]
    [InlineData("copilot_unavailable", "photo-one", null, 503)]
    [InlineData("operator_disabled", "photo-one", null, 503)]
    public async Task ExplicitCopilotRejectionsNeverSendThePhotoOrUseLocal(string failure, string model, string? effort, int status)
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var sdk = new CopilotSpy { Offline = failure == "copilot_unavailable" };
        var credentials = failure == "copilot_not_connected" ? null : new CredentialsSpy();
        (string, string)[] config = failure == "operator_disabled"
            ? [.. CopilotConfig.Where(row => row.Item1 != "NomNomCam:Copilot:Enabled"), ("NomNomCam:Copilot:Enabled", "false")]
            : CopilotConfig;
        using var app = site.StartWith(HostedServices(local, sdk, credentials), config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var expected = failure == "operator_disabled" ? "copilot_unavailable" : failure;
        await ProblemAsync(Photo(browser, PathFor(draft), Encode(8, 8, SKEncodedImageFormat.Jpeg), change: Select(model, effort)),
            (HttpStatusCode)status, expected);
        if (credentials is null || failure == "operator_disabled")
            Assert.Empty(sdk.Opened);
        Assert.Empty(sdk.Turns);
        Assert.Equal(0, local.Qualifications);
        Assert.Equal(0, local.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, PathFor(draft)))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task HostedOutputIsNeitherRepairedNorRetriedAndConcurrentDraftChangesAreRechecked()
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var sdk = new CopilotSpy();
        using var app = site.StartWith(HostedServices(local, sdk, new CredentialsSpy()), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        var (started, release) = (new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously),
            new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var bytes = Encode(24, 24, SKEncodedImageFormat.Jpeg);
        foreach (var output in new[] { "```json\n" + RicePhoto() + "\n```", """{"groups":[],"assumptions":[],"questions":[],"groups":[]}""" })
        {
            sdk.Generate = (_, _, _) => Task.FromResult(output);
            await ProblemAsync(Photo(browser, path, bytes, change: Select("photo-one")), HttpStatusCode.BadGateway, "ai_invalid_output");
        }
        sdk.Generate = (_, _, _) => Task.FromResult(PortionOperation(Text(Row(draft.GetProperty("document"), 1), "id"), new(1, "portion")));
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, path + "/chat", Message(draft), Select("chat-text")),
            HttpStatusCode.BadGateway, "ai_invalid_output");
        Assert.Equal(3, sdk.Turns.Count);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());

        sdk.Generate = async (_, _, cancellation) =>
        {
            started.TrySetResult();
            await release.Task.WaitAsync(cancellation);
            return RicePhoto();
        };
        var pending = Photo(browser, path, bytes, change: Select("photo-one"));
        await started.Task.WaitAsync(Wait);
        var updated = await JsonAsync(browser.SendAsync(HttpMethod.Patch, path, new { expectedRevision = 1, document = Lunch }));
        release.TrySetResult();
        await ProblemAsync(pending, HttpStatusCode.Conflict, "draft_revision_conflict");
        Assert.Equal(updated.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        Assert.Equal(4, sdk.Turns.Count);
        Assert.Equal(4, sdk.Closed);
        Assert.Equal(0, local.Qualifications);
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task HostedAliasesSendOnlyThePublicQueryAndCannotSupplyFactsOrInvokeLocalFallback()
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var sdk = new CopilotSpy { Generate = (_, _, _) => Task.FromResult("""{"terms":["soup dumplings"]}""") };
        using var app = site.StartWith(HostedServices(local, sdk, new CredentialsSpy()), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        const string path = "/inference/food-aliases";
        const string query = "Public dumpling name";
        var reply = await JsonAsync(browser.SendAsync(HttpMethod.Post, path, new { query }, Select("chat-text", "low")));
        var turn = Assert.Single(sdk.Turns);
        Assert.Equal(("chat-text", "low"), (turn.Selection.Model, turn.Selection.Effort));
        Assert.Equal(query, turn.Prompt.User);
        Assert.Empty(CopilotSdk.Message(turn.Prompt).Attachments!);
        Assert.Equal(120, turn.Prompt.MaxTokens);
        Assert.Equal("soup dumplings", Assert.Single(reply.GetProperty("terms").EnumerateArray()).GetString());
        sdk.Generate = (_, _, _) => Task.FromResult("""{"terms":["fdc-2584783"],"kcal":500}""");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, path, new { query }, Select("chat-text")),
            HttpStatusCode.BadGateway, "ai_invalid_output");
        Assert.Equal(2, sdk.Turns.Count);
        Assert.Equal(2, sdk.Closed);
        Assert.Equal(0, local.Qualifications);
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task HostedMenuAndRecipeRoutesUseTheSameReadOnlyExtractionContracts()
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider();
        var sdk = new CopilotSpy
        {
            Generate = (_, prompt, _) => Task.FromResult(prompt.System.StartsWith("Read the printed", StringComparison.Ordinal)
                ? """{"name":"Grilled salmon","description":""}"""
                : """{"title":null,"reportedServings":null,"ingredients":[{"name":"cooked rice","amount":"2","unit":"cups"}]}""")
        };
        using var app = site.StartWith(HostedServices(local, sdk, new CredentialsSpy()), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var menu = await JsonAsync(ExtractPhoto("menu-photo"));
        var recipe = await JsonAsync(ExtractPhoto("recipe-photo"));
        var pasted = await JsonAsync(browser.SendAsync(HttpMethod.Post, "/inference/recipe-text",
            new { text = "2 cups cooked rice" }, Select("chat-text")));
        Assert.Equal("Grilled salmon", Text(menu.GetProperty("item"), "name"));
        Assert.Equal("menu-extraction.v1", Text(menu, "schemaVersion"));
        Assert.Equal("recipe-extraction.v1", Text(recipe, "schemaVersion"));
        Assert.Equal(recipe.GetRawText(), pasted.GetRawText());
        Assert.Equal(new[] { false, false, true }, sdk.Turns.Select(turn => turn.Prompt.Image.IsEmpty));
        Assert.Equal(0, local.Qualifications);
        await AssertNoMeal(browser);

        Task<HttpResponseMessage> ExtractPhoto(string route) => browser.SendAsync(HttpMethod.Post, "/inference/" + route, change: request =>
        {
            Select("photo-one")(request);
            var body = new MultipartFormDataContent();
            var content = new ByteArrayContent(Encode(24, 24, SKEncodedImageFormat.Jpeg));
            content.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
            body.Add(content, "image", "synthetic");
            request.Content = body;
        });
    }

    private static string ApprovedCorrection(InferencePrompt prompt)
    {
        using var user = JsonDocument.Parse(prompt.User);
        var itemId = Text(user.RootElement, "itemId");
        return PortionOperation(itemId, new(120, "g"));
    }

    private static Action<HttpRequestMessage> Select(string model, string? effort = null) => request =>
    {
        request.Headers.Add(InferenceSelection.ProviderHeader, InferenceSelection.Id);
        request.Headers.Add(InferenceSelection.ModelHeader, model);
        if (effort is not null) request.Headers.Add(InferenceSelection.EffortHeader, effort);
    };

    private static Action<IServiceCollection> HostedServices(FakeProvider local, CopilotSpy sdk, CredentialsSpy? credentials) => services =>
    {
        Services(local)(services);
        services.RemoveAll<ICopilotSdk>();
        services.AddSingleton<ICopilotSdk>(sdk);
        services.RemoveAll<ICopilotCredentials>();
        if (credentials is not null)
            services.AddSingleton<ICopilotCredentials>(credentials);
    };

    private sealed class CredentialsSpy : ICopilotCredentials
    {
        internal List<string> Owners { get; } = [];
        internal Func<string, string> Connect { get; set; } = _ => HostedToken;

        public Task<PersonalCopilotGrant> RequireGrantAsync(string owner, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            Owners.Add(owner);
            return Task.FromResult(new PersonalCopilotGrant(Connect(owner), _ => Task.CompletedTask));
        }
    }

    private sealed class CopilotSpy : ICopilotSdk
    {
        internal string FirstModel { get; init; } = "photo-one";
        internal List<(string? ClientId, string Token)> Opened { get; } = [];
        internal List<(InferenceSelection Selection, InferencePrompt Prompt)> Turns { get; } = [];
        internal Func<InferenceSelection, InferencePrompt, CancellationToken, Task<string>> Generate { get; set; } =
            (_, _, _) => Task.FromResult(RicePhoto());
        internal bool Offline { get; init; }
        internal int Closed { get; private set; }

        internal Func<string, IReadOnlyList<CopilotModel>>? Catalog { get; init; }
        internal Func<Task>? BeforeSend { get; set; }

        public Task<ICopilotSdkClient> Open(string? clientId, string accessToken, CancellationToken cancellation)
        {
            cancellation.ThrowIfCancellationRequested();
            Opened.Add((clientId, accessToken));
            return Offline ? throw CopilotInference.Unavailable() : Task.FromResult<ICopilotSdkClient>(new Client(this, accessToken));
        }

        private sealed class Client(CopilotSpy spy, string token) : ICopilotSdkClient
        {
            public Task<IReadOnlyList<CopilotModel>> ListModels(CancellationToken cancellation) =>
                Task.FromResult<IReadOnlyList<CopilotModel>>(spy.Catalog?.Invoke(token) ??
                [
                    new(new("photo-two", "Second Photo", true, true, []), 1024 * 1024),
                    new(new("chat-text", "Chat Text", false, true, ["low"]), 0),
                    new(new(spy.FirstModel, "First Photo", true, true, ["low", "max"]), 1024 * 1024),
                    new(new("not-text", "Not a completion model", true, false, []), 1024 * 1024)
                ]);

            public async Task<string> Complete(InferenceSelection selection, InferencePrompt prompt, Func<CancellationToken, Task> beforeSend,
                CancellationToken cancellation)
            {
                if (spy.BeforeSend is not null) await spy.BeforeSend();
                await beforeSend(cancellation);
                spy.Turns.Add((selection, prompt));
                return await spy.Generate(selection, prompt, cancellation);
            }

            public ValueTask DisposeAsync()
            {
                spy.Closed++;
                return ValueTask.CompletedTask;
            }
        }
    }
}
