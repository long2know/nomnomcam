using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Primitives;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private const string Models = "/account/copilot/models";
    private static void Notebook(HttpRequestMessage request) => request.Headers.Add(InferenceSelection.SourceHeader, "notebook");
    private static Action<HttpRequestMessage> Funded(string model, string? effort = null) => request =>
    {
        Notebook(request);
        Select(model, effort)(request);
    };

    [Fact]
    public async Task GlobalOrganizationFundsNewVerifiedAccountsButNeverGuestsAndBothBudgetsStillApply()
    {
        using var site = new IdentityTestSite();
        using var rsa = RSA.Create(2048);
        using var mint = new NotebookMintFixture(rsa, site.Clock);
        var files = new NotebookSecretFixture { Key = rsa.ExportPkcs8PrivateKeyPem() };
        var personal = new CredentialsSpy();
        var sdk = new CopilotSpy { Generate = (_, _, _) => Task.FromResult("""{"terms":[]}""") };
        using var app = site.StartWith(services =>
        {
            HostedServices(new(), sdk, personal)(services);
            services.AddSingleton<INotebookSecretFiles>(files);
            services.AddHttpClient(NotebookCopilotCredentials.ClientName).ConfigurePrimaryHttpMessageHandler(() => mint);
        }, [.. Config, .. NotebookSecretFixture.Config("organization", ids: null, audience: "all_verified_accounts")]);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var guest = IdentityTestSite.Browser(app);
        Assert.False((await guest.BootstrapAsync()).GetProperty("authenticated").GetBoolean()); // A valid guest CSRF token is not billing authority.
        await ProblemAsync(guest.SendAsync(HttpMethod.Get, "/account/copilot"), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(Catalog(guest), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(guest.SendAsync(HttpMethod.Post, "/inference/food-aliases", new { query = "rice" }, Funded("chat-text")),
            HttpStatusCode.Unauthorized, "authentication_required");
        Assert.Equal(0, files.Reads);
        var accounts = new HashSet<string>();
        foreach (var (browser, address, food) in new[] { (alice, Alice, "rice"), (bob, Bob, "lentils") })
        {
            await SignInAsync(browser, site.Mail, address); // Neither account existed when funding was configured.
            var status = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/account/copilot"));
            Assert.True(accounts.Add(Text(status, "accountId")));
            Assert.Equal("disabled", Text(status, "status"));
            Assert.Equal("""{"available":true,"billing":"organization"}""", status.GetProperty("notebook").GetRawText());
            await ProblemAsync(browser.SendAsync(HttpMethod.Get, Models), HttpStatusCode.ServiceUnavailable, "copilot_unavailable");
            Task<HttpResponseMessage> Suggest() => browser.SendAsync(HttpMethod.Post, "/inference/food-aliases",
                new { query = food }, Funded("chat-text"));
            for (var i = 0; i < 8; i++) await JsonAsync(Suggest());
            await ProblemAsync(Suggest(), HttpStatusCode.TooManyRequests, "ai_quota");
            Assert.Equal(food, sdk.Turns.Last().Prompt.User);
        }
        for (var i = 0; i < 12; i++) await JsonAsync(Catalog(alice));
        for (var i = 0; i < 2; i++) await JsonAsync(Catalog(bob));
        await ProblemAsync(Catalog(bob), HttpStatusCode.TooManyRequests, "ai_quota"); // Only two of Bob's 12 probes, but 30 shared actions.
        Assert.Equal(30, sdk.Opened.Count);
        Assert.All(sdk.Opened, open => Assert.Equal(((string?)null, "ghs_synthetic_install_1"), open));
        Assert.Equal(1, mint.Calls);
        Assert.Equal(1, files.Reads);
        Assert.Empty(personal.Owners);
        using var signout = await bob.SendAsync(HttpMethod.Post, "/auth/sign-out", keepCookies: false);
        Assert.Equal(HttpStatusCode.NoContent, signout.StatusCode);
        await ProblemAsync(Catalog(bob), HttpStatusCode.Unauthorized, "authentication_required");

        static Task<HttpResponseMessage> Catalog(BrowserClient browser) => browser.SendAsync(HttpMethod.Get, Models, change: Notebook);
    }

    [Fact]
    public async Task OrganizationCatalogAndIndependentOwnersUseOnlyTheAllowlistedInstallationWithoutSharingModelSessions()
    {
        using var site = new IdentityTestSite();
        using var setup = site.Start();
        using var a = IdentityTestSite.Browser(setup);
        using var b = IdentityTestSite.Browser(setup);
        await SignInAsync(a, site.Mail, Alice);
        await SignInAsync(b, site.Mail, Bob);
        var idA = Text(await JsonAsync(a.SendAsync(HttpMethod.Get, "/account/copilot")), "accountId");
        var idB = Text(await JsonAsync(b.SendAsync(HttpMethod.Get, "/account/copilot")), "accountId");
        await setup.DisposeAsync();

        using var rsa = RSA.Create(2048);
        using var mint = new NotebookMintFixture(rsa, site.Clock);
        var files = new NotebookSecretFixture { Key = rsa.ExportPkcs8PrivateKeyPem() };
        var personal = new CredentialsSpy();
        var local = new FakeProvider();
        var sdk = new CopilotSpy
        {
            Catalog = token => token.StartsWith("ghs_synthetic_install_", StringComparison.Ordinal)
                ? [new(new("org-model", "Organization model", true, true, ["low"]), 1024 * 1024)] : []
        };
        using var app = site.StartWith(services =>
        {
            HostedServices(local, sdk, personal)(services);
            services.AddSingleton<INotebookSecretFiles>(files);
            services.AddHttpClient(NotebookCopilotCredentials.ClientName).ConfigurePrimaryHttpMessageHandler(() => mint);
        }, [.. Config, .. NotebookSecretFixture.Config("organization", idA + "," + idB)]);
        using var alice = IdentityTestSite.Browser(app, cookies: a.Cookies);
        using var bob = IdentityTestSite.Browser(app, cookies: b.Cookies);
        using var stranger = IdentityTestSite.Browser(app);
        await SignInAsync(stranger, site.Mail, "unlisted@example.test");
        await alice.BootstrapAsync();
        await bob.BootstrapAsync();
        var status = await JsonAsync(bob.SendAsync(HttpMethod.Get, "/account/copilot"));
        Assert.Equal("disabled", Text(status, "status"));
        Assert.Equal("""{"available":true,"billing":"organization"}""", status.GetProperty("notebook").GetRawText());
        Assert.DoesNotContain(idA, status.GetRawText());
        Assert.Equal(0, files.Reads);
        Assert.Equal(0, mint.Calls);
        await ProblemAsync(stranger.SendAsync(HttpMethod.Get, Models, change: Notebook), HttpStatusCode.Forbidden, "copilot_notebook_unavailable");
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, Models), HttpStatusCode.ServiceUnavailable, "copilot_unavailable");
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, "/inference/availability", change: Notebook),
            HttpStatusCode.BadRequest, "invalid_inference_selection");
        foreach (var malformed in new[] { "NOTEBOOK", "personal,notebook", "unknown" })
            await ProblemAsync(alice.SendAsync(HttpMethod.Get, Models, change: r => r.Headers.TryAddWithoutValidation(InferenceSelection.SourceHeader, malformed)),
                HttpStatusCode.BadRequest, "invalid_inference_selection");
        // HttpClient strips an empty custom header; deliver the wire values directly to ASP.NET.
        foreach (var values in new[] { new StringValues(""), new StringValues(["personal", "notebook"]) })
        {
            var uri = new Uri("https://nomnomcam.test" + IdentityTestSite.Mount + "/api/v1" + Models);
            var raw = await app.Server.SendAsync(context =>
            {
                context.Request.Method = "GET";
                context.Request.Scheme = uri.Scheme;
                context.Request.Host = new HostString(uri.Host);
                context.Request.Path = uri.AbsolutePath;
                context.Request.Headers.Cookie = alice.Cookies.GetCookieHeader(uri);
                context.Request.Headers[InferenceSelection.SourceHeader] = values;
            });
            Assert.Equal(400, raw.Response.StatusCode);
        }
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, Models, change: Funded("org-model")), HttpStatusCode.BadRequest, "invalid_inference_selection");
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, Models + "?source=notebook", change: Notebook), HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, Models, new { token = "synthetic-override" }, Notebook), HttpStatusCode.BadRequest, "invalid_request");
        Assert.Empty(sdk.Opened);
        Assert.Equal(0, files.Reads);
        var catalog = await JsonAsync(alice.SendAsync(HttpMethod.Get, Models, change: Notebook));
        Assert.Equal("notebook", Text(catalog, "source"));
        var model = Assert.Single(catalog.GetProperty("models").EnumerateArray());
        Assert.Equal("org-model", Text(model, "id"));
        Assert.True(model.GetProperty("supportsVision").GetBoolean());
        var ready = await JsonAsync(bob.SendAsync(HttpMethod.Get, "/inference/availability", change: Funded("org-model")));
        Assert.True(ready.GetProperty("proposeEdit").GetProperty("available").GetBoolean());
        await ProblemAsync(bob.SendAsync(HttpMethod.Post, "/inference/food-aliases", new { query = "rice" }, Funded("personal-only")),
            HttpStatusCode.UnprocessableEntity, "copilot_model_unavailable");
        Assert.Empty(sdk.Turns);

        var draft = await CreateDraftAsync(alice, Lunch);
        var path = PathFor(draft);
        var image = Encode(24, 24, SKEncodedImageFormat.Jpeg);
        await ProblemAsync(Photo(bob, path, image, change: Funded("org-model")), HttpStatusCode.NotFound, "not_found");
        sdk.Generate = (_, _, _) => Task.FromResult(PepperEstimate("Red pepper"));
        var first = await JsonAsync(Photo(alice, path, image, change: Funded("org-model", "low")));
        Assert.Equal("""{"source":"notebook","model":"org-model","reasoningEffort":"low"}""", first.GetProperty("hosted").GetRawText());
        sdk.Generate = (_, _, _) => Task.FromResult(PepperEstimate("Green pepper"));
        var second = await JsonAsync(Photo(alice, path, image, change: Funded("org-model")));
        sdk.Generate = (_, _, _) => Task.FromResult(JsonSerializer.Serialize(new { recommendation = "uncertain", reason = ComparisonReview.Unclear, checks = Array.Empty<string>() }));
        var verdict = await JsonAsync(Compare(alice, path, image, Source(first), Source(second), change: Funded("org-model")));
        Assert.Equal("org-model", Text(verdict.GetProperty("hosted"), "model"));
        var workingRow = first.GetProperty("preview").GetProperty("items").EnumerateArray().Single(row => Text(row, "name") == "Red pepper");
        var pepper = Text(workingRow, "id");
        sdk.Generate = (_, _, _) => Task.FromResult(PortionOperation(pepper, new(2, "piece")));
        var chat = await JsonAsync(alice.SendAsync(HttpMethod.Post, path + "/chat",
            new ChatInput(1, "2", new("setPortion", pepper, new(2, "piece")), Source(first)), Funded("org-model")));
        Assert.Equal("notebook", Text(chat.GetProperty("hosted"), "source"));

        sdk.Generate = (_, _, _) => Task.FromResult("""{"terms":["rice"]}""");
        await JsonAsync(bob.SendAsync(HttpMethod.Post, "/inference/food-aliases", new { query = "grains" }, Funded("org-model")));
        Assert.DoesNotContain("pepper", sdk.Turns.Last().Prompt.User, StringComparison.OrdinalIgnoreCase);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        sdk.Generate = (_, _, _) => Task.FromResult("""{"name":"Rice","description":"Cooked rice"}""");
        await JsonAsync(SingleImage("/inference/menu-photo"));
        sdk.Generate = (_, _, _) => Task.FromResult("""{"title":null,"reportedServings":null,"ingredients":[{"name":"rice","amount":"1","unit":"cup"}]}""");
        await JsonAsync(SingleImage("/inference/recipe-photo"));
        await JsonAsync(alice.SendAsync(HttpMethod.Post, "/inference/recipe-text", new { text = "1 cup rice" }, Funded("org-model")));
        Assert.Equal(8, sdk.Turns.Count);
        Assert.Equal(1, mint.Calls);
        Assert.All(sdk.Opened, open => Assert.Equal(((string?)null, "ghs_synthetic_install_1"), open));
        Assert.Equal(sdk.Opened.Count, sdk.Closed);
        Assert.All(sdk.Turns, turn => Assert.Equal("notebook", turn.Selection.Source));

        sdk.Generate = (_, _, _) => throw CopilotInference.NotConnected();
        await ProblemAsync(bob.SendAsync(HttpMethod.Post, "/inference/food-aliases", new { query = "rice" }, Funded("org-model")),
            HttpStatusCode.ServiceUnavailable, "copilot_notebook_unavailable");
        Assert.Equal(1, mint.Calls); // No automatic mint or generation replay on rejection.
        await JsonAsync(alice.SendAsync(HttpMethod.Get, Models, change: Notebook));
        Assert.Equal("ghs_synthetic_install_2", sdk.Opened.Last().Token);
        Assert.Empty(personal.Owners);
        Assert.Equal(0, local.Generations);
        Assert.Equal(0, local.Qualifications);

        sdk.BeforeSend = async () =>
        {
            using var signout = await bob.SendAsync(HttpMethod.Post, "/auth/sign-out", keepCookies: false);
            Assert.Equal(HttpStatusCode.NoContent, signout.StatusCode);
        };
        var before = sdk.Turns.Count;
        await ProblemAsync(bob.SendAsync(HttpMethod.Post, "/inference/food-aliases", new { query = "rice" }, Funded("org-model")),
            HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(bob.SendAsync(HttpMethod.Get, Models, change: Notebook), HttpStatusCode.Unauthorized, "authentication_required");
        Assert.Equal(before, sdk.Turns.Count);

        Task<HttpResponseMessage> SingleImage(string route) => alice.SendAsync(HttpMethod.Post, route, change: request =>
        {
            var form = new MultipartFormDataContent();
            var content = new ByteArrayContent(image);
            content.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
            form.Add(content, "image", "synthetic");
            request.Content = form;
            Funded("org-model")(request);
        });
    }

    [Fact]
    public async Task UsdaTicketCannotMoveBetweenBillingSourcesAndPublicLookupDoesNotLoadNotebookSecrets()
    {
        using var site = new IdentityTestSite();
        using var setup = site.Start();
        using var first = IdentityTestSite.Browser(setup);
        await SignInAsync(first, site.Mail, Alice);
        var owner = Text(await JsonAsync(first.SendAsync(HttpMethod.Get, "/account/copilot")), "accountId");
        await setup.DisposeAsync();
        var files = new NotebookSecretFixture { Personal = NotebookSecretFixture.Pat };
        var source = new UsdaFixture();
        var personal = new CredentialsSpy();
        var sdk = new CopilotSpy { Generate = (_, _, _) => Task.FromResult("""{"matches":[113]}""") };
        using var app = site.StartWith(services =>
        {
            HostedServices(new(), sdk, personal)(services);
            services.AddSingleton<INotebookSecretFiles>(files);
            services.AddHttpClient(FoodResearchSource.ClientName).ConfigurePrimaryHttpMessageHandler(() => source);
        }, [.. CopilotConfig, .. NotebookSecretFixture.Config("operator_personal", owner),
            ("NomNomCam:CopilotFoodResearch:Enabled", "true"), ("NomNomCam:CopilotFoodResearch:FdcApiKey", "synthetic-fdc-key")]);
        using var alice = IdentityTestSite.Browser(app, cookies: first.Cookies);
        await alice.BootstrapAsync();
        await ConnectResearchFixture(app, site);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(bob, site.Mail, Bob);
        Assert.Equal("disabled", Text(await JsonAsync(bob.SendAsync(HttpMethod.Get, Research, change: Notebook)), "reason"));
        await ProblemAsync(bob.SendAsync(HttpMethod.Post, References, PublicQuery, Notebook), HttpStatusCode.Forbidden, "copilot_notebook_unavailable");
        Assert.Empty(source.Requests);
        Assert.Equal("ready", Text(await JsonAsync(alice.SendAsync(HttpMethod.Get, Research, change: Notebook)), "reason"));
        var notebookTicket = Text(await JsonAsync(alice.SendAsync(HttpMethod.Post, References, PublicQuery, Notebook)), "reviewTicket");
        Assert.Equal(2, source.Requests.Count);
        source.Requests.Clear();
        var personalTicket = Text(await JsonAsync(alice.SendAsync(HttpMethod.Post, References, PublicQuery)), "reviewTicket");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, CompareBody(notebookTicket)), HttpStatusCode.BadRequest, "invalid_food_review");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, CompareBody(personalTicket), Notebook), HttpStatusCode.BadRequest, "invalid_food_review");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, CompareBody(notebookTicket, confirmed: false), Notebook),
            HttpStatusCode.BadRequest, "invalid_food_research");
        Assert.Equal(0, files.Reads);
        Assert.Empty(personal.Owners);
        Assert.Empty(sdk.Opened);
        await JsonAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, CompareBody(notebookTicket), Notebook));
        await JsonAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, CompareBody(personalTicket)));
        Assert.Equal(new[] { NotebookSecretFixture.Pat, HostedToken }, sdk.Opened.Select(open => open.Token));
        Assert.Equal(new[] { "notebook", "personal" }, sdk.Turns.Select(turn => turn.Selection.Source));
        Assert.Equal(2, source.Requests.Count);
    }
}
