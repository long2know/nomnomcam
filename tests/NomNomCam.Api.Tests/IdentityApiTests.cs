using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Net.Http.Headers;
using NomNomCam.Api.Identity;
using Xunit;

namespace NomNomCam.Api.Tests;

public sealed class IdentityApiTests
{
    private const string BrowserCookie = "__Secure-NomNomCam.Browser.v1";
    private const string SessionCookie = "__Secure-NomNomCam.Session.v1";
    private static readonly HttpMethod Patch = HttpMethod.Patch;

    [Fact]
    public async Task BrowserWritesRequireMatchingOriginAndFrameworkAntiforgeryForCurrentIdentity()
    {
        using var site = new IdentityTestSite();
        using var browser = IdentityTestSite.Browser(site.Start());
        var guest = await browser.BootstrapAsync();
        Assert.False(guest.GetProperty("authenticated").GetBoolean());
        Assert.True(guest.GetProperty("available").GetBoolean());
        Assert.Null(guest.GetProperty("timeZone").GetString());
        Assert.NotEmpty(browser.Csrf!);

        var input = new { email = "protect@example.test" };
        await AssertProblem(HttpStatusCode.Forbidden, "invalid_origin",
            await browser.SendAsync(HttpMethod.Post, "/auth/code", input, request => request.Headers.Remove("Origin")));
        await AssertProblem(HttpStatusCode.Forbidden, "invalid_origin",
            await browser.SendAsync(HttpMethod.Post, "/auth/code", input, request => ReplaceHeader(request, "Origin", "https://sibling.test")));
        await AssertProblem(HttpStatusCode.Forbidden, "invalid_csrf",
            await browser.SendAsync(HttpMethod.Post, "/auth/code", input, request => request.Headers.Remove("X-CSRF-Token")));
        await AssertProblem(HttpStatusCode.Forbidden, "invalid_csrf",
            await browser.SendAsync(HttpMethod.Post, "/auth/code", input, request => ReplaceHeader(request, "X-CSRF-Token", "invalid")));
        await AssertProblem(HttpStatusCode.Unauthorized, "authentication_required",
            await browser.SendAsync(Patch, "/account/preferences", new { timeZone = "America/New_York" }));
        Assert.Equal(0, site.Mail.Count);

        var code = await IssueAsync(browser, site.Mail, input.email);
        using var verified = await VerifyAsync(browser, code);
        Assert.Equal(HttpStatusCode.OK, verified.StatusCode);
        AssertPrivate(verified);
        AssertCookie(verified, SessionCookie, secure: true);
        AssertCookie(verified, BrowserCookie, secure: true);
        await AssertProblem(HttpStatusCode.Forbidden, "invalid_csrf",
            await browser.SendAsync(Patch, "/account/preferences", new { timeZone = "America/New_York" }));
        var current = await browser.BootstrapAsync();
        Assert.True(current.GetProperty("authenticated").GetBoolean());
        Assert.Equal("Etc/UTC", current.GetProperty("timeZone").GetString());

        using var other = IdentityTestSite.Browser(site.Start());
        await other.BootstrapAsync();
        var browserToken = other.Cookie(BrowserCookie)!.Value;
        var copiedSession = browser.Cookie(SessionCookie)!.Value;
        using var copied = await other.SendAsync(HttpMethod.Get, "/auth/session", change: request =>
            ReplaceHeader(request, "Cookie", $"{SessionCookie}={copiedSession}; {BrowserCookie}={browserToken}"));
        Assert.False((await copied.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("authenticated").GetBoolean());
    }

    [Fact]
    public async Task HttpIsOptInAndOnlyLoopbackUnlessAnExplicitTrustedProxyProvidesHttps()
    {
        using var site = new IdentityTestSite();
        using var defaultHttp = IdentityTestSite.Browser(site.Start(("ForwardedHeaders_Enabled", "true")), "http://127.0.0.1:8920");
        Assert.Null((await defaultHttp.BootstrapAsync()).GetProperty("csrfToken").GetString());
        using var spoofed = await defaultHttp.SendAsync(HttpMethod.Get, "/auth/session", change: request =>
        {
            request.Headers.Add("X-Forwarded-Proto", "https");
            request.Headers.Add("X-Forwarded-For", "127.0.0.1");
        });
        Assert.False(spoofed.Headers.Contains("Set-Cookie"));
        Assert.Null((await spoofed.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("csrfToken").GetString());

        var development = site.Start(("NomNomCam:Identity:AllowLoopbackHttp", "true"));
        using var remote = IdentityTestSite.Browser(development, "http://nomnomcam.test:8920");
        Assert.False((await remote.BootstrapAsync()).GetProperty("available").GetBoolean());
        await AssertProblem(HttpStatusCode.Forbidden, "invalid_origin",
            await remote.SendAsync(HttpMethod.Post, "/auth/code", new { email = "remote@example.test" }));
        using var local = IdentityTestSite.Browser(development, "http://127.0.0.1:8920");
        Assert.True((await local.BootstrapAsync()).GetProperty("available").GetBoolean());
        var code = await IssueAsync(local, site.Mail, "local@example.test");
        using var verified = await VerifyAsync(local, code);
        Assert.Equal(HttpStatusCode.OK, verified.StatusCode);
        AssertCookie(verified, ".NomNomCam.DevSession.v1", secure: false);
        AssertCookie(verified, ".NomNomCam.DevBrowser.v1", secure: false);

        var behindProxy = site.Start(("NomNomCam:TrustedProxies:0", "192.0.2.10"));
        foreach (var (peer, trusted) in new[] { ("192.0.2.10", true), ("192.0.2.11", false) })
        {
            var response = await behindProxy.Server.SendAsync(context =>
            {
                context.Connection.RemoteIpAddress = IPAddress.Parse(peer);
                context.Request.Method = "GET";
                context.Request.Scheme = "http";
                context.Request.Host = new Microsoft.AspNetCore.Http.HostString("nomnomcam.test");
                context.Request.Path = $"{IdentityTestSite.Mount}/api/v1/auth/session";
                context.Request.Headers["X-Forwarded-Proto"] = "https";
                context.Request.Headers["X-Forwarded-For"] = "198.51.100.10";
            });
            Assert.Equal(trusted, response.Request.IsHttps);
            Assert.Equal(trusted, response.Response.Headers.SetCookie.Any(header =>
                header!.StartsWith($"{BrowserCookie}=", StringComparison.Ordinal) && header.Contains("; secure", StringComparison.OrdinalIgnoreCase)));
        }
    }

    [Fact]
    public async Task DeclaredHttpsProxyUsesOnlyThePrivatePeerAndPreservedHost()
    {
        using var site = new IdentityTestSite();
        var peer = IPAddress.Parse("::ffff:172.31.5.1");
        using var app = site.StartWith(services => services.AddSingleton<IStartupFilter>(
            new SimulatedHttpPeer(peer)), ("NomNomCam:BehindHttpsProxy", "true"));
        using var browser = IdentityTestSite.Browser(app);
        Assert.True((await browser.BootstrapAsync()).GetProperty("available").GetBoolean());
        Assert.True(browser.Cookie(BrowserCookie)!.Secure);
        Assert.True(browser.Cookie(".NomNomCam.Antiforgery.v1")!.Secure);

        var input = new { email = "private-hop@example.test" };
        await AssertProblem(HttpStatusCode.Forbidden, "invalid_origin", await browser.SendAsync(HttpMethod.Post, "/auth/code",
            input, request => ReplaceHeader(request, "Origin", "https://not-approved.test")));
        await AssertProblem(HttpStatusCode.Forbidden, "invalid_csrf", await browser.SendAsync(HttpMethod.Post, "/auth/code",
            input, request => request.Headers.Remove("X-CSRF-Token")));
        await AssertProblem(HttpStatusCode.Forbidden, "invalid_csrf", await browser.SendAsync(HttpMethod.Post, "/auth/code",
            input, request => ReplaceHeader(request, "X-CSRF-Token", "invalid")));
        Assert.Equal(0, site.Mail.Count);

        using var challenge = await browser.SendAsync(HttpMethod.Post, "/auth/code", input, request =>
        {
            request.Headers.Add("Forwarded", "host=not-approved.test;proto=http;for=198.51.100.10");
            request.Headers.Add("X-Forwarded-Host", "not-approved.test");
            request.Headers.Add("X-Forwarded-Proto", "http");
            request.Headers.Add("X-Forwarded-For", "198.51.100.10");
        });
        Assert.Equal(HttpStatusCode.Accepted, challenge.StatusCode);
        using (var db = IdentityTestSite.OpenDatabase(app))
            Assert.Equal(app.Services.GetRequiredService<IdentitySecrets>().NetworkDigest(peer),
                Scalar(db, "SELECT network_digest FROM auth_challenges"));
        var body = await challenge.Content.ReadFromJsonAsync<JsonElement>();
        using var verified = await VerifyAsync(browser, new(body.GetProperty("challengeId").GetString()!,
            site.Mail.Code(input.email, ChallengePurpose.SignIn)));
        Assert.Equal(HttpStatusCode.OK, verified.StatusCode);
        AssertCookie(verified, SessionCookie, secure: true);

        using var publicApp = site.StartWith(services => services.AddSingleton<IStartupFilter>(
            new SimulatedHttpPeer(IPAddress.Parse("198.51.100.10"))), ("NomNomCam:BehindHttpsProxy", "true"));
        using var publicClient = IdentityTestSite.Browser(publicApp);
        using var refused = await publicClient.SendAsync(HttpMethod.Get, "/auth/session", change: request =>
            request.Headers.Add("X-Forwarded-For", "127.0.0.1"));
        Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);
        Assert.False(refused.Headers.Contains("Set-Cookie"));
    }

    [Theory]
    [InlineData("maybe", null, "NomNomCam BehindHttpsProxy must be a boolean.")]
    [InlineData("true", "127.0.0.1", "NomNomCam BehindHttpsProxy and TrustedProxies cannot be combined.")]
    public async Task InvalidOrConflictingProxyConfigurationFailsBeforeStorageSetup(string setting, string? trustedProxy, string message)
    {
        using var site = new IdentityTestSite();
        var proxy = ("NomNomCam:BehindHttpsProxy", setting);
        var result = await DeletionCliTest.RunWebStartupAsync(site.ContentRoot, site.DataDirectory,
            trustedProxy is null ? [proxy] : [proxy, ("NomNomCam:TrustedProxies:0", trustedProxy)]);
        DeletionCliTest.AssertStartupRejected(result, message);
        Assert.False(Path.Exists(site.DataDirectory), "Startup created storage before rejecting the proxy configuration.");
    }

    [Fact]
    public async Task ChallengeRejectsWrongBrowserWithoutSpendingAttemptsAndRejectsSupersededAndExpiredCodes()
    {
        using var site = new IdentityTestSite();
        var app = site.Start();
        using var first = IdentityTestSite.Browser(app);
        using var second = IdentityTestSite.Browser(app);
        await first.BootstrapAsync();
        await second.BootstrapAsync();
        const string address = "binding@example.test";
        var stale = await IssueAsync(first, site.Mail, address);
        using var cooled = await second.SendAsync(HttpMethod.Post, "/auth/code", new { email = " BINDING@EXAMPLE.TEST " });
        Assert.Equal(TimeSpan.FromMinutes(1), cooled.Headers.RetryAfter?.Delta);
        await AssertProblem(HttpStatusCode.TooManyRequests, "rate_limited", cooled);

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var current = await IssueAsync(first, site.Mail, address);
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await VerifyAsync(first, stale));
        for (var attempt = 0; attempt < 5; attempt++)
            await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await VerifyAsync(second, current));
        using var accepted = await VerifyAsync(first, current);
        Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        await first.BootstrapAsync();
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await VerifyAsync(first, current));

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var expires = await IssueAsync(second, site.Mail, address);
        site.Clock.Advance(TimeSpan.FromMinutes(10));
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await VerifyAsync(second, expires));
    }

    [Fact]
    public async Task ConcurrentTapsCannotBypassFiveAttemptsOrConsumeAChallengeTwice()
    {
        using var site = new IdentityTestSite();
        var app = site.Start();
        using var browser = IdentityTestSite.Browser(app);
        await browser.BootstrapAsync();
        var challenge = await IssueAsync(browser, site.Mail, "concurrent@example.test");
        var wrong = challenge with { Code = challenge.Code == "000000" ? "000001" : "000000" };
        foreach (var reply in await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => Task.Run(() => VerifyAsync(browser, wrong)))))
            await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", reply);
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await VerifyAsync(browser, challenge));
        using (var db = IdentityTestSite.OpenDatabase(app))
            Assert.Equal(5L, Scalar(db, "SELECT attempts FROM auth_challenges"));

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        challenge = await IssueAsync(browser, site.Mail, "concurrent@example.test");
        var replies = await Task.WhenAll(Enumerable.Range(0, 8)
            .Select(_ => Task.Run(() => VerifyAsync(browser, challenge, keepCookies: false))));
        Assert.Single(replies, reply => reply.StatusCode == HttpStatusCode.OK).Dispose();
        foreach (var reply in replies.Where(reply => reply.StatusCode != HttpStatusCode.OK))
            await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", reply);
        using var store = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(1L, Scalar(store, "SELECT count(*) FROM accounts"));
        Assert.Equal(1L, Scalar(store, "SELECT count(*) FROM auth_sessions"));
    }

    [Fact]
    public async Task RollingAddressClientAndNetworkLimitsApplyEvenAcrossNewBrowsersAndAddresses()
    {
        using var site = new IdentityTestSite();
        var app = site.Start();
        using var browser = IdentityTestSite.Browser(app);
        await browser.BootstrapAsync();
        for (var index = 0; index < 5; index++)
        {
            await IssueAsync(browser, site.Mail, "limited@example.test");
            site.Clock.Advance(TimeSpan.FromMinutes(1));
        }
        using var another = IdentityTestSite.Browser(app);
        await another.BootstrapAsync();
        await AssertProblem(HttpStatusCode.TooManyRequests, "rate_limited",
            await another.SendAsync(HttpMethod.Post, "/auth/code", new { email = "limited@example.test" }));

        for (var index = 0; index < 3; index++)
        {
            await IssueAsync(browser, site.Mail, $"browser-{index}@example.test");
            if (index == 0)
            {
                using var cooling = await browser.SendAsync(HttpMethod.Post, "/auth/code", new { email = "client-cooldown@example.test" });
                Assert.Equal(TimeSpan.FromSeconds(10), cooling.Headers.RetryAfter?.Delta);
                await AssertProblem(HttpStatusCode.TooManyRequests, "rate_limited", cooling);
            }
            site.Clock.Advance(TimeSpan.FromSeconds(10));
        }
        await AssertProblem(HttpStatusCode.TooManyRequests, "rate_limited",
            await browser.SendAsync(HttpMethod.Post, "/auth/code", new { email = "new-address@example.test" }));
        for (var index = 8; index < 30; index++)
        {
            using var next = IdentityTestSite.Browser(app);
            await next.BootstrapAsync();
            await IssueAsync(next, site.Mail, $"network-{index}@example.test");
        }
        await AssertProblem(HttpStatusCode.TooManyRequests, "rate_limited",
            await another.SendAsync(HttpMethod.Post, "/auth/code", new { email = "fresh@example.test" }));
        Assert.Equal(30, site.Mail.Count);
    }

    [Fact]
    public async Task AccountsShareFreshPreferencesAcrossBrowsersAndDeletionCascadesOnlyToOwnedRows()
    {
        using var site = new IdentityTestSite();
        var app = site.Start();
        using var first = IdentityTestSite.Browser(app);
        using var second = IdentityTestSite.Browser(app);
        using var unrelated = IdentityTestSite.Browser(app);
        const string address = "owner@example.test";
        await SignInAsync(first, site.Mail, address);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await SignInAsync(second, site.Mail, address, " OWNER@EXAMPLE.TEST ");
        await SignInAsync(unrelated, site.Mail, "separate@example.test");

        await AssertProblem(HttpStatusCode.BadRequest, "invalid_time_zone",
            await first.SendAsync(Patch, "/account/preferences", new { timeZone = "Eastern Standard Time" }));
        using var saved = await first.SendAsync(Patch, "/account/preferences", new { timeZone = "America/New_York" });
        Assert.Equal(HttpStatusCode.OK, saved.StatusCode);
        Assert.Equal("America/New_York", (await saved.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("timeZone").GetString());
        Assert.Equal("America/New_York", (await second.BootstrapAsync()).GetProperty("timeZone").GetString());
        Assert.Equal("Etc/UTC", (await unrelated.BootstrapAsync()).GetProperty("timeZone").GetString());

        using var db = IdentityTestSite.OpenDatabase(app);
        var owner = Assert.IsType<string>(Scalar(db, "SELECT id FROM accounts WHERE time_zone = 'America/New_York'"));
        Assert.Equal(Guid.Parse(owner).ToString("D"), owner);
        Exec(db, """
            CREATE TABLE diary_probe(id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE);
            INSERT INTO diary_probe SELECT 'diary-' || id, id FROM accounts;
            """);

        using var pending = IdentityTestSite.Browser(app);
        await pending.BootstrapAsync();
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var priorLogin = await IssueAsync(pending, site.Mail, address);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge",
            await first.SendAsync(HttpMethod.Post, "/auth/code", new { email = "separate@example.test", purpose = "delete_account" }));
        var delete = await IssueAsync(first, site.Mail, address, ChallengePurpose.DeleteAccount);
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await VerifyAsync(first, delete));
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await DeleteAsync(second, delete));
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await DeleteAsync(unrelated, delete));
        using var erased = await DeleteAsync(first, delete);
        Assert.Equal(HttpStatusCode.NoContent, erased.StatusCode);
        AssertPrivate(erased);
        Assert.False((await first.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        Assert.False((await second.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        Assert.True((await unrelated.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await VerifyAsync(pending, priorLogin));
        Assert.Equal(1L, Scalar(db, "SELECT count(*) FROM accounts"));
        Assert.Equal(1L, Scalar(db, "SELECT count(*) FROM auth_sessions"));
        Assert.Equal(1L, Scalar(db, "SELECT count(*) FROM diary_probe"));
        Assert.Equal(4L, Scalar(db, "SELECT count(*) FROM auth_challenges WHERE email_digest IS NULL AND code_digest IS NULL"));
    }

    [Fact]
    public async Task DeletionRequiresAStillFreshCodeBoundToTheExactSessionEvenInTheSameBrowser()
    {
        using var site = new IdentityTestSite();
        using var browser = IdentityTestSite.Browser(site.Start());
        const string address = "reauthenticate@example.test";
        await SignInAsync(browser, site.Mail, address);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var previousSession = await IssueAsync(browser, site.Mail, address, ChallengePurpose.DeleteAccount);

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await SignInAsync(browser, site.Mail, address);
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await DeleteAsync(browser, previousSession));

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var expired = await IssueAsync(browser, site.Mail, address, ChallengePurpose.DeleteAccount);
        site.Clock.Advance(TimeSpan.FromMinutes(10));
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await DeleteAsync(browser, expired));
        Assert.True((await browser.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SessionSurvivesProcessRestartButCannotBeReplayedAfterSignOutOrExpiry(bool legacy)
    {
        using var site = new IdentityTestSite();
        const UnixFileMode privateFile = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        const UnixFileMode privateDirectory = privateFile | UnixFileMode.UserExecute;
        const UnixFileMode ordinaryDirectory = privateDirectory | UnixFileMode.GroupRead | UnixFileMode.GroupExecute |
            UnixFileMode.OtherRead | UnixFileMode.OtherExecute;
        Directory.CreateDirectory(site.DataDirectory);
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(site.DataDirectory, ordinaryDirectory);
            Assert.Equal(ordinaryDirectory, File.GetUnixFileMode(site.DataDirectory));
        }
        var firstHost = site.Start(("NomNomCam:Identity:KeyFile", legacy ? site.LegacyKeyFile : ""));
        using var first = IdentityTestSite.Browser(firstHost);
        using var second = IdentityTestSite.Browser(firstHost);
        await SignInAsync(first, site.Mail, "persist@example.test");
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await SignInAsync(second, site.Mail, "persist@example.test");
        var token = first.Cookie(SessionCookie)!.Value;
        var browserToken = first.Cookie(BrowserCookie)!.Value;
        var preRestartCsrf = first.Csrf!;
        var keys = Path.Combine(site.DataDirectory, "keys");
        var originalKey = Assert.Single(Directory.GetFiles(keys, "key-*.xml"));
        var lookupFile = Path.Combine(site.DataDirectory, "identity.lookup.v1");
        Assert.Equal(!legacy, File.Exists(lookupFile));
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(ordinaryDirectory, File.GetUnixFileMode(site.DataDirectory));
            Assert.Equal(privateDirectory, File.GetUnixFileMode(keys));
            Assert.Equal(privateFile, File.GetUnixFileMode(originalKey));
            if (!legacy)
                Assert.Equal(privateFile, File.GetUnixFileMode(lookupFile));
        }
        string originalAccount;
        using (var db = IdentityTestSite.OpenDatabase(firstHost))
        {
            originalAccount = Assert.IsType<string>(Scalar(db, "SELECT id FROM accounts"));
            if (!OperatingSystem.IsWindows())
            {
                foreach (var name in new[] { "nomnomcam.db", "nomnomcam.db-wal", "nomnomcam.db-shm", ".nomnomcam.lock" })
                    Assert.Equal(privateFile, File.GetUnixFileMode(Path.Combine(site.DataDirectory, name)));
            }
        }
        firstHost.Dispose();

        using var newContentRoot = new IdentityTestSite(site.Clock.GetUtcNow());
        var restarted = newContentRoot.Start(("NomNomCam:DataDirectory", site.DataDirectory),
            ("NomNomCam:Identity:KeyFile", legacy ? site.LegacyKeyFile : ""));
        using var afterRestart = IdentityTestSite.Browser(restarted, cookies: first.Cookies);
        using var afterRestartSecond = IdentityTestSite.Browser(restarted, cookies: second.Cookies);
        using var saved = await afterRestart.SendAsync(Patch, "/account/preferences", new { timeZone = "America/New_York" },
            request => request.Headers.Add("X-CSRF-Token", preRestartCsrf));
        Assert.Equal(HttpStatusCode.OK, saved.StatusCode);
        Assert.Equal(originalKey, Assert.Single(Directory.GetFiles(keys, "key-*.xml")));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(ordinaryDirectory, File.GetUnixFileMode(site.DataDirectory));
        Assert.True((await afterRestart.BootstrapAsync()).GetProperty("authenticated").GetBoolean());

        using var newBrowser = IdentityTestSite.Browser(restarted);
        newContentRoot.Clock.Advance(TimeSpan.FromMinutes(1));
        await SignInAsync(newBrowser, newContentRoot.Mail, "persist@example.test");
        using (var db = IdentityTestSite.OpenDatabase(restarted))
        {
            Assert.Equal(1L, Scalar(db, "SELECT count(*) FROM accounts"));
            Assert.Equal(originalAccount, Scalar(db, "SELECT id FROM accounts"));
        }
        using var signedOut = await afterRestart.SendAsync(HttpMethod.Post, "/auth/sign-out");
        Assert.Equal(HttpStatusCode.NoContent, signedOut.StatusCode);
        AssertPrivate(signedOut);
        Assert.Null(afterRestart.Cookie(SessionCookie));
        using var replayed = await afterRestart.SendAsync(HttpMethod.Get, "/auth/session", change: request =>
            ReplaceHeader(request, "Cookie", $"{SessionCookie}={token}; {BrowserCookie}={browserToken}"));
        Assert.False((await replayed.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("authenticated").GetBoolean());

        Assert.True((await afterRestartSecond.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        newContentRoot.Clock.Advance(TimeSpan.FromDays(30));
        Assert.False((await afterRestartSecond.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        await AssertProblem(HttpStatusCode.Unauthorized, "authentication_required",
            await afterRestartSecond.SendAsync(Patch, "/account/preferences", new { timeZone = "America/New_York" }));
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("corrupt")]
    [InlineData("symlink")]
    [InlineData("keyring")]
    public async Task BadLookupMaterialCannotStartAnotherAccountNamespace(string scenario)
    {
        if (scenario == "symlink" && OperatingSystem.IsWindows())
            return;

        using var site = new IdentityTestSite();
        var app = site.Start();
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, "existing@example.test");
        app.Dispose();

        var lookup = Path.Combine(site.DataDirectory, "identity.lookup.v1");
        switch (scenario)
        {
            case "missing":
                File.Delete(lookup);
                break;
            case "corrupt":
                File.WriteAllText(lookup, "not a protected key");
                break;
            case "symlink":
                var target = Path.Combine(site.DataDirectory, "private-sentinel");
                File.Move(lookup, target);
                File.CreateSymbolicLink(lookup, target);
                break;
            case "keyring":
                File.Delete(Assert.Single(Directory.GetFiles(Path.Combine(site.DataDirectory, "keys"), "key-*.xml")));
                break;
        }

        var before = File.Exists(lookup) ? File.ReadAllBytes(lookup) : null;
        var db = Path.Combine(site.DataDirectory, "nomnomcam.db");
        var databaseBefore = File.ReadAllBytes(db);
        var result = await DeletionCliTest.RunWebStartupAsync(Path.GetDirectoryName(site.DataDirectory)!, site.DataDirectory);
        Assert.NotEqual(0, result.ExitCode);
        Assert.Contains(scenario == "missing" ? "identity lookup key is missing" : "identity lookup key is invalid",
            result.Error);
        Assert.DoesNotContain("private-sentinel", result.Error + result.Output);
        Assert.DoesNotContain("Now listening on:", result.Output);
        Assert.Equal(databaseBefore, File.ReadAllBytes(db));
        if (before is null)
            Assert.False(File.Exists(lookup));
        else
            Assert.Equal(before, File.ReadAllBytes(lookup));
    }

    [Fact]
    public async Task InstallationKeysDoNotShareEmailDigestsOrAuthenticateForeignCookies()
    {
        using var firstSite = new IdentityTestSite();
        using var secondSite = new IdentityTestSite();
        using var first = firstSite.Start();
        using var second = secondSite.Start();
        using var firstBrowser = IdentityTestSite.Browser(first);
        using var secondBrowser = IdentityTestSite.Browser(second);
        const string address = "independent@example.test";
        await SignInAsync(firstBrowser, firstSite.Mail, address);
        await SignInAsync(secondBrowser, secondSite.Mail, address);

        using var firstDb = IdentityTestSite.OpenDatabase(first);
        using var secondDb = IdentityTestSite.OpenDatabase(second);
        Assert.NotEqual(Scalar(firstDb, "SELECT email_digest FROM accounts"), Scalar(secondDb, "SELECT email_digest FROM accounts"));
        using var foreignCookies = IdentityTestSite.Browser(second, cookies: firstBrowser.Cookies);
        Assert.False((await foreignCookies.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
    }

    [Fact]
    public async Task DisablingNewSignInKeepsSessionsSignOutAndFreshEmailDeletion()
    {
        using var site = new IdentityTestSite();
        var app = site.Start();
        using var browser = IdentityTestSite.Browser(app);
        using var other = IdentityTestSite.Browser(app);
        const string address = "closed-sign-in@example.test";
        await SignInAsync(browser, site.Mail, address);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await SignInAsync(other, site.Mail, address);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var oldSignIn = await IssueAsync(browser, site.Mail, address);
        app.Dispose();

        using var disabled = site.Start(("NomNomCam:Accounts:Enabled", "false"));
        using var existing = IdentityTestSite.Browser(disabled, cookies: browser.Cookies);
        var state = await existing.BootstrapAsync();
        Assert.True(state.GetProperty("authenticated").GetBoolean());
        Assert.False(state.GetProperty("available").GetBoolean());
        await AssertProblem(HttpStatusCode.ServiceUnavailable, "auth_unavailable",
            await existing.SendAsync(HttpMethod.Post, "/auth/code", new { email = address }));
        await AssertProblem(HttpStatusCode.ServiceUnavailable, "auth_unavailable", await VerifyAsync(existing, oldSignIn));
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge", await DeleteAsync(existing, oldSignIn));
        Assert.Equal(3, site.Mail.Count);

        using var signOut = IdentityTestSite.Browser(disabled, cookies: other.Cookies);
        Assert.True((await signOut.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        using var signedOut = await signOut.SendAsync(HttpMethod.Post, "/auth/sign-out");
        Assert.Equal(HttpStatusCode.NoContent, signedOut.StatusCode);
        Assert.False((await signOut.BootstrapAsync()).GetProperty("authenticated").GetBoolean());

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var deletion = await IssueAsync(existing, site.Mail, address, ChallengePurpose.DeleteAccount);
        await AssertProblem(HttpStatusCode.BadRequest, "invalid_challenge",
            await DeleteAsync(existing, deletion with { Code = deletion.Code == "000000" ? "000001" : "000000" }));
        using var erased = await DeleteAsync(existing, deletion);
        Assert.Equal(HttpStatusCode.NoContent, erased.StatusCode);
        Assert.False((await existing.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
    }

    [Fact]
    public async Task MailFailureIsSafeAndReadinessRequiresTheActualMigratedSchema()
    {
        using var site = new IdentityTestSite();
        site.Mail.IsConfigured = false;
        var app = site.Start();
        using var browser = IdentityTestSite.Browser(app);
        Assert.False((await browser.BootstrapAsync()).GetProperty("available").GetBoolean());
        const string address = "smtp-unavailable@example.test";
        await AssertProblem(HttpStatusCode.ServiceUnavailable, "auth_unavailable",
            await browser.SendAsync(HttpMethod.Post, "/auth/code", new { email = address }));
        using var ready = await browser.SendAsync(HttpMethod.Get, "/health/ready");
        Assert.Equal("ready", (await ready.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("status").GetString());

        site.Mail.IsConfigured = true;
        site.Mail.FailDelivery = true;
        await browser.BootstrapAsync();
        await AssertProblem(HttpStatusCode.ServiceUnavailable, "auth_unavailable",
            await browser.SendAsync(HttpMethod.Post, "/auth/code", new { email = address }));
        using var db = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(1L, Scalar(db, "PRAGMA foreign_keys"));
        Assert.Equal("wal", Scalar(db, "PRAGMA journal_mode"));
        Assert.Equal("20261206063000_AccountDeletionTombstones",
            Scalar(db, "SELECT max(MigrationId) FROM __identity_migrations"));
        Assert.Matches("^[0-9A-F]{64}$", Assert.IsType<string>(Scalar(db, "SELECT email_digest FROM auth_challenges")));
        Assert.Equal(DBNull.Value, Scalar(db, "SELECT code_digest FROM auth_challenges"));
        Exec(db, "DROP TABLE auth_challenges");
        using var unavailable = await browser.SendAsync(HttpMethod.Get, "/health/ready");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, unavailable.StatusCode);
        using var live = await browser.SendAsync(HttpMethod.Get, "/health/live");
        Assert.Equal(HttpStatusCode.OK, live.StatusCode);
    }

    internal static void AssertPrivate(HttpResponseMessage response)
    {
        Assert.True(response.Headers.CacheControl?.Private);
        Assert.True(response.Headers.CacheControl?.NoStore);
        Assert.NotEmpty(response.Headers.GetValues("X-Request-ID").Single());
    }

    internal static async Task AssertProblem(HttpStatusCode status, string code, HttpResponseMessage response)
    {
        using (response)
        {
            Assert.Equal(status, response.StatusCode);
            AssertPrivate(response);
            Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
            var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(code, problem.GetProperty("code").GetString());
            Assert.Equal((int)status, problem.GetProperty("status").GetInt32());
            Assert.Equal(response.Headers.GetValues("X-Request-ID").Single(), problem.GetProperty("requestId").GetString());
            Assert.Equal(5, problem.EnumerateObject().Count());
        }
    }

    private static void AssertCookie(HttpResponseMessage response, string name, bool secure)
    {
        var cookies = SetCookieHeaderValue.ParseList(response.Headers.GetValues("Set-Cookie").ToList());
        var cookie = Assert.Single(cookies, cookie => cookie.Name == name);
        Assert.Equal(secure, cookie.Secure);
        Assert.True(cookie.HttpOnly);
        Assert.Equal(Microsoft.Net.Http.Headers.SameSiteMode.Lax, cookie.SameSite);
        Assert.Equal($"{IdentityTestSite.Mount}/api", cookie.Path.Value);
        Assert.False(cookie.Domain.HasValue);
        Assert.Matches("^[A-Za-z0-9_-]{43}$", cookie.Value.Value!);
    }

    private static async Task SignInAsync(BrowserClient browser, TestMailbox mailbox, string address, string? input = null)
    {
        await browser.BootstrapAsync();
        using var reply = await VerifyAsync(browser, await IssueAsync(browser, mailbox, address, input: input));
        Assert.Equal(HttpStatusCode.OK, reply.StatusCode);
        var result = await reply.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("verified", result.GetProperty("status").GetString());
        Assert.Equal(2, result.EnumerateObject().Count());
        Assert.True((await browser.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
    }

    private static async Task<CodeForTest> IssueAsync(BrowserClient browser, TestMailbox mailbox, string address,
        ChallengePurpose purpose = ChallengePurpose.SignIn, string? input = null)
    {
        using var reply = await browser.SendAsync(HttpMethod.Post, "/auth/code",
            new { email = input ?? address, purpose = purpose == ChallengePurpose.SignIn ? "sign_in" : "delete_account" });
        Assert.Equal(HttpStatusCode.Accepted, reply.StatusCode);
        AssertPrivate(reply);
        var response = await reply.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("requested", response.GetProperty("status").GetString());
        Assert.Equal(600, response.GetProperty("expiresInSeconds").GetInt32());
        Assert.Equal(3, response.EnumerateObject().Count());
        var code = mailbox.Code(address, purpose);
        Assert.Matches("^[0-9]{6}$", code);
        return new CodeForTest(response.GetProperty("challengeId").GetString()!, code);
    }

    private static Task<HttpResponseMessage> VerifyAsync(BrowserClient browser, CodeForTest input, bool keepCookies = true) =>
        browser.SendAsync(HttpMethod.Post, "/auth/verify", input, keepCookies: keepCookies);

    private static Task<HttpResponseMessage> DeleteAsync(BrowserClient browser, CodeForTest input) =>
        browser.SendAsync(HttpMethod.Delete, "/account", input);

    private static void ReplaceHeader(HttpRequestMessage request, string header, string value)
    {
        request.Headers.Remove(header);
        request.Headers.Add(header, value);
    }

    private static object? Scalar(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    private static void Exec(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    private sealed class SimulatedHttpPeer(IPAddress address) : IStartupFilter
    {
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use((HttpContext context, RequestDelegate nextRequest) =>
            {
                context.Connection.RemoteIpAddress = address;
                context.Request.Scheme = "http";
                return nextRequest(context);
            });
            next(app);
        };
    }

    private sealed record CodeForTest(string ChallengeId, string Code);
}
