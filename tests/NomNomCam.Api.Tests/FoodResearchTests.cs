using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NomNomCam.Api.FoodResearch;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed class FoodResearchTests
{
    private const string PathName = "/food-research/google", Name = "pork xiao long bao", Marker = "ONLY_IN_UPSTREAM";
    private const string Redirect = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
    private const string Sentence = "🥟 薄皮: café label.";
    private static readonly object Body = new { query = Name };
    private static string Template => File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures/google-empty-widget.html"));

    [Theory]
    [InlineData(false, false, "gemini-3.1-flash-lite")]
    [InlineData(true, false, "gemini-3.1-flash-lite")]
    [InlineData(true, true, "https://not-a-model.invalid")]
    public async Task DefaultOrIncompleteConfigurationNeverCallsTheProvider(bool enable, bool secretFile, string model)
    {
        using var site = new IdentityTestSite();
        var fake = new Upstream();
        using var app = Start(site, fake, enable, secretFile, model);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, "research-disabled@example.test");
        var status = await Result(browser.SendAsync(HttpMethod.Get, PathName));
        Assert.False(status.GetProperty("configured").GetBoolean());
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathName, Body), HttpStatusCode.ServiceUnavailable, "research_unavailable");
        Assert.Equal(0, fake.Calls);
    }

    [Fact]
    public async Task NoGuestCrossOriginExtraFieldFileOrOversizedBodyCanReachGoogle()
    {
        using var site = new IdentityTestSite();
        var fake = new Upstream();
        using var app = Start(site, fake);
        using var browser = IdentityTestSite.Browser(app);
        await browser.BootstrapAsync();
        await ProblemAsync(browser.SendAsync(HttpMethod.Get, PathName), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathName, Body), HttpStatusCode.Unauthorized, "authentication_required");
        await SignInAsync(browser, site.Mail, "research-validation@example.test");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathName, Body, r => r.Headers.Remove("X-CSRF-Token")),
            HttpStatusCode.Forbidden, "invalid_csrf");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathName, Body, r => { r.Headers.Remove("Origin"); r.Headers.Add("Origin", "https://elsewhere.test"); }),
            HttpStatusCode.Forbidden, "invalid_origin");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathName + "?copy=true", Body), HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathName, Body, r => r.Headers.Add("X-NomNomCam-Copilot-Source", "notebook")),
            HttpStatusCode.BadRequest, "invalid_request");
        foreach (var raw in new[] {
            "{}", """{"query":"rice","query":"beans"}""", """{"query":"tea","photo":"bytes"}""",
            """{"query":"rice","model":"anything"}""", """{"query":"rice","endpoint":"https://elsewhere.test"}""",
            """{"query":"beans","notes":"private"}""", """{"query":"https://elsewhere.test"}""",
            """{"query":"rice\ninstructions"}""", """{"query":"a b c d e f g h i j k"}""", """{"query":"     "}""",
            """{"query":"user@example.test"}""", JsonSerializer.Serialize(new { query = new string('a', 81) }) })
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathName, change: r => r.Content = new StringContent(raw, Encoding.UTF8, "application/json")),
                HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathName, change: r => r.Content = new MultipartFormDataContent()),
            HttpStatusCode.UnsupportedMediaType, "unsupported_media_type");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathName, new { query = new string('x', 2048) }),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        Assert.Equal(0, fake.Calls);
    }

    [Fact]
    public async Task OnlyOneFixedRequestAndVerifiedDisplayReturnWithoutPrivateInputsOrDiaryWrites()
    {
        using var site = new IdentityTestSite();
        var fake = new Upstream();
        fake.Respond = async (request, ct) =>
        {
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent", request.RequestUri?.AbsoluteUri);
            Assert.True(request.Headers.GetValues("x-goog-api-key").Single() == fake.Key, "Only the fixture server key is used");
            Assert.Equal(new[] { "Accept", "x-goog-api-key" }, request.Headers.Select(h => h.Key).Order(StringComparer.Ordinal));
            var input = await request.Content!.ReadFromJsonAsync<JsonElement>(ct);
            Assert.Equal(new[] { "contents", "generationConfig", "systemInstruction", "tools" }, input.EnumerateObject().Select(p => p.Name).Order());
            var part = Assert.Single(Assert.Single(input.GetProperty("contents").EnumerateArray()).GetProperty("parts").EnumerateArray());
            Assert.Equal("text", Assert.Single(part.EnumerateObject()).Name);
            Assert.Equal(Name, part.GetProperty("text").GetString());
            Assert.Equal("google_search", Assert.Single(Assert.Single(input.GetProperty("tools").EnumerateArray()).EnumerateObject()).Name);
            return Reply();
        };
        using var app = Start(site, fake);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, "research-request@example.test");
        Assert.True((await Result(browser.SendAsync(HttpMethod.Get, PathName))).GetProperty("configured").GetBoolean());
        Assert.Equal(0, fake.Calls);
        var result = await Result(browser.SendAsync(HttpMethod.Post, PathName, Body));
        Assert.Equal(Sentence, result.GetProperty("text").GetString());
        var citation = Assert.Single(result.GetProperty("citations").EnumerateArray());
        Assert.Equal(Sentence.IndexOf("café", StringComparison.Ordinal), citation.GetProperty("start").GetInt32());
        Assert.Equal(Sentence.Length, citation.GetProperty("end").GetInt32());
        Assert.Equal("café label.", citation.GetProperty("text").GetString());
        Assert.Equal(0, Assert.Single(citation.GetProperty("sources").EnumerateArray()).GetInt32());
        Assert.Equal(Redirect + "SyntheticSource", Assert.Single(result.GetProperty("sources").EnumerateArray()).GetProperty("href").GetString());
        var widget = result.GetProperty("suggestions");
        Assert.True(widget.GetProperty("template").GetString() == Template);
        Assert.Equal(new[] { "pork dumplings", "portion & label" }, widget.GetProperty("links").EnumerateArray().Select(e => e.GetProperty("title").GetString()));
        Assert.Equal(1, fake.Calls);
        Assert.False(result.GetRawText().Contains(fake.Key) || result.GetRawText().Contains(Marker));
        Assert.False(fake.LogLeak);
        using var db = IdentityTestSite.OpenDatabase(app);
        using var command = db.CreateCommand();
        command.CommandText = "SELECT (SELECT count(*) FROM diary_drafts)+(SELECT count(*) FROM diary_meals)+(SELECT count(*) FROM diary_confirmations)";
        Assert.Equal(0L, command.ExecuteScalar());
    }

    [Fact]
    public async Task FailedUpstreamIsBoundedRedactedAndNeverRetried()
    {
        using var site = new IdentityTestSite();
        var fake = new Upstream();
        using var app = Start(site, fake);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, "research-bounds@example.test");
        var cases = new (Func<HttpResponseMessage> Make, int Status, string Code)[]
        {
            (() => new(HttpStatusCode.Redirect) { Headers = { Location = new("https://elsewhere.test") }, Content = new StringContent(Marker) }, 503, "research_unavailable"),
            (() => new(HttpStatusCode.OK) { Content = new StringContent(Marker, Encoding.UTF8, "text/html") }, 502, "research_display_unsupported"),
            (() => new(HttpStatusCode.OK) { Content = new StreamContent(new NonSeekable(new byte[96 * 1024 + 1])) { Headers = { ContentType = new("application/json") } } }, 502, "research_display_unsupported"),
            (() => new(HttpStatusCode.OK) { Content = new StringContent("""{"candidates":[]}""", Encoding.UTF8, "application/json") }, 422, "research_not_grounded"),
            (() => new(HttpStatusCode.OK) { Content = new StringContent(Marker, Encoding.UTF8, "application/json") }, 502, "research_display_unsupported"),
            (() => throw new TaskCanceledException(Marker), 504, "research_timeout")
        };
        foreach (var (make, code, name) in cases)
        {
            fake.Respond = (_, _) => Task.FromResult(make());
            using var response = await browser.SendAsync(HttpMethod.Post, PathName, Body);
            Assert.Equal(code, (int)response.StatusCode);
            var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(name, problem.GetProperty("code").GetString());
            Assert.False(problem.GetRawText().Contains(Marker) || problem.GetRawText().Contains(fake.Key));
            site.Clock.Advance(TimeSpan.FromMinutes(11));
        }
        Assert.Equal(cases.Length, fake.Calls);
        Assert.False(fake.LogLeak);
    }

    [Theory]
    [InlineData("offset")] [InlineData("quote")] [InlineData("source-index")] [InlineData("extra-attribution")]
    [InlineData("source-host")] [InlineData("suggestion-host")] [InlineData("logo")] [InlineData("pixels")]
    [InlineData("script")] [InlineData("style")] [InlineData("missing-chip")] [InlineData("extra-chip")]
    public void MissingUnsafeOrIncompatibleMetadataNeverProducesAPartialResult(string change)
    {
        var body = Payload();
        var c = body["candidates"]![0]!;
        var m = c["groundingMetadata"]!;
        var s = m["groundingSupports"]![0]!;
        var point = m["searchEntryPoint"]!;
        var html = point["renderedContent"]!.GetValue<string>();
        switch (change)
        {
            case "offset": s["segment"]!["startIndex"] = 1; break; // middle of the emoji
            case "quote": s["segment"]!["text"] = "different"; break;
            case "source-index": s["groundingChunkIndices"]![0] = 9; break;
            case "extra-attribution": c["citationMetadata"] = new JsonObject { ["citationSources"] = new JsonArray(new JsonObject()) }; break;
            case "source-host": m["groundingChunks"]![0]!["web"]!["uri"] = "https://127.0.0.1/"; break;
            case "suggestion-host": point["renderedContent"] = html.Replace(Redirect, "https://other.invalid/"); break;
            case "logo": point["renderedContent"] = html.Replace("logo-light", "other-logo"); break;
            case "pixels": point["renderedContent"] = html + "<img src='https://invalid.test/pixel'>"; break;
            case "script": point["renderedContent"] = html.Replace("class=\"chip\"", "class=\"chip\" onclick=\"alert(1)\""); break;
            case "style": point["renderedContent"] = html.Replace("<style>", "<style>@import 'https://other.invalid/style';"); break;
            case "missing-chip": m["webSearchQueries"]![1] = "another suggestion"; break;
            case "extra-chip": point["renderedContent"] = html.Replace("\n  </div>\n</div>", $"\n    <a class=\"chip\" href=\"{Redirect}Extra\">more</a>\n  </div>\n</div>"); break;
        }
        Assert.Equal("research_display_unsupported", Assert.Throws<ResearchProblem>(() => GroundedDisplay.Read(JsonSerializer.SerializeToUtf8Bytes(body))).Code);
    }

    [Fact]
    public async Task ConcurrentAndRepeatedCallsAreLimitedPerAccountNotSharedAsResults()
    {
        using var site = new IdentityTestSite();
        var fake = new Upstream();
        using var app = Start(site, fake);
        using var a = IdentityTestSite.Browser(app);
        using var b = IdentityTestSite.Browser(app);
        await SignInAsync(a, site.Mail, "research-a@example.test");
        await SignInAsync(b, site.Mail, "research-b@example.test");
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fake.Respond = async (_, ct) => { started.TrySetResult(); await release.Task.WaitAsync(ct); return Reply(); };
        var first = a.SendAsync(HttpMethod.Post, PathName, Body);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        try
        {
            await ProblemAsync(a.SendAsync(HttpMethod.Post, PathName, Body), HttpStatusCode.TooManyRequests, "research_rate_limited");
            fake.Respond = (_, _) => Task.FromResult(Reply());
            Assert.Equal(JsonValueKind.String, (await Result(b.SendAsync(HttpMethod.Post, PathName, Body))).GetProperty("text").ValueKind);
            var status = await Result(b.SendAsync(HttpMethod.Get, PathName));
            Assert.Equal("configured", Assert.Single(status.EnumerateObject()).Name);
        }
        finally { release.TrySetResult(); }
        _ = await Result(first);
        for (var i = 0; i < 2; i++) _ = await Result(a.SendAsync(HttpMethod.Post, PathName, Body));
        await ProblemAsync(a.SendAsync(HttpMethod.Post, PathName, Body), HttpStatusCode.TooManyRequests, "research_rate_limited");
        Assert.Equal(4, fake.Calls);
        site.Clock.Advance(TimeSpan.FromMinutes(11));
        _ = await Result(a.SendAsync(HttpMethod.Post, PathName, Body));
        Assert.Equal(5, fake.Calls);
    }

    private static async Task<JsonElement> Result(Task<HttpResponseMessage> task)
    {
        using var response = await task;
        Assert.Equal(HttpStatusCode.OK, response.StatusCode); // Never print the reply to diagnose a failure.
        IdentityApiTests.AssertPrivate(response);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    [Fact]
    public void RotatingAccountsCannotExceedTheInstanceBudget()
    {
        var clock = new TestClock();
        var limits = new ResearchAdmission(clock);
        for (var i = 0; i < 30; i++)
        {
            using var slot = limits.TryEnter($"fixture-{i}");
            Assert.NotNull(slot);
        }
        Assert.Null(limits.TryEnter("another-fixture"));
        clock.Advance(TimeSpan.FromHours(1));
        using var later = limits.TryEnter("another-fixture");
        Assert.NotNull(later);
    }

    private static WebApplicationFactory<Program> Start(IdentityTestSite site, Upstream fake, bool enabled = true,
        bool file = true, string model = "gemini-3.1-flash-lite")
    {
        var path = Path.Combine(site.ContentRoot, "synthetic-research-key");
        if (file) File.WriteAllText(path, fake.Key + "\n");
        return site.StartWith(services =>
        {
            services.AddHttpClient(GoogleFoodResearch.ClientName).ConfigurePrimaryHttpMessageHandler(() => fake);
            services.AddLogging(log => { log.ClearProviders(); log.AddProvider(new PrivacyLog(fake)); });
        }, ("NomNomCam:FoodResearch:Google:Enabled", enabled.ToString()), ("NomNomCam:FoodResearch:Google:Model", model),
            ("NomNomCam:FoodResearch:Google:ApiKeyFile", path));
    }

    private static HttpResponseMessage Reply() => new(HttpStatusCode.OK) { Content = JsonContent.Create(Payload()) };
    private static JsonNode Payload()
    {
        var chips = $"\n    <a class=\"chip\" href=\"{Redirect}Pork\">pork dumplings</a>" +
            $"\n    <a class=\"chip\" href=\"{Redirect}Label\">portion &amp; label</a>\n  ";
        var html = Template.Replace("<div class=\"carousel\"></div>", $"<div class=\"carousel\">{chips}</div>");
        return JsonSerializer.SerializeToNode(new
        {
            responseId = Marker, candidates = new[] { new
            {
                finishReason = "STOP", content = new { parts = new[] { new { text = Sentence } } },
                groundingMetadata = new
                {
                    searchEntryPoint = new { renderedContent = html }, webSearchQueries = new[] { "pork dumplings", "portion & label" },
                    groundingChunks = new[] { new { web = new { uri = Redirect + "SyntheticSource", title = "Synthetic label" } } },
                    groundingSupports = new[] { new { segment = new { startIndex = Encoding.UTF8.GetByteCount("🥟 薄皮: "),
                        endIndex = Encoding.UTF8.GetByteCount(Sentence), text = "café label." }, groundingChunkIndices = new[] { 0 } } }
                }
            } }
        })!;
    }

    private sealed class NonSeekable(byte[] bytes) : MemoryStream(bytes) { public override bool CanSeek => false; }
    private sealed class Upstream : HttpMessageHandler
    {
        internal readonly string Key = "synthetic.fixture-" + Guid.NewGuid().ToString("N");
        internal int Calls;
        internal bool LogLeak;
        internal Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> Respond = (_, _) => Task.FromResult(Reply());
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Interlocked.Increment(ref Calls);
            return Respond(request, ct);
        }
    }

    private sealed class PrivacyLog(Upstream f) : ILoggerProvider, ILogger
    {
        public ILogger CreateLogger(string _) => this;
        public bool IsEnabled(LogLevel _) => true;
        public IDisposable? BeginScope<T>(T state) where T : notnull => null;
        public void Dispose() { }
        public void Log<T>(LogLevel level, EventId id, T state, Exception? ex, Func<T, Exception?, string> format)
        {
            var text = format(state, ex) + ex?.Message;
            if (text.Contains(f.Key) || text.Contains(Name) || text.Contains(Sentence) || text.Contains(Marker)) f.LogLeak = true;
        }
    }
}
