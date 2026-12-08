using System.Net;
using System.Net.Http.Json;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using Microsoft.Win32.SafeHandles;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using Xunit;

namespace NomNomCam.Api.Tests;

internal sealed class NotebookSecretFixture : INotebookSecretFiles
{
    internal const string Prefix = "NomNomCam:Copilot:Notebook:";
    internal const string Pat = "github_pat_synthetic_operator_only";
    internal string? Personal { get; set; }
    internal string? Key { get; init; }
    internal int Reads;

    public Task<byte[]> Read(string path, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        Interlocked.Increment(ref Reads);
        var value = path switch
        {
            NotebookCopilotSettings.TokenFile => Personal,
            NotebookCopilotSettings.KeyFile => Key,
            _ => throw new InvalidOperationException("Unexpected file.")
        };
        return Task.FromResult(Encoding.ASCII.GetBytes(value ?? throw new IOException("private-file-error")));
    }

    internal static (string, string)[] Config(string mode, string? ids, string? audience = null)
    {
        List<(string, string)> fields = mode == NotebookCopilotSettings.Personal
            ? [(Prefix + "TokenFile", NotebookCopilotSettings.TokenFile)]
            : [(Prefix + "AppId", "123"), (Prefix + "InstallationId", "456"), (Prefix + "PrivateKeyFile", NotebookCopilotSettings.KeyFile)];
        fields.Add((Prefix + "Mode", mode));
        if (ids is not null) fields.Add((Prefix + "AccountIds", ids));
        if (audience is not null) fields.Add((Prefix + "Audience", audience));
        return [.. fields];
    }
}

internal sealed class NotebookMintFixture(RSA signingKey, TimeProvider clock) : HttpMessageHandler, IHttpClientFactory
{
    internal int Calls;
    internal string? Failure { get; set; }
    internal TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    internal Task? Hold { get; set; }

    public HttpClient CreateClient(string name)
    {
        Assert.Equal(NotebookCopilotCredentials.ClientName, name);
        return new(this, disposeHandler: false);
    }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var call = Interlocked.Increment(ref Calls);
        Assert.Equal(HttpMethod.Post, request.Method);
        Assert.Equal("https://api.github.com/app/installations/456/access_tokens", request.RequestUri!.AbsoluteUri);
        Assert.Equal("""{"permissions":{"organization_copilot_requests":"read"}}""", await request.Content!.ReadAsStringAsync(ct));
        Assert.Equal("Bearer", request.Headers.Authorization?.Scheme);
        var parts = request.Headers.Authorization!.Parameter!.Split('.');
        Assert.Equal(3, parts.Length);
        Assert.True(signingKey.VerifyData(Encoding.ASCII.GetBytes(parts[0] + "." + parts[1]), WebEncoders.Base64UrlDecode(parts[2]),
            HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
        using var header = JsonDocument.Parse(WebEncoders.Base64UrlDecode(parts[0]));
        using var claims = JsonDocument.Parse(WebEncoders.Base64UrlDecode(parts[1]));
        Assert.Equal("RS256", header.RootElement.GetProperty("alg").GetString());
        Assert.Equal("123", claims.RootElement.GetProperty("iss").GetString());
        var now = clock.GetUtcNow();
        Assert.Equal(now.AddMinutes(-1).ToUnixTimeSeconds(), claims.RootElement.GetProperty("iat").GetInt64());
        Assert.InRange(claims.RootElement.GetProperty("exp").GetInt64(), now.AddMinutes(1).ToUnixTimeSeconds(), now.AddMinutes(10).ToUnixTimeSeconds());
        Started.TrySetResult();
        if (Hold is not null) await Hold.WaitAsync(ct);
        if (Failure == "denied") return new(HttpStatusCode.Forbidden) { Content = new StringContent("private-provider-body") };
        var permissions = new Dictionary<string, string> { ["organization_copilot_requests"] = Failure == "write" ? "write" : "read" };
        if (Failure == "broad") permissions["contents"] = "read";
        return new(HttpStatusCode.Created)
        {
            Content = JsonContent.Create(new { token = Failure == "wrong_token" ? NotebookSecretFixture.Pat : $"ghs_synthetic_install_{call}",
                expires_at = now.AddMinutes(Failure == "long" ? 90 : Failure == "expired" ? -1 : 60), permissions })
        };
    }
}

public sealed class NotebookCopilotCredentialsTests
{
    private const string A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    private static Task Live(CancellationToken ct) { ct.ThrowIfCancellationRequested(); return Task.CompletedTask; }

    [Fact]
    public async Task MountedMaterialRequiresReadOnlyOwnerPermissionsOnTheOpenedFile()
    {
        if (!OperatingSystem.IsLinux()) return;
        // A genuine Linux inode, without placing any credential in a shared temp or checkout directory.
        using var handle = MemoryFile("synthetic-notebook", 1);
        Assert.False(handle.IsInvalid);
        using var stream = new FileStream(handle, FileAccess.ReadWrite);
        stream.Write("synthetic"u8);
        stream.Position = 0;
        foreach (var mode in new[] { UnixFileMode.UserRead | UnixFileMode.OtherRead, UnixFileMode.UserRead | UnixFileMode.UserWrite })
        {
            File.SetUnixFileMode(handle, mode);
            await Assert.ThrowsAsync<DiaryFailure>(() => NotebookSecretFiles.ReadPrivate(stream, default));
        }
        File.SetUnixFileMode(handle, UnixFileMode.UserRead);
        Assert.Equal("synthetic", Encoding.ASCII.GetString(await NotebookSecretFiles.ReadPrivate(stream, default)));
    }

    [DllImport("libc", EntryPoint = "memfd_create")]
    private static extern SafeFileHandle MemoryFile(string name, uint flags);

    [Theory]
    [InlineData("operator_personal", "AccountIds", A + "," + B)]
    [InlineData("operator_personal", "TokenFile", "/data/token")]
    [InlineData("operator_personal", "AppId", "123")]
    [InlineData("organization", "AccountIds", "")]
    [InlineData("organization", "AccountIds", A + ",*")]
    [InlineData("organization", "AccountIds", A + "," + A)]
    [InlineData("organization", "AccountIds", A + ",")]
    [InlineData("organization", "InstallationId", "456/extra")]
    [InlineData("organization", "PrivateKeyFile", "key.pem")]
    [InlineData("organization", "TokenFile", NotebookCopilotSettings.TokenFile)]
    [InlineData("organization", "MintUrl", "https://example.test/")]
    [InlineData("unknown", "Mode", "unknown")]
    [InlineData("disabled", "Mode", "disabled")]
    public async Task IncompleteMixedAndAmbiguousConfigurationCannotReadAnyCredential(string mode, string field, string value)
    {
        var config = Settings(mode, A, field, value);
        var files = new NotebookSecretFixture();
        using var broker = new NotebookCopilotCredentials(config, files, null!, new TestClock());
        foreach (var owner in new[] { A, B })
        {
            Assert.Equal(new(false, null), config.Describe(owner));
            Assert.Equal(403, (await Assert.ThrowsAsync<DiaryFailure>(() => broker.Acquire(owner, default, Live))).Status);
        }
        Assert.Equal(0, files.Reads);
    }

    [Fact]
    public async Task GlobalAudienceRequiresExplicitOrganizationFundingAndCannotCoexistWithAnyList()
    {
        foreach (var (mode, list, audience) in new (string, string?, string?)[]
        {
            ("organization", null, null), ("organization", null, "allowlist"), ("organization", "*", null),
            ("organization", null, "*"), ("organization", A, "everyone"), ("organization", A, ""),
            ("organization", "", "all_verified_accounts"), ("organization", A, "all_verified_accounts"),
            ("operator_personal", null, "all_verified_accounts"), ("operator_personal", A, "all_verified_accounts")
        })
        {
            var settings = Settings(mode, list, audience: audience);
            var files = new NotebookSecretFixture();
            using var broker = new NotebookCopilotCredentials(settings, files, null!, new TestClock());
            Assert.Equal(new(false, null), settings.Describe(A));
            Assert.Equal(403, (await Assert.ThrowsAsync<DiaryFailure>(() => broker.Acquire(A, default, Live))).Status);
            Assert.Equal(0, files.Reads);
        }
    }

    [Fact]
    public async Task InstallationGrantSingleFlightRefreshCannotResurrectAnExpiredOrRejectedGrant()
    {
        var clock = new TestClock();
        using var rsa = RSA.Create(2048);
        using var http = new NotebookMintFixture(rsa, clock);
        var files = new NotebookSecretFixture { Key = rsa.ExportPkcs8PrivateKeyPem() };
        using var broker = new NotebookCopilotCredentials(Settings("organization", A + "," + B), files, http, clock);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        http.Hold = release.Task;
        var first = broker.Acquire(A, default, Live);
        await http.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        using var canceled = new CancellationTokenSource();
        var waiter = broker.Acquire(B, canceled.Token, Live);
        await canceled.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiter);
        var other = broker.Acquire(B, default, Live);
        release.SetResult();
        var grant = await first;
        Assert.Same(grant, await other);
        Assert.Equal("ghs_synthetic_install_1", grant.Token);
        clock.Advance(TimeSpan.FromMinutes(54));
        Assert.Same(grant, await broker.Acquire(B, default, Live));
        clock.Advance(TimeSpan.FromMinutes(1));
        http.Failure = "denied";
        Assert.Equal("copilot_notebook_unavailable", (await Assert.ThrowsAsync<DiaryFailure>(() => broker.Acquire(A, default, Live))).Code);
        http.Failure = null;
        var fresh = await broker.Acquire(B, default, Live);
        Assert.Equal("ghs_synthetic_install_3", fresh.Token);
        broker.Invalidate(grant);
        Assert.Same(fresh, await broker.Acquire(A, default, Live));
        broker.Invalidate(fresh);
        Assert.Equal("ghs_synthetic_install_4", (await broker.Acquire(A, default, Live)).Token);
        Assert.Equal(4, files.Reads);
        Assert.Equal(4, http.Calls);
    }

    [Theory]
    [InlineData("wrong_token")]
    [InlineData("write")]
    [InlineData("broad")]
    [InlineData("long")]
    [InlineData("expired")]
    public async Task ExchangeRejectsUnscopedOrInvalidInstallationResponses(string failure)
    {
        var clock = new TestClock();
        using var rsa = RSA.Create(2048);
        using var http = new NotebookMintFixture(rsa, clock) { Failure = failure };
        using var broker = new NotebookCopilotCredentials(Settings("organization", A),
            new NotebookSecretFixture { Key = rsa.ExportRSAPrivateKeyPem() }, http, clock);
        Assert.Equal(503, (await Assert.ThrowsAsync<DiaryFailure>(() => broker.Acquire(A, default, Live))).Status);
        http.Failure = null;
        Assert.Equal("ghs_synthetic_install_2", (await broker.Acquire(A, default, Live)).Token);
    }

    [Fact]
    public async Task CanceledMintPublishesNoGrantAndRevocationBeforeExchangeStopsEgress()
    {
        var clock = new TestClock();
        using var rsa = RSA.Create(2048);
        using var http = new NotebookMintFixture(rsa, clock) { Hold = Task.Delay(Timeout.InfiniteTimeSpan) };
        using var broker = new NotebookCopilotCredentials(Settings("organization", A),
            new NotebookSecretFixture { Key = rsa.ExportPkcs8PrivateKeyPem() }, http, clock);
        using var canceled = new CancellationTokenSource();
        var pending = broker.Acquire(A, canceled.Token, Live);
        await http.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await canceled.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
        http.Hold = null;
        var checkedSession = 0;
        var denied = await Assert.ThrowsAsync<DiaryFailure>(() => broker.Acquire(A, default, _ =>
            ++checkedSession == 3 ? throw new DiaryFailure(401, "authentication_required") : Task.CompletedTask));
        Assert.Equal(401, denied.Status);
        Assert.Equal(1, http.Calls);
        Assert.Equal("ghs_synthetic_install_2", (await broker.Acquire(A, default, Live)).Token);
    }

    [Fact]
    public void SeparateAccountsCannotExceedTheNotebookBudget()
    {
        var clock = new TestClock();
        using var broker = new NotebookCopilotCredentials(Settings("organization", $"{A},{B}"), new NotebookSecretFixture(), null!, clock);
        for (var i = 0; i < 30; i++) broker.Admit(i % 2 == 0 ? A : B);
        Assert.Equal(InferenceReason.Quota, Assert.Throws<InferenceFailure>(() => broker.Admit(B)).Reason);
        clock.Advance(TimeSpan.FromMinutes(1));
        broker.Admit(A);
    }

    private static NotebookCopilotSettings Settings(string mode, string? ids, string? field = null, string? value = null, string? audience = null)
    {
        var data = NotebookSecretFixture.Config(mode, ids, audience).ToDictionary(row => row.Item1, row => (string?)row.Item2);
        if (field is not null) data[NotebookSecretFixture.Prefix + field] = value;
        return new(new ConfigurationBuilder().AddInMemoryCollection(data).Build());
    }
}
