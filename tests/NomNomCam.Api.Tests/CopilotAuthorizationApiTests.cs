using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using Xunit;

namespace NomNomCam.Api.Tests;

public sealed class CopilotAuthorizationApiTests
{
    private const string Path = "/account/copilot";
    private const string ClientId = "Iv23syntheticApp";
    private const string Device = "SyntheticDeviceCode012345678901234567890";
    private const string Human = "TEST-CODE";
    private const string Access = "ghu_SyntheticAccessOne";
    private const string Refresh = "ghr_SyntheticRefreshOne";
    private const string NextAccess = "ghu_SyntheticAccessTwo";
    private const string NextRefresh = "ghr_SyntheticRefreshTwo";
    private const string AuthorizationUri = "https://github.com/login/device";
    private const string PrivateBody = "sensitive-upstream-message";
    private const string Address = "copilot-fixture@example.test";

    [Fact]
    public async Task PrivateOperatorSeatNeverFollowsAnotherLoginAndDisconnectOnlyRemovesMyCopilot()
    {
        using var site = new IdentityTestSite();
        using var setup = site.Start();
        using var first = IdentityTestSite.Browser(setup);
        await IdentityApiTests.SignInAsync(first, site.Mail, Address);
        var owner = (await Status(first, HttpMethod.Get, Path, "disabled")).GetProperty("accountId").GetString()!;
        await setup.DisposeAsync();

        var files = new NotebookSecretFixture { Personal = NotebookSecretFixture.Pat };
        var github = new FakeGitHub();
        var sdk = new CatalogSpy();
        using var app = site.StartWith(services =>
        {
            services.AddSingleton<INotebookSecretFiles>(files);
            services.AddSingleton<ICopilotSdk>(sdk);
            services.AddHttpClient(GitHubDeviceClient.Name).ConfigurePrimaryHttpMessageHandler(github.Handler);
        }, [.. NotebookSecretFixture.Config("operator_personal", owner), ("NomNomCam:Copilot:Enabled", "true"),
            ("NomNomCam:Copilot:ClientId", ClientId)]);
        using var alice = IdentityTestSite.Browser(app, cookies: first.Cookies);
        using var phone = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await alice.BootstrapAsync();
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await IdentityApiTests.SignInAsync(phone, site.Mail, Address);
        await IdentityApiTests.SignInAsync(bob, site.Mail, "separate@example.test");
        var status = await Status(phone, HttpMethod.Get, Path, "not_connected");
        Assert.Equal(owner, status.GetProperty("accountId").GetString());
        Assert.Equal("""{"available":true,"billing":"operator_personal"}""", status.GetProperty("notebook").GetRawText());
        var other = await Status(bob, HttpMethod.Get, Path, "not_connected");
        Assert.DoesNotContain(owner, other.GetRawText());
        Assert.DoesNotContain("operator_personal", other.GetRawText());
        Assert.Equal(0, files.Reads);
        Assert.Equal(0, github.Calls);
        await DiaryIdentityApiTests.ProblemAsync(Catalog(bob, "notebook"), HttpStatusCode.Forbidden, "copilot_notebook_unavailable");
        await DiaryIdentityApiTests.ProblemAsync(Catalog(alice, null), HttpStatusCode.Conflict, "copilot_not_connected");
        Assert.Empty(sdk.Opened);
        Assert.Equal(0, files.Reads);
        await Link(site, alice, github);
        await Link(site, bob, github, Tokens(NextAccess, NextRefresh));
        github.Verify(Access, HttpStatusCode.OK);
        using (var personal = await Catalog(phone, "personal")) personal.EnsureSuccessStatusCode();
        github.Verify(NextAccess, HttpStatusCode.OK);
        using (var personal = await Catalog(bob, null)) personal.EnsureSuccessStatusCode();
        await DiaryIdentityApiTests.ProblemAsync(Catalog(bob, "notebook"), HttpStatusCode.Forbidden, "copilot_notebook_unavailable");
        await IdentityApiTests.AssertProblem(HttpStatusCode.BadRequest, "invalid_request", await phone.SendAsync(HttpMethod.Delete,
            Path, change: r => r.Headers.Add(InferenceSelection.SourceHeader, "notebook")));
        await Status(alice, HttpMethod.Get, Path, "connected");
        github.Verify(Access, HttpStatusCode.OK);
        sdk.Listing = () => Clear(phone, "");
        await DiaryIdentityApiTests.ProblemAsync(Catalog(alice, "personal"), HttpStatusCode.Conflict, "copilot_not_connected");
        sdk.Listing = null;
        await Status(alice, HttpMethod.Get, Path, "not_connected");
        await Status(bob, HttpMethod.Get, Path, "connected");
        using (var enabled = await Catalog(alice, "notebook")) enabled.EnsureSuccessStatusCode();
        files.Personal = "github_pat_synthetic_rotated";
        using (var rotated = await Catalog(phone, "notebook")) rotated.EnsureSuccessStatusCode();
        files.Personal = Access; // Even a valid GitHub App user token is not this source.
        await DiaryIdentityApiTests.ProblemAsync(Catalog(phone, "notebook"), HttpStatusCode.ServiceUnavailable, "copilot_notebook_unavailable");
        Assert.Equal(new[] { Access, NextAccess, Access, NotebookSecretFixture.Pat, "github_pat_synthetic_rotated" },
            sdk.Opened.Select(open => open.AccessToken));
        Assert.Equal(new string?[] { ClientId, ClientId, ClientId, null, null }, sdk.Opened.Select(open => open.ClientId));
        Assert.Equal(7, github.Calls); // Four device calls; only the three personal selections are checked at /user.
        Assert.DoesNotContain(NotebookSecretFixture.Pat, ReadRawSQLite(site, "nomnomcam.db"));
        Assert.DoesNotContain(NotebookSecretFixture.Pat, ReadRawSQLite(site, "nomnomcam.db-wal"));
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        using var issued = await alice.SendAsync(HttpMethod.Post, "/auth/code", new { email = Address, purpose = "delete_account" });
        var challenge = await issued.Content.ReadFromJsonAsync<JsonElement>();
        using var deleted = await alice.SendAsync(HttpMethod.Delete, "/account", new { challengeId = challenge.GetProperty("challengeId").GetString(),
            code = site.Mail.Code(Address, ChallengePurpose.DeleteAccount) });
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        await IdentityApiTests.AssertProblem(HttpStatusCode.Unauthorized, "authentication_required", await Catalog(phone, "notebook"));
        Assert.Equal(3, files.Reads);

        static Task<HttpResponseMessage> Catalog(BrowserClient browser, string? source) =>
            browser.SendAsync(HttpMethod.Get, Path + "/models", change: r =>
            {
                if (source is not null) r.Headers.Add(InferenceSelection.SourceHeader, source);
            });
    }

    [Theory]
    [InlineData("", "", null)]
    [InlineData("false", "https://example.test/", null)]
    [InlineData("true", "", "configuration_missing")]
    [InlineData("true", "https://example.test/", "configuration_missing")]
    [InlineData("true", "12345", "configuration_missing")]
    public async Task DisabledOrMisconfiguredConnectionDoesNotContactGitHub(string enabled, string clientId, string? reason)
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var probe = new CredentialsProbe();
        var app = Start(site, upstream, probe, enabled, clientId);
        using var browser = IdentityTestSite.Browser(app);
        await IdentityApiTests.AssertProblem(HttpStatusCode.Unauthorized, "authentication_required",
            await browser.SendAsync(HttpMethod.Get, Path));
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);

        var status = await Status(browser, HttpMethod.Get, Path, "disabled");
        Assert.False(status.GetProperty("canDisconnect").GetBoolean());
        if (reason is null)
            Assert.False(status.TryGetProperty("reason", out _));
        else
            Assert.Equal(reason, status.GetProperty("reason").GetString());
        Assert.True(Guid.TryParseExact(status.GetProperty("accountId").GetString(), "D", out _));
        Assert.Equal("""{"available":false,"billing":null}""", status.GetProperty("notebook").GetRawText());
        Assert.Equal(reason is null ? 4 : 5, status.EnumerateObject().Count());
        if (clientId.Length > 0)
            Assert.DoesNotContain(clientId, status.GetRawText());
        foreach (var route in new[] { "/connect", "/poll" })
            await IdentityApiTests.AssertProblem(HttpStatusCode.ServiceUnavailable, "copilot_unavailable",
                await browser.SendAsync(HttpMethod.Post, Path + route));
        Assert.Equal((503, "copilot_unavailable", null), await probe.RequireAsync(browser));
        await Clear(browser, "");
        Assert.Equal(0, upstream.Calls);
    }

    [Fact]
    public async Task DeviceChallengeIsPrivateSessionBoundAndObeysProviderCadenceWithoutStoringPlaintext()
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var probe = new CredentialsProbe();
        var app = Start(site, upstream, probe);
        using var owner = IdentityTestSite.Browser(app);
        using var secondSession = IdentityTestSite.Browser(app);
        using var otherAccount = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(owner, site.Mail, Address);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await IdentityApiTests.SignInAsync(secondSession, site.Mail, Address);
        await IdentityApiTests.SignInAsync(otherAccount, site.Mail, "different-copilot@example.test");
        await IdentityApiTests.AssertProblem(HttpStatusCode.Forbidden, "invalid_origin", await owner.SendAsync(HttpMethod.Post,
            Path + "/connect", change: request => ReplaceHeader(request, "Origin", "https://not-the-notebook.test")));
        await IdentityApiTests.AssertProblem(HttpStatusCode.Forbidden, "invalid_csrf", await owner.SendAsync(HttpMethod.Post,
            Path + "/connect", change: request => request.Headers.Remove("X-CSRF-Token")));

        upstream.Start(DeviceResponse());
        var challenge = await Status(owner, HttpMethod.Post, Path + "/connect", "pending");
        AssertChallenge(challenge, 5);
        AssertChallenge(await Status(owner, HttpMethod.Get, Path, "pending"), 5);
        var hidden = await Status(secondSession, HttpMethod.Get, Path, "not_connected");
        Assert.Equal("approval_in_another_session", hidden.GetProperty("reason").GetString());
        Assert.False(hidden.TryGetProperty("challenge", out _));
        Assert.False((await Status(otherAccount, HttpMethod.Get, Path, "not_connected")).TryGetProperty("challenge", out _));
        await Clear(secondSession, "/challenge");
        await Status(secondSession, HttpMethod.Post, Path + "/poll", "not_connected");
        await Status(otherAccount, HttpMethod.Post, Path + "/poll", "not_connected");
        Assert.Equal(1, upstream.Calls);
        AssertChallenge(await Status(owner, HttpMethod.Post, Path + "/poll", "pending"), 5);
        Assert.Equal(1, upstream.Calls);

        using var database = IdentityTestSite.OpenDatabase(app);
        var codeCipher = Assert.IsType<string>(Scalar(database,
            "SELECT protected_device_code || protected_user_code FROM copilot_device_authorizations"));
        Assert.DoesNotContain(Device, codeCipher);
        Assert.DoesNotContain(Human, codeCipher);

        site.Clock.Advance(TimeSpan.FromSeconds(5));
        upstream.Poll(Json("""{"error":"authorization_pending","error_description":"sensitive-upstream-message"}"""));
        AssertChallenge(await Status(owner, HttpMethod.Post, Path + "/poll", "pending"), 5);
        site.Clock.Advance(TimeSpan.FromSeconds(5));
        upstream.Poll(Json("""{"error":"slow_down","interval":12}"""));
        AssertChallenge(await Status(owner, HttpMethod.Post, Path + "/poll", "pending"), 12);
        site.Clock.Advance(TimeSpan.FromSeconds(11));
        AssertChallenge(await Status(owner, HttpMethod.Post, Path + "/poll", "pending"), 1);
        Assert.Equal(3, upstream.Calls);

        site.Clock.Advance(TimeSpan.FromSeconds(1));
        upstream.Poll(() =>
        {
            var limited = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
            limited.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(30));
            return limited;
        });
        var unavailable = await Status(owner, HttpMethod.Post, Path + "/poll", "pending");
        Assert.Equal("authorization_unavailable", unavailable.GetProperty("reason").GetString());
        AssertChallenge(unavailable, 30);
        site.Clock.Advance(TimeSpan.FromSeconds(29));
        AssertChallenge(await Status(owner, HttpMethod.Post, Path + "/poll", "pending"), 1);
        Assert.Equal(4, upstream.Calls);
        site.Clock.Advance(TimeSpan.FromSeconds(1));
        upstream.Poll(Tokens());
        var connected = await Status(owner, HttpMethod.Post, Path + "/poll", "connected");
        Assert.Equal(2, connected.EnumerateObject().Count());
        Assert.True(connected.GetProperty("canDisconnect").GetBoolean());
        await Status(secondSession, HttpMethod.Get, Path, "connected");
        Assert.Equal(0L, Scalar(database, "SELECT count(*) FROM copilot_device_authorizations"));
        var ciphertext = Assert.IsType<string>(Scalar(database,
            "SELECT protected_access || protected_refresh FROM copilot_connections"));
        Assert.DoesNotContain(Access, ciphertext);
        Assert.DoesNotContain(Refresh, ciphertext);
        Assert.DoesNotContain(Access, ReadRawSQLite(site, "nomnomcam.db"));
        Assert.DoesNotContain(Refresh, ReadRawSQLite(site, "nomnomcam.db-wal"));
        Assert.DoesNotContain(Device, ReadRawSQLite(site, "nomnomcam.db-wal"));

        var linkedOwner = Assert.IsType<string>(Scalar(database, "SELECT account_id FROM copilot_connections"));
        Assert.Equal((409, "copilot_not_connected", null), await probe.RequireAsync(otherAccount, linkedOwner));
        Assert.Equal((409, "copilot_not_connected", null), await probe.RequireAsync(otherAccount));
        Assert.Equal(5, upstream.Calls);
        upstream.Verify(Access, HttpStatusCode.OK);
        Assert.Equal((200, null, Access), await probe.RequireAsync(secondSession));
        await Clear(secondSession, "");
        await Status(owner, HttpMethod.Get, Path, "not_connected");
        Assert.Equal((409, "copilot_not_connected", null), await probe.RequireAsync(owner));
        Assert.Equal(0L, Scalar(database, "SELECT count(*) FROM copilot_connections"));
        Assert.Equal(6, upstream.Calls);
    }

    [Fact]
    public async Task StartRejectsUntrustedOrRedirectedVerificationAndLimitsRepeatedStarts()
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var app = Start(site, upstream);
        using var browser = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);

        upstream.Start(DeviceResponse("https://example.test/device?private=1"));
        await IdentityApiTests.AssertProblem(HttpStatusCode.ServiceUnavailable, "copilot_unavailable",
            await browser.SendAsync(HttpMethod.Post, Path + "/connect"));
        var redirect = new HttpResponseMessage(HttpStatusCode.TemporaryRedirect);
        redirect.Headers.Location = new Uri("https://example.test/redirect");
        upstream.Start(redirect);
        await IdentityApiTests.AssertProblem(HttpStatusCode.ServiceUnavailable, "copilot_unavailable",
            await browser.SendAsync(HttpMethod.Post, Path + "/connect"));
        for (var attempt = 0; attempt < 2; attempt++)
        {
            upstream.Start(DeviceResponse());
            AssertChallenge(await Status(browser, HttpMethod.Post, Path + "/connect", "pending"), 5);
            await Clear(browser, "/challenge");
        }

        using var rate = await browser.SendAsync(HttpMethod.Post, Path + "/connect");
        Assert.Equal(HttpStatusCode.TooManyRequests, rate.StatusCode);
        Assert.True(rate.Headers.RetryAfter?.Delta > TimeSpan.Zero);
        Assert.Equal(4, upstream.Calls);
        await Status(browser, HttpMethod.Get, Path, "not_connected");
    }

    [Theory]
    [InlineData("local", "expired")]
    [InlineData("expired_token", "expired")]
    [InlineData("access_denied", "denied")]
    [InlineData("malformed", "authorization_invalid")]
    public async Task TerminalApprovalsAndMalformedTokensAreNotStoredOrExposed(string response, string reason)
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var app = Start(site, upstream);
        using var browser = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);
        upstream.Start(DeviceResponse(expires: 10));
        await Status(browser, HttpMethod.Post, Path + "/connect", "pending");
        site.Clock.Advance(TimeSpan.FromSeconds(response == "local" ? 10 : 5));
        if (response != "local")
            upstream.Poll(response == "malformed"
                ? Json(JsonSerializer.Serialize(new { access_token = Access, refresh_token = Refresh, expires_in = PrivateBody }))
                : Json(JsonSerializer.Serialize(new { error = response, error_description = PrivateBody })));
        var state = await Status(browser, HttpMethod.Post, Path + "/poll", "not_connected");
        Assert.Equal(reason, state.GetProperty("reason").GetString());
        Assert.False(state.TryGetProperty("challenge", out _));
        Assert.Equal(response == "local" ? 1 : 2, upstream.Calls);
        using var db = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(0L, Scalar(db, "SELECT count(*) FROM copilot_connections"));
        if (response != "local")
            Assert.Equal(0L, Scalar(db, "SELECT count(*) FROM copilot_device_authorizations"));
    }

    [Fact]
    public async Task OpaqueBearerTokensReachTheModelSdkAfterLinkAndRefreshWithTheSameConfiguredClientId()
    {
        var clientId = "Iv1." + new string('A', 124);
        var access = "ghu_Synthetic-._~+/" + new string('A', 700) + "==";
        var refresh = "ghr_Synthetic-._~+/" + new string('R', 900) + "=";
        var rotated = "ghu_Rotated./+_~-=";
        var rotatedRefresh = "ghr_Rotated./+_~-=";
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub(clientId);
        var sdk = new CatalogSpy();
        var app = Start(site, upstream, clientId: clientId, sdk: sdk);
        using var browser = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);
        await Link(site, browser, upstream, Tokens(access, refresh, accessSeconds: 30));
        upstream.Verify(access, HttpStatusCode.OK);
        await AssertCatalog();

        site.Clock.Advance(TimeSpan.FromSeconds(30));
        upstream.Refresh(refresh, () => Tokens(rotated, rotatedRefresh));
        upstream.Verify(rotated, HttpStatusCode.OK);
        await AssertCatalog();
        Assert.Equal(new[] { access, rotated }, sdk.Opened.Select(row => row.AccessToken));
        Assert.All(sdk.Opened, row => Assert.Equal(clientId, row.ClientId));
        var state = await Status(browser, HttpMethod.Get, Path, "connected");
        Assert.Equal(4, state.EnumerateObject().Count());
        Assert.Equal(5, upstream.Calls);
        using var database = IdentityTestSite.OpenDatabase(app);
        var wal = ReadRawSQLite(site, "nomnomcam.db-wal");
        foreach (var token in new[] { access, refresh, rotated, rotatedRefresh })
            Assert.DoesNotContain(token, wal);

        async Task AssertCatalog()
        {
            using var response = await browser.SendAsync(HttpMethod.Get, Path + "/models");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            IdentityApiTests.AssertPrivate(response);
            var body = await response.Content.ReadAsStringAsync();
            Assert.DoesNotContain("ghu_", body);
            Assert.DoesNotContain("ghr_", body);
            Assert.DoesNotContain(clientId, body);
            using var json = JsonDocument.Parse(body);
            var model = Assert.Single(json.RootElement.GetProperty("models").EnumerateArray());
            Assert.Equal("synthetic-chat", model.GetProperty("id").GetString());
        }
    }

    [Theory]
    [InlineData("gho_SyntheticWrongPrefix", Refresh)]
    [InlineData("ghu_Synthetic WithSpace", Refresh)]
    [InlineData(Access, "ghr_Synthetic\r\nControl")]
    [InlineData("ghu_Synthetic=MisplacedPadding", Refresh)]
    public async Task MalformedBearerTokensAreRejectedRatherThanStored(string access, string refresh)
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var app = Start(site, upstream);
        using var browser = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);
        upstream.Start(DeviceResponse());
        await Status(browser, HttpMethod.Post, Path + "/connect", "pending");
        site.Clock.Advance(TimeSpan.FromSeconds(5));
        upstream.Poll(Tokens(access, refresh));
        var state = await Status(browser, HttpMethod.Post, Path + "/poll", "not_connected");
        Assert.Equal("authorization_invalid", state.GetProperty("reason").GetString());
        using var database = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(0L, Scalar(database, "SELECT count(*) FROM copilot_connections"));
        Assert.Equal(2, upstream.Calls);
    }

    [Fact]
    public async Task CombinedOversizedBearerReplyDoesNotCreateAConnection()
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var app = Start(site, upstream);
        using var browser = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);
        upstream.Start(DeviceResponse());
        await Status(browser, HttpMethod.Post, Path + "/connect", "pending");
        site.Clock.Advance(TimeSpan.FromSeconds(5));
        upstream.Poll(Tokens("ghu_" + new string('A', 9 * 1024), "ghr_" + new string('R', 9 * 1024)));
        var state = await Status(browser, HttpMethod.Post, Path + "/poll", "pending");
        Assert.Equal("authorization_unavailable", state.GetProperty("reason").GetString());
        using var database = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(0L, Scalar(database, "SELECT count(*) FROM copilot_connections"));
        Assert.Equal(2, upstream.Calls);
    }

    [Fact]
    public async Task ConnectionSurvivesProcessReloadAndRotatesOnlyOnExplicitUseAfterExpiry()
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var probe = new CredentialsProbe();
        var first = Start(site, upstream, probe);
        using var original = IdentityTestSite.Browser(first);
        await IdentityApiTests.SignInAsync(original, site.Mail, Address);
        await Link(site, original, upstream, Tokens(accessSeconds: 30, refreshSeconds: 100));
        await first.DisposeAsync();

        var app = Start(site, upstream, probe);
        using var restored = IdentityTestSite.Browser(app, cookies: original.Cookies);
        Assert.True((await restored.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        await Status(restored, HttpMethod.Get, Path, "connected");
        Assert.Equal(2, upstream.Calls);
        upstream.Verify(Access, HttpStatusCode.OK);
        Assert.Equal((200, null, Access), await probe.RequireAsync(restored));
        site.Clock.Advance(TimeSpan.FromSeconds(30));
        upstream.Refresh(Refresh, () => throw new HttpRequestException(PrivateBody));
        Assert.Equal((503, "copilot_unavailable", null), await probe.RequireAsync(restored));
        Assert.Equal((503, "copilot_unavailable", null), await probe.RequireAsync(restored));
        Assert.Equal(4, upstream.Calls);
        await Status(restored, HttpMethod.Get, Path, "connected");
        site.Clock.Advance(TimeSpan.FromSeconds(30));
        upstream.Refresh(Refresh, () => Tokens(NextAccess, NextRefresh, 30, 60));
        upstream.Verify(NextAccess, HttpStatusCode.OK);
        Assert.Equal((200, null, NextAccess), await probe.RequireAsync(restored));
        site.Clock.Advance(TimeSpan.FromSeconds(30));
        upstream.Refresh(NextRefresh, () => Json("""{"error":"bad_refresh_token","error_description":"sensitive-upstream-message"}""",
            HttpStatusCode.BadRequest));
        Assert.Equal((409, "copilot_not_connected", null), await probe.RequireAsync(restored));
        var stale = await Status(restored, HttpMethod.Get, Path, "reconnect_required");
        Assert.Equal("authorization_invalid", stale.GetProperty("reason").GetString());
        Assert.Equal(7, upstream.Calls);
        using var database = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(DBNull.Value, Scalar(database, "SELECT protected_access || protected_refresh FROM copilot_connections"));
    }

    [Fact]
    public async Task ConnectionCiphertextCannotMoveToAnotherOwnerOrToAReplacementClientId()
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var probe = new CredentialsProbe();
        var app = Start(site, upstream, probe);
        using var owner = IdentityTestSite.Browser(app);
        using var other = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(owner, site.Mail, Address);
        await IdentityApiTests.SignInAsync(other, site.Mail, "cipher-test@example.test");
        await Link(site, owner, upstream);
        using (var database = IdentityTestSite.OpenDatabase(app))
        {
            using var move = database.CreateCommand();
            move.CommandText = """
                INSERT INTO copilot_connections
                   (account_id, client_id, revision, protected_access, protected_refresh, access_expires_at, refresh_expires_at, refresh_after)
                SELECT other.id, linked.client_id, linked.revision, linked.protected_access, linked.protected_refresh,
                       linked.access_expires_at, linked.refresh_expires_at, linked.refresh_after
                FROM copilot_connections linked CROSS JOIN accounts other WHERE other.id != linked.account_id;
                """;
            Assert.Equal(1, move.ExecuteNonQuery());
        }
        Assert.Equal("authorization_invalid",
            (await Status(other, HttpMethod.Get, Path, "reconnect_required")).GetProperty("reason").GetString());
        Assert.Equal((409, "copilot_not_connected", null), await probe.RequireAsync(other));
        await app.DisposeAsync();

        const string replacement = "Iv23replacementApp";
        var sdk = new CatalogSpy();
        var restarted = Start(site, upstream, probe, clientId: replacement, sdk: sdk);
        using var browser = IdentityTestSite.Browser(restarted, cookies: owner.Cookies);
        Assert.True((await browser.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        Assert.Equal("configuration_changed",
            (await Status(browser, HttpMethod.Get, Path, "reconnect_required")).GetProperty("reason").GetString());
        await DiaryIdentityApiTests.ProblemAsync(browser.SendAsync(HttpMethod.Get, Path + "/models"),
            HttpStatusCode.Conflict, "copilot_not_connected");
        Assert.Empty(sdk.Opened);
        using var moved = IdentityTestSite.OpenDatabase(restarted);
        using var changeClient = moved.CreateCommand();
        changeClient.CommandText = "UPDATE copilot_connections SET client_id = $id WHERE reconnect_reason IS NULL";
        changeClient.Parameters.AddWithValue("$id", replacement);
        Assert.Equal(1, changeClient.ExecuteNonQuery());
        Assert.Equal("authorization_invalid",
            (await Status(browser, HttpMethod.Get, Path, "reconnect_required")).GetProperty("reason").GetString());
        Assert.Equal((409, "copilot_not_connected", null), await probe.RequireAsync(browser));
        Assert.Equal(2, upstream.Calls);
    }

    [Fact]
    public async Task ExpiredAccessAndRefreshAreNotSentToGitHub()
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var probe = new CredentialsProbe();
        var app = Start(site, upstream, probe);
        using var browser = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);
        await Link(site, browser, upstream, Tokens(accessSeconds: 30, refreshSeconds: 60));
        site.Clock.Advance(TimeSpan.FromSeconds(60));
        var state = await Status(browser, HttpMethod.Get, Path, "reconnect_required");
        Assert.Equal("connection_expired", state.GetProperty("reason").GetString());
        Assert.Equal((409, "copilot_not_connected", null), await probe.RequireAsync(browser));
        Assert.Equal(2, upstream.Calls);
        using var database = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(DBNull.Value, Scalar(database, "SELECT protected_access || protected_refresh FROM copilot_connections"));
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized, false, "authorization_invalid")]
    [InlineData(HttpStatusCode.Forbidden, true, "sso_required")]
    public async Task GitHubRevocationAndSsoRequireReconnectWithoutLeakingProviderMessages(
        HttpStatusCode provider, bool sso, string reason)
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var probe = new CredentialsProbe();
        var app = Start(site, upstream, probe);
        using var browser = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);
        await Link(site, browser, upstream);
        upstream.Verify(Access, provider, sso);
        Assert.Equal((409, "copilot_not_connected", null), await probe.RequireAsync(browser));
        var state = await Status(browser, HttpMethod.Get, Path, "reconnect_required");
        Assert.Equal(reason, state.GetProperty("reason").GetString());
        Assert.Equal((409, "copilot_not_connected", null), await probe.RequireAsync(browser));
        Assert.Equal(3, upstream.Calls);
    }

    [Fact]
    public async Task InflightPollAndRefreshCannotRestoreLocallyClearedCredentials()
    {
        using var site = new IdentityTestSite();
        var upstream = new FakeGitHub();
        var probe = new CredentialsProbe();
        var app = Start(site, upstream, probe);
        using var browser = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);
        upstream.Start(DeviceResponse());
        await Status(browser, HttpMethod.Post, Path + "/connect", "pending");
        site.Clock.Advance(TimeSpan.FromSeconds(5));
        var holdPoll = new HeldResponse();
        upstream.Poll(holdPoll);
        var polling = Status(browser, HttpMethod.Post, Path + "/poll", "not_connected");
        await holdPoll.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Clear(browser, "/challenge");
        holdPoll.Reply.SetResult(Tokens());
        await polling;

        await Link(site, browser, upstream, Tokens(accessSeconds: 10));
        site.Clock.Advance(TimeSpan.FromSeconds(10));
        var holdRefresh = new HeldResponse();
        upstream.Refresh(Refresh, holdRefresh);
        var refresh = probe.RequireAsync(browser);
        await holdRefresh.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Clear(browser, "");
        holdRefresh.Reply.SetResult(Tokens(NextAccess, NextRefresh));
        Assert.Equal((409, "copilot_not_connected", null), await refresh);
        await Status(browser, HttpMethod.Get, Path, "not_connected");
        using var database = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(0L, Scalar(database, "SELECT count(*) FROM copilot_connections"));
        Assert.Equal(0L, Scalar(database, "SELECT count(*) FROM copilot_device_authorizations"));
    }

    [Fact]
    public async Task AccountDeletionCascadesAndOfflineReplayDiscardsEvenSurvivingConnections()
    {
        using var site = new IdentityTestSite(DateTimeOffset.UtcNow.AddMinutes(-2));
        var upstream = new FakeGitHub();
        var app = Start(site, upstream);
        using var browser = IdentityTestSite.Browser(app);
        using var survivor = IdentityTestSite.Browser(app);
        using var pending = IdentityTestSite.Browser(app);
        await IdentityApiTests.SignInAsync(browser, site.Mail, Address);
        await IdentityApiTests.SignInAsync(survivor, site.Mail, "survivor-copilot@example.test");
        await IdentityApiTests.SignInAsync(pending, site.Mail, "pending-copilot@example.test");
        await Link(site, browser, upstream);
        await Link(site, survivor, upstream);
        upstream.Start(DeviceResponse());
        await Status(pending, HttpMethod.Post, Path + "/connect", "pending");

        var staged = site.CreatePrivateDirectory("copilot-staged-restore");
        using (var source = IdentityTestSite.OpenDatabase(app))
        using (var snapshot = OpenSnapshot(staged))
        {
            source.BackupDatabase(snapshot);
            Assert.Equal(2L, Scalar(snapshot, "SELECT count(*) FROM copilot_connections"));
            Assert.Equal(1L, Scalar(snapshot, "SELECT count(*) FROM copilot_device_authorizations"));
        }

        using (var signOut = await pending.SendAsync(HttpMethod.Post, "/auth/sign-out"))
            Assert.Equal(HttpStatusCode.NoContent, signOut.StatusCode);

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        using var issued = await browser.SendAsync(HttpMethod.Post, "/auth/code", new { email = Address, purpose = "delete_account" });
        Assert.Equal(HttpStatusCode.Accepted, issued.StatusCode);
        var challenge = await issued.Content.ReadFromJsonAsync<JsonElement>();
        using var deleted = await browser.SendAsync(HttpMethod.Delete, "/account", new
        {
            challengeId = challenge.GetProperty("challengeId").GetString(),
            code = site.Mail.Code(Address, ChallengePurpose.DeleteAccount)
        });
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        using (var live = IdentityTestSite.OpenDatabase(app))
        {
            Assert.Equal(0L, Scalar(live, "SELECT count(*) FROM copilot_device_authorizations"));
            Assert.Equal(1L, Scalar(live, "SELECT count(*) FROM copilot_connections"));
            Assert.Equal(1L, Scalar(live, "SELECT count(*) FROM account_deletions"));
        }
        await Status(survivor, HttpMethod.Get, Path, "connected");
        await app.DisposeAsync();
        var ledger = await DeletionCliTest.RunAsync("--export-deletions", site.DataDirectory);
        Assert.Equal(0, ledger.ExitCode);
        var apply = await DeletionCliTest.RunAsync("--reapply-deletions", staged, ledger.Output);
        Assert.Equal(0, apply.ExitCode);
        using var result = OpenSnapshot(staged);
        Assert.Equal(2L, Scalar(result, "SELECT count(*) FROM accounts"));
        Assert.Equal(0L, Scalar(result, "SELECT count(*) FROM copilot_connections"));
        Assert.Equal(0L, Scalar(result, "SELECT count(*) FROM copilot_device_authorizations"));
        Assert.Null(Scalar(result, "PRAGMA foreign_key_check"));
    }

    private static WebApplicationFactory<Program> Start(IdentityTestSite site, FakeGitHub upstream,
        CredentialsProbe? probe = null, string enabled = "true", string clientId = ClientId, CatalogSpy? sdk = null) =>
        site.StartWith(services =>
        {
            services.AddHttpClient(GitHubDeviceClient.Name).ConfigurePrimaryHttpMessageHandler(() => upstream.Handler());
            if (probe is not null)
                services.AddSingleton<IStartupFilter>(probe);
            if (sdk is not null)
                services.AddSingleton<ICopilotSdk>(sdk);
        }, ("NomNomCam:Copilot:Enabled", enabled), ("NomNomCam:Copilot:ClientId", clientId));

    private sealed class CatalogSpy : ICopilotSdk, ICopilotSdkClient
    {
        internal List<(string? ClientId, string AccessToken)> Opened { get; } = [];
        internal Func<Task>? Listing { get; set; }

        public Task<ICopilotSdkClient> Open(string? clientId, string accessToken, CancellationToken cancellation)
        {
            Opened.Add((clientId, accessToken));
            return Task.FromResult<ICopilotSdkClient>(this);
        }

        public async Task<IReadOnlyList<CopilotModel>> ListModels(CancellationToken cancellation)
        {
            if (Listing is not null) await Listing();
            return [new(new("synthetic-chat", "Synthetic Chat", false, true, []), 0)];
        }

        public Task<string> Complete(InferenceSelection selection, InferencePrompt prompt, Func<CancellationToken, Task> beforeSend, CancellationToken cancellation) =>
            throw new InvalidOperationException("The catalog must not invoke a model.");

        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private static async Task Link(IdentityTestSite site, BrowserClient browser, FakeGitHub upstream,
        HttpResponseMessage? tokens = null)
    {
        upstream.Start(DeviceResponse());
        await Status(browser, HttpMethod.Post, Path + "/connect", "pending");
        site.Clock.Advance(TimeSpan.FromSeconds(5));
        upstream.Poll(tokens ?? Tokens());
        await Status(browser, HttpMethod.Post, Path + "/poll", "connected");
    }

    private static async Task<JsonElement> Status(BrowserClient browser, HttpMethod method, string route, string state)
    {
        using var response = await browser.SendAsync(method, route);
        return await Status(response, state);
    }

    private static async Task<JsonElement> Status(HttpResponseMessage response, string state)
    {
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        IdentityApiTests.AssertPrivate(response);
        Assert.Null(response.Headers.Location);
        Assert.False(response.Headers.Contains("Set-Cookie"));
        var body = await response.Content.ReadAsStringAsync();
        foreach (var sensitive in new[] { Device, "ghu_", "ghr_", PrivateBody,
                     "device_code", "access_token", "refresh_token", "auth-fixture", Address })
            Assert.DoesNotContain(sensitive, body);
        var parsed = JsonSerializer.Deserialize<JsonElement>(body);
        Assert.Equal(state, parsed.GetProperty("status").GetString());
        Assert.DoesNotContain(parsed.EnumerateObject(),
            property => property.Name is not ("status" or "canDisconnect" or "reason" or "challenge" or "accountId" or "notebook"));
        if (state != "pending")
            Assert.DoesNotContain(Human, body);
        return parsed;
    }

    private static void AssertChallenge(JsonElement state, int pollAfter)
    {
        var challenge = state.GetProperty("challenge");
        Assert.Equal(Human, challenge.GetProperty("userCode").GetString());
        Assert.Equal(AuthorizationUri, challenge.GetProperty("verificationUri").GetString());
        Assert.InRange(challenge.GetProperty("expiresInSeconds").GetInt32(), 1, 900);
        Assert.Equal(pollAfter, challenge.GetProperty("pollAfterSeconds").GetInt32());
        Assert.Equal(4, challenge.EnumerateObject().Count());
    }

    private static async Task Clear(BrowserClient browser, string suffix)
    {
        using var response = await browser.SendAsync(HttpMethod.Delete, Path + suffix);
        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        Assert.Empty(await response.Content.ReadAsByteArrayAsync());
        IdentityApiTests.AssertPrivate(response);
    }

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

    private static string ReadRawSQLite(IdentityTestSite site, string file)
    {
        using var stream = File.Open(System.IO.Path.Combine(site.DataDirectory, file), FileMode.Open, FileAccess.Read,
            FileShare.ReadWrite);
        using var reader = new StreamReader(stream, Encoding.Latin1);
        return reader.ReadToEnd();
    }

    private static SqliteConnection OpenSnapshot(string directory)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = System.IO.Path.Combine(directory, "nomnomcam.db"), ForeignKeys = true, Pooling = false
        }.ToString());
        connection.Open();
        return connection;
    }

    private static HttpResponseMessage DeviceResponse(string verificationUri = AuthorizationUri, int expires = 900) =>
        new(HttpStatusCode.OK)
        {
            Content = JsonContent.Create(new
            {
                device_code = Device, user_code = Human, verification_uri = verificationUri,
                verification_uri_complete = "https://unused.test/" + PrivateBody, expires_in = expires, interval = 5
            })
        };

    private static HttpResponseMessage Tokens(string access = Access, string refresh = Refresh, int accessSeconds = 600,
        int refreshSeconds = 3600) => new(HttpStatusCode.OK)
        {
            Content = JsonContent.Create(new
            {
                access_token = access, refresh_token = refresh, expires_in = accessSeconds,
                refresh_token_expires_in = refreshSeconds, token_type = "bearer"
            })
        };

    private static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private sealed class FakeGitHub(string clientId = ClientId)
    {
        private readonly ConcurrentQueue<Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>>> replies = new();
        private int calls;
        internal int Calls => Volatile.Read(ref calls);

        internal void Start(HttpResponseMessage result) => Form("https://github.com/login/device/code", () => result,
            null, ("scope", "offline_access"));
        internal void Poll(HttpResponseMessage result) => Poll(() => result);
        internal void Poll(Func<HttpResponseMessage> result) => Poll(null, result);
        internal void Poll(HeldResponse response) => Poll(response, null);
        internal void Refresh(string refresh, Func<HttpResponseMessage> result) => Refresh(refresh, null, result);
        internal void Refresh(string refresh, HeldResponse response) => Refresh(refresh, response, null);

        private void Poll(HeldResponse? held, Func<HttpResponseMessage>? result) => Form(
            "https://github.com/login/oauth/access_token", result, held,
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"), ("device_code", Device));

        private void Refresh(string refresh, HeldResponse? held, Func<HttpResponseMessage>? result) =>
            Form("https://github.com/login/oauth/access_token", result, held,
                ("grant_type", "refresh_token"), ("refresh_token", refresh));

        internal void Verify(string token, HttpStatusCode status, bool sso = false)
        {
            replies.Enqueue((request, _) =>
            {
                Assert.Equal(HttpMethod.Get, request.Method);
                Assert.Equal("https://api.github.com/user", request.RequestUri!.AbsoluteUri);
                Assert.Equal(new AuthenticationHeaderValue("Bearer", token), request.Headers.Authorization);
                Assert.Null(request.Content);
                var response = Json(JsonSerializer.Serialize(new { login = PrivateBody }), status);
                if (sso)
                    response.Headers.Add("X-GitHub-SSO", $"required; url=https://example.test/{PrivateBody}");
                return Task.FromResult(response);
            });
        }

        internal HttpMessageHandler Handler() => new FakeHandler(this);

        private void Form(string endpoint, Func<HttpResponseMessage>? result, HeldResponse? held,
            params (string Name, string Value)[] expected)
        {
            replies.Enqueue(async (request, ct) =>
            {
                Assert.Equal(HttpMethod.Post, request.Method);
                Assert.Equal(endpoint, request.RequestUri!.AbsoluteUri);
                Assert.Null(request.Headers.Authorization);
                Assert.Equal("application/x-www-form-urlencoded", request.Content?.Headers.ContentType?.MediaType);
                var form = QueryHelpers.ParseQuery("?" + await request.Content!.ReadAsStringAsync(ct));
                Assert.Equal(expected.Length + 1, form.Count);
                Assert.Equal(clientId, form["client_id"].ToString());
                foreach (var (name, value) in expected)
                    Assert.Equal(value, form[name].ToString());
                if (held is null)
                    return result!();
                held.Entered.TrySetResult();
                return await held.Reply.Task.WaitAsync(ct);
            });
        }

        private sealed class FakeHandler(FakeGitHub upstream) : HttpMessageHandler
        {
            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            {
                Interlocked.Increment(ref upstream.calls);
                Assert.True(upstream.replies.TryDequeue(out var reply), "Unexpected GitHub network request.");
                return reply(request, cancellationToken);
            }
        }
    }

    private sealed class HeldResponse
    {
        internal TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal TaskCompletionSource<HttpResponseMessage> Reply { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private sealed class CredentialsProbe : IStartupFilter
    {
        private const string Header = "X-Test-Copilot-Credentials";
        private readonly ConcurrentDictionary<string, (string? Owner, TaskCompletionSource<(int, string?, string?)> Reply)> requested = new();

        internal async Task<(int, string?, string?)> RequireAsync(BrowserClient browser, string? owner = null)
        {
            var id = Guid.NewGuid().ToString("N");
            var reply = new TaskCompletionSource<(int, string?, string?)>(TaskCreationOptions.RunContinuationsAsynchronously);
            Assert.True(requested.TryAdd(id, (owner, reply)));
            using var response = await browser.SendAsync(HttpMethod.Get, Path,
                change: request => request.Headers.Add(Header, id));
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            return await reply.Task.WaitAsync(TimeSpan.FromSeconds(10));
        }

        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use(async (context, go) =>
            {
                await go(context);
                if (!requested.TryRemove(context.Request.Headers[Header].ToString(), out var call))
                    return;
                var owner = call.Owner ?? context.User.FindFirstValue(ClaimTypes.NameIdentifier)!;
                try
                {
                    var grant = await context.RequestServices.GetRequiredService<ICopilotCredentials>()
                        .RequireGrantAsync(owner, context.RequestAborted);
                    call.Reply.SetResult((200, null, grant.Token));
                }
                catch (DiaryFailure failure)
                {
                    Assert.Null(failure.Detail);
                    call.Reply.SetResult((failure.Status, failure.Code, null));
                }
                catch (Exception exception)
                {
                    call.Reply.SetException(exception);
                }
            });
            next(app);
        };
    }
}
