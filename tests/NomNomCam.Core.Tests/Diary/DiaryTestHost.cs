using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Identity;
using NomNomCam.Core;
using NomNomCam.Core.Diary;
using Xunit;

namespace NomNomCam.Core.Tests.Diary;

internal sealed class DiaryTestHost : IAsyncDisposable
{
    public const string Alice = "c225cee8-57b8-4865-91dd-75deb760013a";
    public const string Bob = "02ba6a4e-98b6-4b1f-af53-ca0ec4118a88";
    public const string Prefix = "api/v1/";
    public static readonly DiaryDocumentInput Lunch = new("Lunch", "2026-12-05T12:00:00Z", new(2026, 12, 5),
        [new(true, new Portion(1, "serving"), Name: "Beans", ManualPerUnit: new(100000, 18000, 7000, 1000))]);

    private readonly WebApplication app;
    private readonly HttpClient client;
    private readonly string directory;
    private readonly string connectionString;

    private DiaryTestHost(WebApplication app, string directory, string connectionString, TestClock clock)
    {
        this.app = app;
        this.directory = directory;
        this.connectionString = connectionString;
        Clock = clock;
        client = app.GetTestClient();
        client.BaseAddress = new("http://localhost/nomnomcam/");
    }

    public TestClock Clock { get; }
    public IServiceProvider Services => app.Services;

    public static async Task<DiaryTestHost> StartAsync(SaveChangesInterceptor? interceptor = null)
    {
        var directory = Path.Combine(AppContext.BaseDirectory, $"diary-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(directory);
        var connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(directory, "nomnomcam.db"),
            ForeignKeys = true, DefaultTimeout = 5, Pooling = false
        }.ConnectionString;

        WebApplication? app = null;
        try
        {
            await using (var sqlite = new SqliteConnection(connectionString))
            {
                await sqlite.OpenAsync();
                await using var identity = sqlite.CreateCommand();
                identity.CommandText = """
                    PRAGMA journal_mode = WAL;
                    CREATE TABLE accounts (id TEXT NOT NULL PRIMARY KEY);
                    CREATE TABLE __identity_migrations (MigrationId TEXT NOT NULL PRIMARY KEY, ProductVersion TEXT NOT NULL);
                    INSERT INTO __identity_migrations VALUES ('TestIdentitySeam', '10.0.15');
                    INSERT INTO accounts VALUES ($alice), ($bob);
                    """;
                identity.Parameters.AddWithValue("$alice", Alice);
                identity.Parameters.AddWithValue("$bob", Bob);
                await identity.ExecuteNonQueryAsync();
            }

            var clock = new TestClock(new(2026, 12, 5, 12, 0, 0, TimeSpan.Zero));
            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseTestServer();
            builder.Services.AddAuthentication("DiaryTests")
                .AddScheme<AuthenticationSchemeOptions, TestAuthentication>("DiaryTests", _ => { });
            builder.Services.AddAuthorization();
            builder.Services.AddSingleton<TimeProvider>(clock);
            builder.Services.AddDiary(connectionString);
            if (interceptor is not null)
            {
                builder.Services.AddDbContext<DiaryDbContext>((_, options) => options.AddInterceptors(interceptor));
            }

            app = builder.Build();
            app.UsePathBase("/nomnomcam");
            app.UseRouting();
            app.UseAuthentication();
            app.UseAuthorization();
            app.MapDiaryEndpoints();
            await app.Services.MigrateDiaryAsync();
            await app.StartAsync();
            return new DiaryTestHost(app, directory, connectionString, clock);
        }
        catch
        {
            if (app is not null) await app.DisposeAsync();
            Directory.Delete(directory, recursive: true);
            throw;
        }
    }

    public async Task<HttpResponseMessage> SendAsync(HttpMethod method, string path, object? body = null,
        string? key = null, string? owner = Alice, string zone = "UTC", CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(method, Prefix + path);
        if (body is not null) request.Content = body as HttpContent ?? JsonContent.Create(body);
        if (key is not null) request.Headers.Add("Idempotency-Key", key);
        if (owner is not null) request.Headers.Add("X-Test-Owner", owner);
        request.Headers.Add("X-Test-Zone", zone);
        return await client.SendAsync(request, ct);
    }

    public async Task<JsonElement> CreateAsync(DiaryDocumentInput? document = null, string owner = Alice,
        string zone = "UTC")
    {
        using var result = await SendAsync(HttpMethod.Post, "drafts", document ?? Lunch, owner: owner, zone: zone);
        var draft = await JsonAsync(result, HttpStatusCode.Created);
        Assert.Equal($"/nomnomcam/api/v1/drafts/{Id(draft, "draftId")}", result.Headers.Location?.OriginalString);
        return draft;
    }

    public async Task<JsonElement> ConfirmAsync(string id, int revision, string key, string owner = Alice)
    {
        var outcome = await JsonAsync(SendAsync(HttpMethod.Post, $"drafts/{id}/confirm",
            new { expectedRevision = revision }, key, owner));
        Assert.Equal(new[] { "mealId", "version" }, outcome.EnumerateObject().Select(x => x.Name).Order());
        return outcome;
    }

    public Task<JsonElement> MealAsync(string id, string owner = Alice) =>
        JsonAsync(SendAsync(HttpMethod.Get, $"meals/{id}", owner: owner));

    public Task<JsonElement> DayAsync(string owner = Alice, string zone = "UTC", string query = "") =>
        JsonAsync(SendAsync(HttpMethod.Get, $"diary{query}", owner: owner, zone: zone));

    public async Task<object?> ScalarAsync(string sql, string? owner = null)
    {
        await using var sqlite = new SqliteConnection(connectionString);
        await sqlite.OpenAsync();
        await using var command = sqlite.CreateCommand();
        command.CommandText = sql;
        if (owner is not null) command.Parameters.AddWithValue("$owner", owner);
        return await command.ExecuteScalarAsync();
    }

    public async ValueTask DisposeAsync()
    {
        client.Dispose();
        await app.DisposeAsync();
        Directory.Delete(directory, recursive: true);
    }

    public static async Task<JsonElement> JsonAsync(Task<HttpResponseMessage> request, HttpStatusCode status = HttpStatusCode.OK)
    {
        using var response = await request;
        return await JsonAsync(response, status);
    }

    private static async Task<JsonElement> JsonAsync(HttpResponseMessage response, HttpStatusCode status)
    {
        var text = await response.Content.ReadAsStringAsync();
        Assert.True(status == response.StatusCode, $"Expected {status}, got {response.StatusCode}: {text}");
        Assert.True(response.Headers.CacheControl is { Private: true, NoStore: true });
        using var json = JsonDocument.Parse(text);
        return json.RootElement.Clone();
    }

    public static async Task ProblemAsync(Task<HttpResponseMessage> request, int status, string code)
    {
        using var response = await request;
        var problem = await JsonAsync(response, (HttpStatusCode)status);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        Assert.Equal("about:blank", problem.GetProperty("type").GetString());
        Assert.Equal(status, problem.GetProperty("status").GetInt32());
        Assert.Equal(code, problem.GetProperty("code").GetString());
        Assert.False(string.IsNullOrEmpty(problem.GetProperty("requestId").GetString()));
    }

    public static string Id(JsonElement element, string property) => element.GetProperty(property).GetString()!;
    public static JsonElement Document(JsonElement resource) => resource.GetProperty("document");
    public static JsonElement[] Items(JsonElement resource) => Document(resource).GetProperty("items").EnumerateArray().ToArray();
    public static Nutrition Totals(JsonElement documentOrDay) =>
        documentOrDay.GetProperty("totals").Deserialize<Nutrition>(new JsonSerializerOptions(JsonSerializerDefaults.Web));

    public sealed class TestClock(DateTimeOffset now) : TimeProvider
    {
        private long ticks = now.UtcTicks;
        public override DateTimeOffset GetUtcNow() => new(Interlocked.Read(ref ticks), TimeSpan.Zero);
        public void Set(DateTimeOffset utc) => Interlocked.Exchange(ref ticks, utc.UtcTicks);
        public void Advance(TimeSpan span) => Interlocked.Add(ref ticks, span.Ticks);
    }

    private sealed class TestAuthentication(IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger,
        UrlEncoder encoder) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        protected override Task<AuthenticateResult> HandleAuthenticateAsync()
        {
            if (!Request.Headers.TryGetValue("X-Test-Owner", out var owner))
            {
                return Task.FromResult(AuthenticateResult.NoResult());
            }

            Claim[] claims =
            [
                new(ClaimTypes.NameIdentifier, owner.ToString()),
                new(IdentityClaims.TimeZone, Request.Headers["X-Test-Zone"].ToString())
            ];
            return Task.FromResult(AuthenticateResult.Success(
                new AuthenticationTicket(new ClaimsPrincipal(new ClaimsIdentity(claims, Scheme.Name)), Scheme.Name)));
        }
    }
}
