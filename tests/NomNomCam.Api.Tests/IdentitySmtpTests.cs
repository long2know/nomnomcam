using System.Net;
using System.Net.Sockets;
using System.Text;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using NomNomCam.Api.Identity;
using Xunit;

namespace NomNomCam.Api.Tests;

public sealed class IdentitySmtpTests
{
    private const string From = "nomnomcam@example.test";
    private const string Accounts = "NomNomCam:Accounts:Enabled";
    private const string Smtp = "NomNomCam:Smtp:";
    private const string Legacy = "NomNomCam:Identity:Smtp:";
    private const string Development = "NomNomCam:Identity:AllowLoopbackHttp";

    [Theory]
    [InlineData("guest", false)]
    [InlineData("legacy", true)]
    [InlineData("canonical", true)]
    [InlineData("smtp-disabled", false)]
    [InlineData("missing-smtp-toggle", false)]
    [InlineData("missing-accounts-toggle", false)]
    [InlineData("partial-canonical", false)]
    public async Task RuntimeUsesOneSmtpSectionAndBothCanonicalOptIns(string scenario, bool available)
    {
        using var site = new IdentityTestSite();
        (string, string)[] legacy = [(Legacy + "Host", "smtp.example.test"), (Legacy + "From", From)];
        (string, string)[] canonical = [(Smtp + "Host", "smtp.example.test"), (Smtp + "From", From)];
        using var app = site.StartWithSmtp(scenario switch
        {
            "guest" => [],
            "legacy" => legacy,
            "canonical" => [.. legacy, .. canonical, (Accounts, "true"), (Smtp + "Enabled", "true")],
            "smtp-disabled" => [.. legacy, .. canonical, (Accounts, "true"), (Smtp + "Enabled", "false")],
            "missing-smtp-toggle" => [.. legacy, .. canonical, (Accounts, "true")],
            "missing-accounts-toggle" => [.. legacy, .. canonical, (Smtp + "Enabled", "true")],
            _ => [.. legacy, (Accounts, "true"), (Smtp + "Enabled", "true"), (Smtp + "Host", "smtp.example.test")]
        });
        using var browser = IdentityTestSite.Browser(app);
        Assert.Equal(available, (await browser.BootstrapAsync()).GetProperty("available").GetBoolean());
        if (!available)
        {
            await IdentityApiTests.AssertProblem(HttpStatusCode.ServiceUnavailable, "auth_unavailable",
                await browser.SendAsync(HttpMethod.Post, "/auth/code", new { email = "unavailable@example.test" }));
            using var ready = await browser.SendAsync(HttpMethod.Get, "/health/ready");
            Assert.Equal(HttpStatusCode.OK, ready.StatusCode);
        }
    }

    [Theory]
    [InlineData("password", true)]
    [InlineData("file", true)]
    [InlineData("both", false)]
    [InlineData("missing", false)]
    [InlineData("unreadable", false)]
    [InlineData("plaintext", false)]
    public async Task AuthenticationRequiresExactlyOnePasswordSourceOverTls(string scenario, bool available)
    {
        using var site = new IdentityTestSite();
        var path = Path.Combine(site.CreatePrivateDirectory("smtp"), "password");
        await File.WriteAllTextAsync(path, "fixture-only-passphrase\r\n");
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(path, UnixFileMode.UserRead);
        using var app = site.StartWithSmtp(
            (Accounts, "true"), (Smtp + "Enabled", "true"), (Smtp + "Host", "smtp.example.test"),
            (Smtp + "From", From), (Smtp + "Username", "fixture-account"),
            (Smtp + "Password", scenario is "password" or "both" or "plaintext" ? "fixture-only-passphrase" : ""),
            (Smtp + "PasswordFile", scenario is "file" or "both" ? path : scenario is "unreadable" ? path + ".missing" : ""),
            (Smtp + "Security", scenario is "plaintext" ? "none" : "tls"), (Development, "true"));
        using var browser = IdentityTestSite.Browser(app);
        Assert.Equal(available, (await browser.BootstrapAsync()).GetProperty("available").GetBoolean());
    }

    [Theory]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task LegacyPlainMailOnlyWorksForAnExplicitPrivateLoopbackBrowser(bool loopbackEnabled, bool loopbackBrowser)
    {
        using var site = new IdentityTestSite();
        using var app = site.StartWithSmtp((Legacy + "Host", "mailpit"), (Legacy + "From", From),
            (Legacy + "EnableStartTls", "false"), (Development, loopbackEnabled.ToString()));
        var response = await app.Server.SendAsync(context =>
        {
            context.Connection.RemoteIpAddress = IPAddress.Parse("172.29.2.1");
            context.Request.Host = new HostString(loopbackBrowser ? "localhost" : "nomnomcam.test");
            context.Request.Scheme = "https";
            context.Request.Path = $"{IdentityTestSite.Mount}/api/v1/auth/session";
        });
        Assert.Equal(loopbackEnabled && loopbackBrowser, response.Response.Headers.SetCookie.Any(cookie =>
            cookie!.StartsWith("__Secure-NomNomCam.Browser.v1=", StringComparison.Ordinal)));
    }

    [Theory]
    [InlineData("starttls", true)]
    [InlineData("starttls", false)]
    [InlineData("tls", true)]
    public async Task SmtpRequiresTlsAtTheConfiguredPointAndFailsDeliverySafely(string mode, bool upgradeOffered)
    {
        using var site = new IdentityTestSite();
        using var relay = new TcpListener(IPAddress.Loopback, 0);
        relay.Start();
        var port = ((IPEndPoint)relay.LocalEndpoint).Port;
        using var app = site.StartWithSmtp(
            (Accounts, "true"), (Smtp + "Enabled", "true"), (Smtp + "Host", "127.0.0.1"),
            (Smtp + "Port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)),
            (Smtp + "From", From), (Smtp + "Security", mode));
        using var browser = IdentityTestSite.Browser(app);
        Assert.True((await browser.BootstrapAsync()).GetProperty("available").GetBoolean());

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var issue = browser.SendAsync(HttpMethod.Post, "/auth/code", new { email = "fixture@example.test" },
            cancellation: timeout.Token);
        using (var socket = await relay.AcceptTcpClientAsync(timeout.Token))
        using (var stream = socket.GetStream())
        {
            if (mode == "starttls")
            {
                using var input = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
                using var output = new StreamWriter(stream, Encoding.ASCII, leaveOpen: true) { NewLine = "\r\n", AutoFlush = true };
                await output.WriteLineAsync("220 synthetic-relay");
                Assert.StartsWith("EHLO ", await input.ReadLineAsync(timeout.Token));
                if (upgradeOffered)
                {
                    await output.WriteLineAsync("250-synthetic-relay");
                    await output.WriteLineAsync("250 STARTTLS");
                    Assert.Equal("STARTTLS", await input.ReadLineAsync(timeout.Token));
                    await output.WriteLineAsync("220 Start TLS");
                }
                else
                {
                    await output.WriteLineAsync("250 synthetic-relay");
                    Assert.Null(await input.ReadLineAsync(timeout.Token));
                }
            }

            if (upgradeOffered)
            {
                var clientHello = new byte[5];
                await stream.ReadExactlyAsync(clientHello, timeout.Token);
                Assert.Equal(22, clientHello[0]);
                Assert.Equal(3, clientHello[1]);
            }
        }

        await IdentityApiTests.AssertProblem(HttpStatusCode.ServiceUnavailable, "auth_unavailable", await issue);
    }

    [Fact]
    public async Task CancellationInterruptsAnUnresponsiveRelay()
    {
        using var site = new IdentityTestSite();
        using var relay = new TcpListener(IPAddress.Loopback, 0);
        relay.Start();
        var port = ((IPEndPoint)relay.LocalEndpoint).Port;
        using var app = site.StartWithSmtp(
            (Accounts, "true"), (Smtp + "Enabled", "true"), (Smtp + "Host", "127.0.0.1"),
            (Smtp + "Port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)),
            (Smtp + "From", From));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var request = new CancellationTokenSource();
        var sending = app.Services.GetRequiredService<IIdentityMail>().SendAsync("fixture@example.test",
            "123456", ChallengePurpose.SignIn, request.Token);
        using var connection = await relay.AcceptTcpClientAsync(timeout.Token);
        request.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => sending.WaitAsync(TimeSpan.FromSeconds(2)));
    }
}
