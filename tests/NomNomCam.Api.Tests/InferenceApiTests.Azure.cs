using System.Net;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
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
            Assert.Equal(AzureWire.Origin + "/openai/v1/responses", request.RequestUri!.AbsoluteUri);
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
        }, AzureConfig); // No Ollama configuration, GitHub client ID or GitHub grant.
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var status = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/azure-chat"));
        Assert.Equal(("ready", AzureWire.Model), (Text(status, "code"), Text(status, "deployment")));
        Assert.DoesNotContain(AzureWire.Key, status.GetRawText());
        Assert.DoesNotContain(AzureWire.Origin, status.GetRawText());
        Assert.Equal(0, wire.Calls);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [], Metadata = new(Description: "PRIVATE_DRAFT_NOTE") });
        var path = PathFor(draft);
        var proposal = await JsonAsync(MealTurnRequest(browser, path, Narrative, mode: "initial", headers: Azure()));
        Assert.Equal("proposal", Text(proposal, "decision"));
        Assert.Equal("initialItems", Text(proposal.GetProperty("proposal"), "kind"));
        Assert.Equal(new[] { "burger", "steak fries", "ranch dressing" },
            proposal.GetProperty("preview").GetProperty("items").EnumerateArray().Select(i => Text(i, "name")));
        var source = Source(proposal);
        Assert.NotEmpty(source.ProposalToken);
        var answer = await JsonAsync(MealTurnRequest(browser, path, followUp, source, headers: Azure()));
        Assert.Contains("steak fries", Text(AssertAnswer(answer), "message"));

        var saved = await CreateDraftAsync(browser, Lunch);
        var savedPath = PathFor(saved);
        var input = Message(saved) with { Message = legacy };
        var correction = await JsonAsync(browser.SendAsync(HttpMethod.Post, savedPath + "/chat", input, Azure()));
        var op = Assert.Single(correction.GetProperty("proposal").GetProperty("operations").EnumerateArray());
        Assert.Equal(input.Context!.SelectedItemId, Text(op, "itemId"));
        Assert.Equal(120, op.GetProperty("portion").GetProperty("quantity").GetDecimal());
        foreach (var reply in new[] { proposal, answer, correction })
        {
            var hosted = reply.GetProperty("hosted");
            Assert.Equal(new[] { "source", "model" }, hosted.EnumerateObject().Select(p => p.Name));
            Assert.Equal(("azure-openai", AzureWire.Model), (Text(hosted, "source"), Text(hosted, "model")));
        }
        var localTotals = await JsonAsync(MealTurnRequest(browser, savedPath, "Calculate nutrition", headers: Azure()));
        AssertAnswer(localTotals);
        Assert.False(localTotals.TryGetProperty("hosted", out _));
        Assert.Equal(3, wire.Calls);
        Assert.All(logs.Rows, row =>
        {
            Assert.Contains("Azure OpenAI", row.Message);
            Assert.DoesNotContain(AzureWire.Key, row.Message);
            Assert.DoesNotContain(AzureWire.Origin, row.Message);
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
        foreach (var route in new[] { path + "/analyze", path + "/review-comparison", path + "/nutrition-review", path + "/confirm",
            "/inference/menu-photo", "/inference/recipe-text", "/inference/recipe-photo", "/inference/food-aliases",
            "/food-research/google", "/food-research/copilot/references" })
            await ProblemAsync(alice.SendAsync(HttpMethod.Post, route, new { }, Azure()), HttpStatusCode.BadRequest, "invalid_inference_selection");
        Assert.Equal(0, wire.Calls + local.Generations + local.Qualifications);
        Assert.Empty(sdk.Opened);
        await AssertNoMeal(alice);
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
    [InlineData(false, "azure_not_configured")]
    [InlineData(true, "azure_misconfigured")]
    public async Task MissingAzureConfigDisablesOnlyAzureAndStatusNeverDisclosesValues(bool partial, string code)
    {
        using var site = new IdentityTestSite();
        var config = partial ? new (string, string)[] { ("NomNomCam:Azure:Endpoint", "https://private-origin.test/"), ("NomNomCam:Azure:ApiKey", AzureWire.Key) } : [];
        var local = new FakeProvider();
        using var app = site.StartWith(Services(local), [.. Config, .. config]);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var status = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/azure-chat"));
        Assert.Equal(code, Text(status, "code"));
        Assert.False(status.TryGetProperty("deployment", out _));
        Assert.DoesNotContain("private-origin", status.GetRawText());
        Assert.DoesNotContain(AzureWire.Key, status.GetRawText());
        var path = PathFor(await CreateDraftAsync(browser, Lunch));
        await ProblemAsync(MealTurnRequest(browser, path, Narrative, headers: Azure()), HttpStatusCode.ServiceUnavailable, code);
        Assert.Equal(0, local.Qualifications);
        var availability = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/availability"));
        Assert.True(availability.GetProperty("proposeEdit").GetProperty("available").GetBoolean());
        await AssertNoMeal(browser);
    }
}
