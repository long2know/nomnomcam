using System.Diagnostics;
using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using NomNomCam.Api.Inference;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    [AzureBrowserFact]
    public async Task AzureBrowserReviewsRealSignedPhotoAndConsentsToEachHostedStep()
    {
        using var site = new IdentityTestSite(DateTimeOffset.UtcNow);
        var client = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../../apps/client"));
        var bundle = Path.Combine(client, "dist");
        foreach (var file in Directory.EnumerateFiles(bundle, "*", SearchOption.AllDirectories))
        {
            var target = Path.Combine(site.ContentRoot, "wwwroot", Path.GetRelativePath(bundle, file));
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target, true);
        }

        var local = new FakeProvider { Photo = (_, _, _) => Task.FromResult(PepperEstimate("Green pepper")) };
        var wire = new AzureWire(async (request, ct) =>
        {
            Assert.Equal(AzureWire.Origin + "/openai/v1/responses", request.RequestUri!.AbsoluteUri);
            using var json = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            var user = json.RootElement.GetProperty("input")[1].GetProperty("content");
            if (user.ValueKind == JsonValueKind.String)
            {
                Assert.DoesNotContain("image", user.GetString()!);
                if (user.GetString()!.Contains("Which pepper", StringComparison.Ordinal))
                    return new HttpResponseMessage(HttpStatusCode.Forbidden);
                return AzureWire.Reply("""{"kind":"mealContents","row":"","targetText":"","valueText":""}""", true);
            }
            Assert.StartsWith("data:image/jpeg;base64,", Text(user[1], "image_url"));
            return AzureWire.Reply(Text(user[0], "text").Contains("\"candidates\"", StringComparison.Ordinal)
                ? JsonSerializer.Serialize(new ComparisonReviewV1("b", ComparisonReview.Names, []), ProposalContracts.StrictJson)
                : PepperEstimate("Red pepper"), true);
        });
        using var app = site.StartWith(services =>
        {
            Services(local)(services);
            services.AddHttpClient(AzureChatRequest.ClientName).ConfigurePrimaryHttpMessageHandler(() => wire);
        }, [.. Config, .. AzureConfig, ("NomNomCam:Identity:AllowLoopbackHttp", "true")]);
        app.UseKestrel(options => options.Listen(IPAddress.Loopback, 0));
        app.StartServer();
        var address = new Uri(Assert.Single(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses));
        Assert.Equal("127.0.0.1", address.Host);
        using var alice = Session();
        using var bob = Session();
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var start = new ProcessStartInfo("node", "test/azure-photo-browser.mjs") { WorkingDirectory = client,
            UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
        start.Environment["NOMNOMCAM_TEST_BROWSER"] = Environment.GetEnvironmentVariable("NOMNOMCAM_TEST_AZURE_BROWSER");
        using var browser = Process.Start(start)!;
        var output = browser.StandardOutput.ReadToEndAsync();
        var error = browser.StandardError.ReadToEndAsync();
        try
        {
            // Only cookies from these two disposable fixture accounts, via stdin (never argv or disk).
            await browser.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new { origin = address.GetLeftPart(UriPartial.Authority),
                sessions = new[] { alice, bob }.Select(b => b.Cookies.GetAllCookies().Select(c => new { name = c.Name, value = c.Value })) }));
            browser.StandardInput.Close();
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(110));
            await browser.WaitForExitAsync(deadline.Token);
        }
        finally
        {
            if (!browser.HasExited) browser.Kill(entireProcessTree: true);
        }
        Assert.True(browser.ExitCode == 0, await output + await error);
        Assert.Equal((6, 1), (wire.Calls, local.Generations));
        await AssertNoMeal(alice);
        await AssertNoMeal(bob);

        BrowserClient Session() => new(new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = false })
            { BaseAddress = address }, new CookieContainer());
    }

    private sealed class AzureBrowserFactAttribute : FactAttribute
    {
        public AzureBrowserFactAttribute()
        {
            if (Environment.GetEnvironmentVariable("NOMNOMCAM_TEST_AZURE_BROWSER") is not ("chromium" or "webkit"))
                Skip = "Export apps/client for /nomnomcam, then set NOMNOMCAM_TEST_AZURE_BROWSER=chromium or webkit.";
        }
    }
}
