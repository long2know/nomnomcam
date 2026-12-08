using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Storage;

namespace NomNomCam.Api.Tests;

internal sealed class IdentityTestSite : IDisposable
{
    internal const string Mount = "/nomnomcam";
    private readonly string root = Path.Combine(AppContext.BaseDirectory, "identity-fixtures", Guid.NewGuid().ToString("N"));
    private readonly List<WebApplicationFactory<Program>> factories = [];
    private readonly HashSet<string> testDataDirectories = [];
    internal string ContentRoot => root;
    internal string DataDirectory => Path.Combine(root, "data");
    internal string LegacyKeyFile => Path.Combine(root, "identity.key");
    internal TestClock Clock { get; }
    internal TestMailbox Mail { get; } = new();

    internal IdentityTestSite(DateTimeOffset? now = null)
    {
        Clock = new(now);
        Directory.CreateDirectory(Path.Combine(root, "contracts"));
        Directory.CreateDirectory(Path.Combine(root, "wwwroot", "_expo"));
        foreach (var name in new[] { "rice-correction.v1.json", "openapi.v1.json" })
            File.Copy(Path.Combine(AppContext.BaseDirectory, "contracts", name), Path.Combine(root, "contracts", name));
        File.WriteAllText(Path.Combine(root, "wwwroot", "build-base.json"), """{"baseUrl":"/nomnomcam"}""");
        File.WriteAllText(Path.Combine(root, "wwwroot", "index.html"), """<script src="/nomnomcam/_expo/index.js"></script>""");
        File.WriteAllText(Path.Combine(root, "wwwroot", "_expo", "index.js"), "");
        File.WriteAllText(LegacyKeyFile, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
    }

    internal string CreatePrivateDirectory(string name)
    {
        var path = Path.Combine(root, name);
        if (OperatingSystem.IsWindows())
            Directory.CreateDirectory(path);
        else
            Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        return path;
    }

    internal WebApplicationFactory<Program> Start(params (string Name, string Value)[] configuration) =>
        StartWith(null, configuration);

    internal WebApplicationFactory<Program> StartWith(Action<IServiceCollection>? configure,
        params (string Name, string Value)[] configuration) =>
        StartWith(configure, false, configuration);

    internal WebApplicationFactory<Program> StartWithSmtp(params (string Name, string Value)[] configuration) =>
        StartWith(null, true, configuration);

    private WebApplicationFactory<Program> StartWith(Action<IServiceCollection>? configure, bool useSmtp,
        (string Name, string Value)[] configuration)
    {
        var directory = configuration.LastOrDefault(row => row.Name.Equals("NomNomCam:DataDirectory", StringComparison.OrdinalIgnoreCase)).Value;
        testDataDirectories.Add(Path.GetFullPath(directory ?? DataDirectory, root));
        var factory = new FixtureFactory(this, configuration, configure, useSmtp);
        factories.Add(factory);
        return factory;
    }

    internal static BrowserClient Browser(WebApplicationFactory<Program> factory, string origin = "https://nomnomcam.test",
        CookieContainer? cookies = null) => new(factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            BaseAddress = new Uri(origin),
            AllowAutoRedirect = false,
            HandleCookies = false
        }), cookies ?? new CookieContainer());

    internal static SqliteConnection OpenDatabase(WebApplicationFactory<Program> factory)
    {
        var connection = new SqliteConnection(factory.Services.GetRequiredService<NomNomCamDatabase>().ConnectionString);
        connection.Open();
        return connection;
    }

    public void Dispose()
    {
        foreach (var factory in factories)
            factory.Dispose();
        foreach (var directory in testDataDirectories)
        {
            using var connection = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = Path.Combine(directory, "nomnomcam.db"),
                ForeignKeys = true,
                DefaultTimeout = 5
            }.ToString());
            SqliteConnection.ClearPool(connection);
        }
        Directory.Delete(root, recursive: true);
    }

    private sealed class FixtureFactory(IdentityTestSite site, (string Name, string Value)[] configuration,
        Action<IServiceCollection>? configure, bool useSmtp)
        : WebApplicationFactory<Program>
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            builder.UseContentRoot(site.root);
            builder.ConfigureAppConfiguration((_, config) =>
            {
                var defaults = new Dictionary<string, string?>
                {
                    ["BASE_URL"] = Mount,
                    ["NomNomCam:DataDirectory"] = site.DataDirectory
                };
                if (!useSmtp)
                    defaults["NomNomCam:Accounts:Enabled"] = "true";
                config.AddInMemoryCollection(defaults);
                config.AddInMemoryCollection(configuration.Select(row => new KeyValuePair<string, string?>(row.Name, row.Value)));
            });
            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<TimeProvider>();
                services.AddSingleton<TimeProvider>(site.Clock);
                if (!useSmtp)
                {
                    services.RemoveAll<IIdentityMail>();
                    services.AddSingleton<IIdentityMail>(site.Mail);
                }
                configure?.Invoke(services);
            });
        }
    }
}

internal sealed class TestClock(DateTimeOffset? now = null) : TimeProvider
{
    private long ticks = (now ?? new DateTimeOffset(2026, 12, 5, 0, 0, 0, TimeSpan.Zero)).UtcTicks;
    public override DateTimeOffset GetUtcNow() => new(Interlocked.Read(ref ticks), TimeSpan.Zero);
    internal void Advance(TimeSpan amount) => Interlocked.Add(ref ticks, amount.Ticks);
}

internal sealed class TestMailbox : IIdentityMail
{
    private readonly ConcurrentQueue<(string Address, string Code, ChallengePurpose Purpose)> messages = new();
    public bool IsConfigured { get; set; } = true;
    internal bool FailDelivery { get; set; }
    internal int Count => messages.Count;
    internal string Code(string address, ChallengePurpose purpose) =>
        messages.Last(message => message.Address == address && message.Purpose == purpose).Code;

    public Task<bool> SendAsync(string recipient, string code, ChallengePurpose purpose, CancellationToken cancellationToken)
    {
        messages.Enqueue((recipient, code, purpose));
        return Task.FromResult(!FailDelivery);
    }
}

internal sealed class BrowserClient(HttpClient client, CookieContainer cookies) : IDisposable
{
    internal CookieContainer Cookies => cookies;
    internal string? Csrf { get; private set; }

    internal async Task<JsonElement> BootstrapAsync()
    {
        using var response = await SendAsync(HttpMethod.Get, "/auth/session");
        response.EnsureSuccessStatusCode();
        IdentityApiTests.AssertPrivate(response);
        var state = await response.Content.ReadFromJsonAsync<JsonElement>();
        Csrf = state.GetProperty("csrfToken").GetString();
        return state;
    }

    internal Cookie? Cookie(string name) =>
        cookies.GetCookies(new Uri(client.BaseAddress!, $"{IdentityTestSite.Mount}/api/v1/auth/session"))[name];

    internal async Task<HttpResponseMessage> SendAsync(HttpMethod method, string path, object? body = null,
        Action<HttpRequestMessage>? change = null, bool keepCookies = true, CancellationToken cancellation = default)
    {
        var route = path.StartsWith("/health/", StringComparison.Ordinal) ? path : $"/api/v1{path}";
        var uri = new Uri(client.BaseAddress!, IdentityTestSite.Mount + route);
        using var request = new HttpRequestMessage(method, uri);
        if (body is not null)
            request.Content = JsonContent.Create(body);
        if (method != HttpMethod.Get)
        {
            request.Headers.Add("Origin", uri.GetLeftPart(UriPartial.Authority));
            if (Csrf is not null)
                request.Headers.Add("X-CSRF-Token", Csrf);
        }
        var cookieHeader = cookies.GetCookieHeader(uri);
        if (cookieHeader.Length > 0)
            request.Headers.Add("Cookie", cookieHeader);
        change?.Invoke(request);
        var response = await client.SendAsync(request, cancellation);
        if (keepCookies && response.Headers.TryGetValues("Set-Cookie", out var headers))
        {
            foreach (var header in headers)
                cookies.SetCookies(uri, header);
        }
        return response;
    }

    public void Dispose() => client.Dispose();
}
