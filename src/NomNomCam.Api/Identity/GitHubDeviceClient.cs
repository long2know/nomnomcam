using System.Diagnostics.CodeAnalysis;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace NomNomCam.Api.Identity;

internal sealed class GitHubDeviceClient(IHttpClientFactory factory, TimeProvider time)
{
    internal const string Name = "NomNomCam.GitHubDevice";
    internal const string VerificationUri = "https://github.com/login/device";
    internal const int TimeoutSeconds = 10;
    internal const int MaxDeviceSeconds = 900;
    private static readonly Uri DeviceEndpoint = new("https://github.com/login/device/code");
    private static readonly Uri TokenEndpoint = new("https://github.com/login/oauth/access_token");
    private static readonly Uri UserEndpoint = new("https://api.github.com/user");

    internal async Task<GitHubDeviceGrant?> StartAsync(string clientId, CancellationToken ct)
    {
        var (body, state, _) = await SendFormAsync(DeviceEndpoint, ct, ("client_id", clientId), ("scope", "offline_access"));
        if (state != GitHubGrantState.Authorized || body is not { } json || json.TryGetProperty("error", out _) ||
            Text(json, "verification_uri") != VerificationUri ||
            Text(json, "device_code") is not { Length: 40 } device || !device.All(char.IsAsciiLetterOrDigit) ||
            Text(json, "user_code") is not { Length: 9 } code || !IsHumanCode(code) ||
            !Seconds(json, "expires_in", MaxDeviceSeconds, out var expires) ||
            !Seconds(json, "interval", MaxDeviceSeconds, out var interval))
        {
            return null;
        }

        return new GitHubDeviceGrant(device, code, expires, interval);
    }

    internal Task<GitHubTokenResult> PollAsync(string clientId, string device, CancellationToken ct) =>
        GrantAsync(ct, ("client_id", clientId), ("device_code", device),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"));

    internal Task<GitHubTokenResult> RefreshAsync(string clientId, string refreshToken, CancellationToken ct) =>
        GrantAsync(ct, ("client_id", clientId), ("grant_type", "refresh_token"), ("refresh_token", refreshToken));

    internal async Task<GitHubGrantState> VerifyAsync(string accessToken, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, UserEndpoint);
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        request.Headers.Add("X-GitHub-Api-Version", "2026-03-10");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        try
        {
            using var client = factory.CreateClient(Name);
            // Only the authentication status is needed; do not read or store the user's profile.
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            return response.StatusCode switch
            {
                HttpStatusCode.OK => GitHubGrantState.Authorized,
                HttpStatusCode.Unauthorized => GitHubGrantState.Invalid,
                HttpStatusCode.Forbidden or HttpStatusCode.NotFound when NeedsSso(response) => GitHubGrantState.Sso,
                _ => GitHubGrantState.Unavailable
            };
        }
        catch (Exception exception) when (IsTransportFailure(exception, ct))
        {
            return GitHubGrantState.Unavailable;
        }
    }

    internal static bool IsHumanCode(string code) =>
        code.Length == 9 && code[4] == '-' && code.Where((_, index) => index != 4).All(
            character => char.IsAsciiLetterUpper(character) || char.IsAsciiDigit(character));

    internal static bool IsAccessToken([NotNullWhen(true)] string? token) =>
        token is not null && IsToken(token, "ghu_");

    private async Task<GitHubTokenResult> GrantAsync(CancellationToken ct, params (string Name, string Value)[] form)
    {
        var (body, rejected, retrySeconds) = await SendFormAsync(TokenEndpoint, ct, form);
        if (body is not { } json)
            return new(rejected, RetrySeconds: retrySeconds);

        if (json.TryGetProperty("error", out _))
        {
            return Text(json, "error") switch
            {
                "authorization_pending" => new(GitHubGrantState.Pending),
                "slow_down" => new(GitHubGrantState.SlowDown, RetrySeconds: Seconds(json, "interval",
                    int.MaxValue, out var interval) ? interval : 0),
                "access_denied" => new(GitHubGrantState.Denied),
                "expired_token" or "token_expired" => new(GitHubGrantState.Expired),
                "bad_refresh_token" or "invalid_grant" or "incorrect_device_code" => new(GitHubGrantState.Invalid),
                "incorrect_client_credentials" or "device_flow_disabled" or "unsupported_grant_type" =>
                    new(GitHubGrantState.InvalidResponse),
                _ => new(GitHubGrantState.Unavailable)
            };
        }

        var access = Text(json, "access_token");
        if (rejected != GitHubGrantState.Authorized ||
            !string.Equals(Text(json, "token_type"), "bearer", StringComparison.OrdinalIgnoreCase) ||
            !IsAccessToken(access) ||
            Text(json, "refresh_token") is not { } refresh || !IsToken(refresh, "ghr_") ||
            !Seconds(json, "expires_in", 28_800, out var accessSeconds) ||
            !Seconds(json, "refresh_token_expires_in", 15_897_600, out var refreshSeconds))
        {
            return new(GitHubGrantState.InvalidResponse);
        }

        return new(GitHubGrantState.Authorized, new GitHubTokens(access, refresh, accessSeconds, refreshSeconds));
    }

    private async Task<(JsonElement? Body, GitHubGrantState State, int RetrySeconds)> SendFormAsync(
        Uri endpoint, CancellationToken ct, params (string Name, string Value)[] form)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
            Content = new FormUrlEncodedContent(form.Select(field => new KeyValuePair<string, string>(field.Name, field.Value)))
        };
        request.Headers.Accept.ParseAdd("application/json");
        try
        {
            using var client = factory.CreateClient(Name);
            using var response = await client.SendAsync(request, ct);
            if (response.StatusCode is (HttpStatusCode.Forbidden or HttpStatusCode.NotFound) && NeedsSso(response))
                return (null, GitHubGrantState.Sso, 0);
            if (response.StatusCode is not (HttpStatusCode.OK or HttpStatusCode.BadRequest or HttpStatusCode.Unauthorized))
            {
                var retry = response.Headers.RetryAfter?.Delta ??
                    response.Headers.RetryAfter?.Date - time.GetUtcNow() ?? TimeSpan.Zero;
                return (null, GitHubGrantState.Unavailable,
                    (int)Math.Clamp(Math.Ceiling(retry.TotalSeconds), 0, MaxDeviceSeconds));
            }

            if (!string.Equals(response.Content.Headers.ContentType?.MediaType, "application/json", StringComparison.OrdinalIgnoreCase))
                return (null, GitHubGrantState.InvalidResponse, 0);
            using var body = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(ct),
                new JsonDocumentOptions { MaxDepth = 8 });
            var json = body.RootElement;
            if (json.ValueKind != JsonValueKind.Object || !UniqueProperties(json))
                return (null, GitHubGrantState.InvalidResponse, 0);
            return (json.Clone(), response.IsSuccessStatusCode ? GitHubGrantState.Authorized :
                GitHubGrantState.Unavailable, 0);
        }
        catch (JsonException)
        {
            return (null, GitHubGrantState.InvalidResponse, 0);
        }
        catch (Exception exception) when (IsTransportFailure(exception, ct))
        {
            return (null, GitHubGrantState.Unavailable, 0);
        }
    }

    private static bool IsTransportFailure(Exception exception, CancellationToken ct) =>
        exception is HttpRequestException or IOException || (exception is OperationCanceledException && !ct.IsCancellationRequested);

    private static bool NeedsSso(HttpResponseMessage response) =>
        response.Headers.TryGetValues("X-GitHub-SSO", out var values) &&
        values.Any(value => value.StartsWith("required", StringComparison.OrdinalIgnoreCase));

    private static bool UniqueProperties(JsonElement json)
    {
        var names = new HashSet<string>(StringComparer.Ordinal);
        return json.EnumerateObject().All(property => names.Add(property.Name));
    }

    internal static bool IsToken(string value, string prefix)
    {
        if (!value.StartsWith(prefix, StringComparison.Ordinal))
            return false;

        // Check RFC 6750 bearer syntax without interpreting or normalizing the opaque token.
        var suffix = value.AsSpan(prefix.Length).TrimEnd('=');
        foreach (var character in suffix)
        {
            if (!char.IsAsciiLetterOrDigit(character) && character is not ('-' or '.' or '_' or '~' or '+' or '/'))
                return false;
        }
        return !suffix.IsEmpty;
    }

    private static string? Text(JsonElement json, string name) =>
        json.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static bool Seconds(JsonElement json, string name, int maximum, out int result)
    {
        result = 0;
        return json.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number &&
            value.TryGetInt32(out result) && result > 0 && result <= maximum;
    }
}

internal enum GitHubGrantState { Authorized, Pending, SlowDown, Denied, Expired, Invalid, Sso, InvalidResponse, Unavailable }
internal sealed record GitHubDeviceGrant(string DeviceCode, string UserCode, int ExpiresIn, int Interval);
internal sealed record GitHubTokens(string Access, string Refresh, int AccessSeconds, int RefreshSeconds);
internal readonly record struct GitHubTokenResult(GitHubGrantState State, GitHubTokens? Tokens = null, int RetrySeconds = 0);
