using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private const string Research = "/food-research/copilot", References = Research + "/references", CompareResearch = Research + "/compare";
    private const string Query = "Bean and cheese taco";
    private static readonly object PublicQuery = new { publicQuery = Query, confirmed = true };
    private static object CompareBody(string ticket, string model = "chat-text", bool confirmed = true) =>
        new { reviewTicket = ticket, model, confirmed };

    [Fact]
    public async Task FoodResearchOnlyMovesReviewedPublicFieldsBetweenFixedReadOnlyDestinations()
    {
        using var site = new IdentityTestSite();
        var source = new UsdaFixture();
        var credentials = new CredentialsSpy();
        var sdk = new CopilotSpy { Generate = (_, _, _) => Task.FromResult("""{"matches":[113,111]}""") };
        var local = new FakeProvider();
        using var app = ResearchApp(site, source, sdk, credentials, local);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        var owner = await ConnectResearchFixture(app, site);
        await SignInAsync(bob, site.Mail, Bob);
        var before = await CreateDraftAsync(alice, Lunch);
        var path = PathFor(before);
        using var ledger = IdentityTestSite.OpenDatabase(app);
        using var version = ledger.CreateCommand();
        version.CommandText = "PRAGMA data_version";
        var originalVersion = await version.ExecuteScalarAsync();
        var status = await JsonAsync(alice.SendAsync(HttpMethod.Get, Research));
        Assert.False(status.GetProperty("webSearchAvailable").GetBoolean());
        Assert.True(status.GetProperty("referenceAvailable").GetBoolean());
        Assert.False((await JsonAsync(bob.SendAsync(HttpMethod.Get, Research))).GetProperty("referenceAvailable").GetBoolean());
        await JsonAsync(alice.SendAsync(HttpMethod.Get, "/foods?query=zzzzzz"));
        Assert.Empty(source.Requests);
        Assert.Empty(credentials.Owners);
        var retrieved = await JsonAsync(alice.SendAsync(HttpMethod.Post, References, PublicQuery));
        Assert.Equal(2, source.Requests.Count);
        Assert.Empty(credentials.Owners);
        Assert.Empty(sdk.Opened);
        var docs = retrieved.GetProperty("references");
        Assert.Equal(3, docs.GetArrayLength());
        Assert.Equal("https://api.nal.usda.gov/fdc/v1/food/111?api_key=DEMO_KEY", Text(docs[0], "sourceUrl"));
        Assert.Equal("branded", Text(docs[0], "kind"));
        var label = docs[0].GetProperty("serving");
        Assert.Equal(54, label.GetProperty("size").GetInt32());
        Assert.Equal("g", Text(label, "unit"));
        Assert.Equal(130, label.GetProperty("caloriesKcal").GetInt32());
        Assert.Equal(0, label.GetProperty("fatG").GetInt32());
        Assert.Equal(JsonValueKind.Null, label.GetProperty("carbsG").ValueKind);
        Assert.Equal("dish", Text(docs[1], "kind"));
        Assert.Equal(JsonValueKind.Null, docs[1].GetProperty("serving").ValueKind);
        Assert.Equal("reference", Text(docs[2], "kind"));
        Assert.Equal(JsonValueKind.Null, docs[2].GetProperty("serving").ValueKind);
        var ticket = Text(retrieved, "reviewTicket");
        Assert.DoesNotContain("private-upstream", retrieved.GetRawText());
        var payload = CompareBody(ticket);
        await ProblemAsync(bob.SendAsync(HttpMethod.Post, CompareResearch, payload), HttpStatusCode.BadRequest, "invalid_food_review");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, CompareBody(ticket, confirmed: false)), HttpStatusCode.BadRequest, "invalid_food_research");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, CompareBody(ticket.Replace(ticket[4..8], "!!!!"))),
            HttpStatusCode.BadRequest, "invalid_food_review");
        Assert.Empty(credentials.Owners);
        Assert.Empty(sdk.Opened);
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, CompareBody(ticket, "not-text")),
            HttpStatusCode.UnprocessableEntity, "copilot_model_unavailable");
        Assert.Empty(sdk.Turns);
        var result = await JsonAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, payload));
        Assert.Equal("""{"matches":[113,111]}""", result.GetRawText());
        var (selected, prompt) = Assert.Single(sdk.Turns);
        Assert.Equal("chat-text", selected.Model);
        Assert.Equal(new[] { owner, owner }, credentials.Owners);
        Assert.Empty(CopilotSdk.Message(prompt).Attachments!);
        var options = CopilotSdk.SessionOptions(selected, prompt, HostedToken);
        Assert.Empty(options.Tools.AvailableTools!);
        Assert.Equal(new[] { "builtin:*", "mcp:*", "custom:*" }, options.Tools.ExcludedTools);
        Assert.Empty(options.Mcp.Servers!);
        using var content = JsonDocument.Parse(prompt.User);
        Assert.Equal(new[] { "publicQuery", "candidates" }, content.RootElement.EnumerateObject().Select(p => p.Name));
        Assert.Equal(Query, Text(content.RootElement, "publicQuery"));
        foreach (var candidate in content.RootElement.GetProperty("candidates").EnumerateArray())
            Assert.Equal(new[] { "id", "name", "kind", "brand" }, candidate.EnumerateObject().Select(p => p.Name));
        foreach (var hidden in new[] { "private-upstream", "serving", "api_key", "synthetic-fdc-key", HostedToken, owner, ticket, path, "Synthetic lunch", "Keep this note." })
            Assert.DoesNotContain(hidden, prompt.User);
        site.Clock.Advance(TimeSpan.FromMinutes(6));
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, CompareResearch, payload), HttpStatusCode.BadRequest, "invalid_food_review");
        Assert.Single(sdk.Turns);
        Assert.Equal(2, source.Requests.Count);
        Assert.Equal(0, local.Generations);
        Assert.Equal(before.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(alice);
        Assert.Equal(originalVersion, await version.ExecuteScalarAsync());
    }

    [Theory]
    [InlineData(true, false, "copilot_unavailable")]
    [InlineData(false, true, "food_reference_unavailable")]
    [InlineData(true, true, "copilot_not_connected")]
    public async Task FoodResearchRequiresBothOperatorGatesAndTheOwnerConnection(bool enabled, bool hosted, string failure)
    {
        using var site = new IdentityTestSite();
        var source = new UsdaFixture();
        var sdk = new CopilotSpy();
        using var app = ResearchApp(site, source, sdk, new(), new(), enabled, hosted);
        using var browser = IdentityTestSite.Browser(app);
        await browser.BootstrapAsync();
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, References, PublicQuery), HttpStatusCode.Unauthorized, "authentication_required");
        await SignInAsync(browser, site.Mail, Alice);
        var state = await JsonAsync(browser.SendAsync(HttpMethod.Get, Research));
        Assert.False(state.GetProperty("referenceAvailable").GetBoolean());
        Assert.False(state.GetProperty("webSearchAvailable").GetBoolean());
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, References, PublicQuery),
            failure == "copilot_not_connected" ? HttpStatusCode.Conflict : HttpStatusCode.ServiceUnavailable, failure);
        foreach (var path in new[] { References, CompareResearch })
        {
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, path, PublicQuery, r => r.Headers.Remove("X-CSRF-Token")),
                HttpStatusCode.Forbidden, "invalid_csrf");
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, path, PublicQuery, r =>
            {
                r.Headers.Remove("Origin");
                r.Headers.Add("Origin", "https://unrelated.test");
            }), HttpStatusCode.Forbidden, "invalid_origin");
        }
        Assert.Empty(source.Requests);
        Assert.Empty(sdk.Opened);
    }

    [Fact]
    public async Task FoodResearchRejectsOverridesPrivateInputsFabricatedToolsAndFabricatedEvidence()
    {
        using var site = new IdentityTestSite();
        var source = new UsdaFixture();
        var sdk = new CopilotSpy();
        using var app = ResearchApp(site, source, sdk, new(), new());
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        await ConnectResearchFixture(app, site);
        foreach (var body in new object[] {
            new { publicQuery = Query, confirmed = true, photo = "private-photo" },
            new { publicQuery = Query, confirmed = true, tools = new[] { new { name = "web_search", inputSchema = new { query = "str" } } } },
            new { publicQuery = Query, confirmed = true, endpoint = "https://unrelated.test" } })
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, References, body), HttpStatusCode.BadRequest, "invalid_request");
        foreach (var body in new[] { new { publicQuery = "private@example.test", confirmed = true },
            new { publicQuery = Query, confirmed = false }, new { publicQuery = "Food\nPrivate note", confirmed = true } })
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, References, body), HttpStatusCode.BadRequest, "invalid_food_research");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, References + "?tool=web_search", PublicQuery), HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, References, PublicQuery, Select("chat-text")),
            HttpStatusCode.BadRequest, "invalid_food_research");
        Assert.Empty(source.Requests);
        Assert.Empty(sdk.Opened);
        var receipt = await JsonAsync(browser.SendAsync(HttpMethod.Post, References, PublicQuery));
        var payload = CompareBody(Text(receipt, "reviewTicket"));
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        foreach (var invalid in new[] {
            """{"matches":[987654]}""", """{"matches":[111,111]}""", """{"matches":[111],"url":"https://unrelated.test"}""",
            """{"matches":[111],"calories":500}""", """{"matches":[],"matches":[111]}""", """{"tool":"web_search"}""" })
        {
            sdk.Generate = (_, _, _) => Task.FromResult(invalid);
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, CompareResearch, payload), HttpStatusCode.BadGateway, "food_comparison_invalid");
        }
        Assert.Equal(2, source.Requests.Count);
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData("redirect")]
    [InlineData("invented")]
    [InlineData("duplicate")]
    [InlineData("malformed-id")]
    [InlineData("oversize")]
    public async Task FoodResearchFailsClosedOnMalformedSourceWithoutFallback(string failure)
    {
        using var site = new IdentityTestSite();
        var source = new UsdaFixture { Failure = failure };
        var sdk = new CopilotSpy();
        using var app = ResearchApp(site, source, sdk, new(), new());
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        await ConnectResearchFixture(app, site);
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, References, PublicQuery), HttpStatusCode.ServiceUnavailable, "food_reference_unavailable");
        Assert.InRange(source.Requests.Count, 1, 2);
        Assert.Empty(sdk.Opened);
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task FoodResearchBoundsConcurrentDispatchAndQuotaEvenForEmptySearches()
    {
        using var site = new IdentityTestSite();
        var block = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var source = new UsdaFixture { Block = block.Task, Failure = "empty" };
        using var app = ResearchApp(site, source, new(), new(), new());
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        await ConnectResearchFixture(app, site);
        var first = browser.SendAsync(HttpMethod.Post, References, PublicQuery);
        try
        {
            await source.Started.Task.WaitAsync(TimeSpan.FromSeconds(4));
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, References, PublicQuery), HttpStatusCode.ServiceUnavailable, "ai_busy");
            Assert.Single(source.Requests);
        }
        finally { block.TrySetResult(); }
        var result = await JsonAsync(first);
        Assert.Empty(result.GetProperty("references").EnumerateArray());
        Assert.Equal(JsonValueKind.Null, result.GetProperty("reviewTicket").ValueKind);
        for (var i = 0; i < 7; i++) await JsonAsync(browser.SendAsync(HttpMethod.Post, References, PublicQuery));
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, References, PublicQuery), HttpStatusCode.TooManyRequests, "ai_quota");
        Assert.Equal(8, source.Requests.Count);
    }

    private static WebApplicationFactory<Program> ResearchApp(IdentityTestSite site, UsdaFixture source, CopilotSpy sdk,
        CredentialsSpy credentials, FakeProvider local, bool enabled = true, bool hosted = true) =>
        site.StartWith(services =>
        {
            HostedServices(local, sdk, credentials)(services);
            services.AddHttpClient(FoodResearchSource.ClientName).ConfigurePrimaryHttpMessageHandler(() => source);
        }, [.. CopilotConfig.Where(c => c.Item1 != "NomNomCam:Copilot:Enabled"), ("NomNomCam:Copilot:Enabled", hosted.ToString()), ("NomNomCam:CopilotFoodResearch:Enabled", enabled.ToString()),
            ("NomNomCam:CopilotFoodResearch:FdcApiKey", "synthetic-fdc-key")]);

    private static async Task<string> ConnectResearchFixture(WebApplicationFactory<Program> app, IdentityTestSite site)
    {
        using var scope = app.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<IdentityDbContext>();
        var owner = await db.Accounts.Select(a => a.Id).SingleAsync();
        const string appId = "SyntheticGitHubApp";
        db.CopilotConnections.Add(new() { AccountId = owner, Revision = "fixture", ClientId = appId,
            ProtectedAccess = scope.ServiceProvider.GetRequiredService<IDataProtectionProvider>()
                .CreateProtector("NomNomCam.GitHubCopilot.v1", owner, appId, "access").Protect(HostedToken),
            AccessExpiresAt = site.Clock.GetUtcNow().AddDays(1).ToUnixTimeMilliseconds() });
        await db.SaveChangesAsync();
        return owner;
    }

    private sealed class UsdaFixture : HttpMessageHandler
    {
        internal List<string> Requests { get; } = [];
        internal TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal Task? Block { get; init; }
        internal string? Failure { get; init; }
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var url = request.RequestUri!.AbsoluteUri;
            Requests.Add(url);
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.InRange(Requests.Count, 1, Failure == "empty" ? 8 : 2);
            Assert.Equal("synthetic-fdc-key", Assert.Single(request.Headers.GetValues("X-Api-Key")));
            Assert.Null(request.Headers.Authorization);
            Assert.Null(request.Headers.Referrer);
            Assert.False(request.Headers.Contains("Cookie"));
            using var json = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            var data = json.RootElement;
            Started.TrySetResult();
            if (Block is not null) await Block.WaitAsync(ct);
            if (url == "https://api.nal.usda.gov/fdc/v1/foods/search")
            {
                Assert.Equal(new[] { "query", "pageSize", "dataType" }, data.EnumerateObject().Select(p => p.Name));
                Assert.Equal(Query, Text(data, "query"));
                Assert.Equal(3, data.GetProperty("pageSize").GetInt32());
                if (Failure == "redirect") return new(HttpStatusCode.TemporaryRedirect) { Headers = { Location = new("https://unrelated.test/never") } };
                return Json(Failure switch {
                    "empty" => """{"foods":[]}""", "duplicate" => """{"foods":[],"foods":[]}""",
                    "malformed-id" => """{"foods":[{"fdcId":111},{"fdcId":"../unexpected"}]}""",
                    "oversize" => new string(' ', 512 * 1024 + 1),
                    _ => """{"foods":[{"fdcId":111,"url":"https://unrelated.test"},{"fdcId":112},{"fdcId":113}]}""" });
            }
            Assert.Equal("https://api.nal.usda.gov/fdc/v1/foods", url);
            Assert.Equal(new[] { "fdcIds", "format", "nutrients" }, data.EnumerateObject().Select(p => p.Name));
            Assert.Equal("[111,112,113]", data.GetProperty("fdcIds").GetRawText());
            return Json(Failure == "invented" ? """[{"fdcId":444}]""" : """
                [{"fdcId":113,"dataType":"Foundation","description":"Beans","url":"https://unrelated.test/private-upstream"},
                 {"fdcId":112,"dataType":"Survey (FNDDS)","description":"Bean taco","servingSize":53,"servingSizeUnit":"g","labelNutrients":{"calories":{"value":900}}},
                 {"fdcId":111,"dataType":"Branded","description":"Bean and cheese taco","brandOwner":"Fixture","servingSize":54,"servingSizeUnit":"GRM",
                  "ingredients":"private-upstream arbitrary content","foodNutrients":[{"amount":9999}],"labelNutrients":{"calories":{"value":130},"protein":{"value":6},"fat":{"value":0}}}]
                """);
        }
        private static HttpResponseMessage Json(string content) => new(HttpStatusCode.OK)
        { Content = new StringContent(content, Encoding.UTF8, "application/json") };
    }
}
