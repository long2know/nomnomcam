using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Identity;

internal interface INotebookSecretFiles
{
    Task<byte[]> Read(string path, CancellationToken ct);
}

internal sealed class NotebookSecretFiles : INotebookSecretFiles
{
    public async Task<byte[]> Read(string path, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!OperatingSystem.IsLinux() || path is not (NotebookCopilotSettings.TokenFile or NotebookCopilotSettings.KeyFile))
            throw NotebookCopilotCredentials.Unavailable();
        var info = new FileInfo(path);
        if (info.LinkTarget is not null || info.Directory?.LinkTarget is not null || info.Length is < 1 or > 16_384)
            throw NotebookCopilotCredentials.Unavailable();
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        return await ReadPrivate(stream, ct);
    }

    internal static async Task<byte[]> ReadPrivate(FileStream stream, CancellationToken ct)
    {
        if (!OperatingSystem.IsLinux() || File.GetUnixFileMode(stream.SafeFileHandle) != UnixFileMode.UserRead ||
            !stream.CanSeek || stream.Length is < 1 or > 16_384)
            throw NotebookCopilotCredentials.Unavailable();
        var bytes = new byte[stream.Length];
        try
        {
            await stream.ReadExactlyAsync(bytes, ct);
            if (stream.ReadByte() != -1) throw NotebookCopilotCredentials.Unavailable();
            return bytes;
        }
        catch
        {
            CryptographicOperations.ZeroMemory(bytes);
            throw;
        }
    }
}

// Neither the mounted secret nor an installation grant belongs to a diary account record.
// Only an expiring organization grant can be reused; SDK clients, policy results and prompts never are.
internal sealed class NotebookCopilotCredentials(NotebookCopilotSettings settings, INotebookSecretFiles files,
    IHttpClientFactory clients, TimeProvider clock) : IDisposable
{
    internal const string ClientName = "NotebookCopilotInstallation";
    internal sealed class Grant(string token, DateTimeOffset expires)
    {
        internal string Token { get; } = token;
        internal DateTimeOffset Expires { get; } = expires;
    }

    private readonly SemaphoreSlim minting = new(1, 1);
    private readonly object budget = new();
    private DateTimeOffset windowEnd;
    private int operations;
    private Grant? cached;

    internal void Admit(string owner)
    {
        settings.Require(owner);
        lock (budget)
        {
            var now = clock.GetUtcNow();
            if (now >= windowEnd) { windowEnd = now.AddMinutes(1); operations = 0; }
            if (operations >= 30)
                throw new Inference.InferenceFailure(Inference.InferenceReason.Quota);
            operations++;
        }
    }

    internal async Task<Grant> Acquire(string owner, CancellationToken ct, Func<CancellationToken, Task> checkSession)
    {
        settings.Require(owner);
        ct.ThrowIfCancellationRequested();
        await checkSession(ct);
        Admit(owner);
        try
        {
            if (settings.Mode == NotebookCopilotSettings.Personal)
            {
                var bytes = await files.Read(NotebookCopilotSettings.TokenFile, ct);
                try
                {
                    var token = Encoding.ASCII.GetString(bytes).TrimEnd('\r', '\n');
                    return ValidToken(token, "github_pat_") ? new(token, DateTimeOffset.MaxValue) : throw Unavailable();
                }
                finally { CryptographicOperations.ZeroMemory(bytes); }
            }

            await minting.WaitAsync(ct);
            try
            {
                if (Volatile.Read(ref cached) is { } grant && grant.Expires > clock.GetUtcNow().AddMinutes(5))
                    return grant;
                Interlocked.Exchange(ref cached, null);
                await checkSession(ct);
                var minted = await Mint(checkSession, ct);
                ct.ThrowIfCancellationRequested();
                Volatile.Write(ref cached, minted);
                return minted;
            }
            finally { minting.Release(); }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or CryptographicException or ArgumentException
            or FormatException or InvalidOperationException or HttpRequestException or JsonException or OperationCanceledException)
        {
            throw Unavailable();
        }
    }

    internal void Invalidate(Grant grant) => Interlocked.CompareExchange(ref cached, null, grant);

    internal void RequireCurrent(Grant grant)
    {
        if (grant.Expires <= clock.GetUtcNow() || settings.Mode == NotebookCopilotSettings.Organization &&
            !ReferenceEquals(Volatile.Read(ref cached), grant))
            throw Unavailable();
    }

    private async Task<Grant> Mint(Func<CancellationToken, Task> checkSession, CancellationToken ct)
    {
        var key = await files.Read(NotebookCopilotSettings.KeyFile, ct);
        string jwt;
        try
        {
            var pem = Encoding.ASCII.GetChars(key);
            try
            {
                using var rsa = RSA.Create();
                rsa.ImportFromPem(pem);
                if (rsa.KeySize is < 2048 or > 8192) throw Unavailable();
                var now = clock.GetUtcNow();
                var payload = JsonSerializer.SerializeToUtf8Bytes(new { iss = settings.AppId,
                    iat = now.AddMinutes(-1).ToUnixTimeSeconds(), exp = now.AddMinutes(8).ToUnixTimeSeconds() });
                var signed = WebEncoders.Base64UrlEncode("""{"alg":"RS256","typ":"JWT"}"""u8) + "." +
                    WebEncoders.Base64UrlEncode(payload);
                jwt = signed + "." + WebEncoders.Base64UrlEncode(rsa.SignData(Encoding.ASCII.GetBytes(signed),
                    HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
            }
            finally { Array.Clear(pem); }
        }
        finally { CryptographicOperations.ZeroMemory(key); }

        using var request = new HttpRequestMessage(HttpMethod.Post,
            $"https://api.github.com/app/installations/{settings.InstallationId}/access_tokens");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", jwt);
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        request.Headers.Add("X-GitHub-Api-Version", "2026-03-10");
        request.Content = new StringContent("""{"permissions":{"organization_copilot_requests":"read"}}""",
            Encoding.UTF8, "application/json");
        await checkSession(ct);
        using var client = clients.CreateClient(ClientName);
        using var response = await client.SendAsync(request, ct);
        if (response.StatusCode != HttpStatusCode.Created) throw Unavailable();
        using var json = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(ct),
            new JsonDocumentOptions { MaxDepth = 16, AllowDuplicateProperties = false });
        var root = json.RootElement;
        var received = clock.GetUtcNow();
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("permissions", out var permissions) ||
            permissions.ValueKind != JsonValueKind.Object || permissions.EnumerateObject().Count() != 1 ||
            !permissions.TryGetProperty("organization_copilot_requests", out var permission) || permission.GetString() != "read" ||
            !root.TryGetProperty("expires_at", out var expiration) || !expiration.TryGetDateTimeOffset(out var expires) ||
            expires <= received.AddMinutes(5) || expires > received.AddMinutes(61) ||
            !root.TryGetProperty("token", out var token) || token.GetString() is not { } value || !ValidToken(value, "ghs_"))
            throw Unavailable();
        return new(value, expires > received.AddHours(1) ? received.AddHours(1) : expires);
    }

    private static bool ValidToken(string value, string prefix) => value.Length > prefix.Length && value.Length <= 8192 &&
        GitHubDeviceClient.IsToken(value, prefix);

    internal static DiaryFailure Unavailable() => new(503, "copilot_notebook_unavailable",
        "Notebook Copilot credentials or policy could not be verified. No other connection was used.");

    public void Dispose() => minting.Dispose();
}
