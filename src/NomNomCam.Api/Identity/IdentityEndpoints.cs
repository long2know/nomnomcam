using System.Collections.Frozen;
using System.Globalization;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Net.Http.Headers;

namespace NomNomCam.Api.Identity;

internal static class IdentityEndpoints
{
    private const int MaxBodyBytes = 4096;
    private static readonly JsonSerializerOptions BodyJson = new(JsonSerializerDefaults.Web)
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };
    private static readonly FrozenSet<string> DiaryTimeZones = TimeZoneInfo.GetSystemTimeZones()
        .Select(zone => zone.HasIanaId ? zone.Id :
            TimeZoneInfo.TryConvertWindowsIdToIanaId(zone.Id, out var iana) ? iana : null)
        .OfType<string>()
        .Append(IdentityFlow.DefaultZone)
        .Append("UTC")
        .ToFrozenSet(StringComparer.Ordinal);

    internal static void MapIdentity(this IEndpointRouteBuilder endpoints)
    {
        var auth = endpoints.MapGroup("/api/v1/auth");
        auth.MapGet("/session", Bootstrap);
        auth.MapPost("/code", IssueCodeAsync);
        auth.MapPost("/verify", VerifyAsync);
        auth.MapPost("/sign-out", SignOutAsync).RequireAuthorization();

        var account = endpoints.MapGroup("/api/v1/account").RequireAuthorization();
        account.MapPatch("/preferences", PreferencesAsync);
        account.MapDelete("", DeleteAccountAsync);
        account.MapCopilot();
    }

    private static IResult Bootstrap(HttpContext context, IdentityCookies cookies, IAntiforgery antiforgery, IdentityFlow flow)
    {
        if (!cookies.CanUse(context.Request))
            return Results.Json(new AuthSessionV1(false, false, null, null));

        var available = flow.CanIssue(context.Request, ChallengePurpose.SignIn);
        if (available && cookies.Browser(context.Request) is null)
            cookies.RememberBrowser(context, IdentitySecrets.NewToken());
        var tokens = antiforgery.GetAndStoreTokens(context);
        return Results.Json(new AuthSessionV1(context.User.Identity?.IsAuthenticated == true, available,
            tokens.RequestToken, context.User.FindFirstValue(IdentityClaims.TimeZone)));
    }

    private static async Task<IResult> IssueCodeAsync(HttpContext context, IdentityFlow flow, IdentityCookies cookies)
    {
        var (input, failure) = await ReadBodyAsync<CodeRequestV1>(context);
        if (failure is not null)
            return failure;
        var purpose = input!.Purpose switch
        {
            null or "sign_in" => ChallengePurpose.SignIn,
            "delete_account" => ChallengePurpose.DeleteAccount,
            _ => (ChallengePurpose?)null
        };
        var address = NormalizeAddress(input.Email);
        if (address is null || purpose is null)
            return ApiProblems.Create(context, StatusCodes.Status400BadRequest);
        var session = context.User.FindFirstValue(IdentityClaims.SessionId);
        if (purpose is ChallengePurpose.DeleteAccount && session is null)
            return Error(context, IdentityError.AuthenticationRequired);
        if (!flow.CanIssue(context.Request, purpose.Value))
            return Error(context, IdentityError.Unavailable);
        if (cookies.Browser(context.Request) is not { } browser)
            return ApiProblems.Create(context, StatusCodes.Status400BadRequest, "bootstrap_required");

        var result = await flow.IssueAsync(context.Request, address, browser, purpose.Value, session,
            context.RequestAborted);
        if (result.Error is not IdentityError.None)
        {
            if (result.Error is IdentityError.RateLimited)
                context.Response.Headers[HeaderNames.RetryAfter] = result.RetryAfterSeconds.ToString(CultureInfo.InvariantCulture);
            return Error(context, result.Error);
        }

        return Results.Json(new AuthChallengeV1(result.ChallengeId!, "requested", IdentityFlow.LifetimeSeconds),
            statusCode: StatusCodes.Status202Accepted);
    }

    private static async Task<IResult> VerifyAsync(HttpContext context, IdentityFlow flow, IdentityCookies cookies)
    {
        var (input, failure) = await ReadVerificationAsync(context);
        if (failure is not null)
            return failure;
        if (!flow.CanVerifySignIn)
            return Error(context, IdentityError.Unavailable);
        if (cookies.Browser(context.Request) is not { } browser ||
            await flow.VerifyAsync(input!.ChallengeId!, input.Code!, browser, context.User.FindFirstValue(IdentityClaims.SessionId),
                context.RequestAborted) is not { } result)
        {
            return Error(context, IdentityError.InvalidChallenge);
        }

        cookies.RememberSession(context, result.Token);
        cookies.RememberBrowser(context, browser);
        return Results.Json(new AuthVerificationV1("verified", result.TimeZone));
    }

    private static async Task<IResult> SignOutAsync(HttpContext context, IdentityFlow flow, IdentityCookies cookies)
    {
        await flow.SignOutAsync(context.User.FindFirstValue(IdentityClaims.SessionId)!, context.RequestAborted);
        cookies.ForgetSession(context);
        return Results.NoContent();
    }

    private static async Task<IResult> PreferencesAsync(HttpContext context, IdentityFlow flow)
    {
        var (input, failure) = await ReadBodyAsync<AccountPreferencesV1>(context);
        if (failure is not null)
            return failure;
        if (input!.TimeZone is not { Length: > 0 and <= 128 } zone || !DiaryTimeZones.Contains(zone) ||
            !TimeZoneInfo.TryFindSystemTimeZoneById(zone, out _))
        {
            return ApiProblems.Create(context, StatusCodes.Status400BadRequest, "invalid_time_zone");
        }

        return await flow.SetTimeZoneAsync(context.User.FindFirstValue(ClaimTypes.NameIdentifier)!,
            context.User.FindFirstValue(IdentityClaims.SessionId)!, zone, context.RequestAborted)
            ? Results.Json(new AccountPreferencesV1(zone))
            : Error(context, IdentityError.AuthenticationRequired);
    }

    private static async Task<IResult> DeleteAccountAsync(HttpContext context, IdentityFlow flow, IdentityCookies cookies)
    {
        var (input, failure) = await ReadVerificationAsync(context);
        if (failure is not null)
            return failure;
        if (cookies.Browser(context.Request) is not { } browser)
            return Error(context, IdentityError.AuthenticationRequired);

        var result = await flow.DeleteAsync(context.User.FindFirstValue(ClaimTypes.NameIdentifier)!,
            context.User.FindFirstValue(IdentityClaims.SessionId)!, browser, input!.ChallengeId!, input.Code!, context.RequestAborted);
        if (result is not IdentityError.None)
            return Error(context, result);

        cookies.ForgetSession(context);
        return Results.NoContent();
    }

    private static async Task<(CodeVerificationV1? Value, IResult? Error)> ReadVerificationAsync(HttpContext context)
    {
        var (input, failure) = await ReadBodyAsync<CodeVerificationV1>(context);
        if (failure is not null)
            return (null, failure);
        if (input!.ChallengeId is not { Length: 36 } id || !Guid.TryParseExact(id, "D", out var guid) ||
            guid.ToString("D") != id || input.Code is not { Length: 6 } code || !code.All(char.IsAsciiDigit))
        {
            return (null, ApiProblems.Create(context, StatusCodes.Status400BadRequest));
        }

        return (input, null);
    }

    private static async Task<(T? Value, IResult? Error)> ReadBodyAsync<T>(HttpContext context) where T : class
    {
        var request = context.Request;
        if (!request.HasJsonContentType())
            return (null, ApiProblems.Create(context, StatusCodes.Status415UnsupportedMediaType));
        if (request.ContentLength > MaxBodyBytes)
            return (null, ApiProblems.Create(context, StatusCodes.Status413PayloadTooLarge));
        if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } body)
            body.MaxRequestBodySize = MaxBodyBytes;
        try
        {
            if (await request.ReadFromJsonAsync<T>(BodyJson, context.RequestAborted) is { } input)
                return (input, null);
        }
        catch (BadHttpRequestException exception)
        {
            return (null, ApiProblems.Create(context, exception.StatusCode));
        }
        catch (Exception exception) when (exception is JsonException or InvalidOperationException)
        {
        }

        return (null, ApiProblems.Create(context, StatusCodes.Status400BadRequest));
    }

    private static string? NormalizeAddress(string? input)
    {
        if (input is not { Length: > 0 and <= 320 })
            return null;
        input = input.Trim();
        var at = input.IndexOf('@');
        if (at is < 1 or > 64 || at != input.LastIndexOf('@'))
            return null;

        var local = input[..at];
        if (local.StartsWith('.') || local.EndsWith('.') || local.Contains("..", StringComparison.Ordinal) ||
            !local.All(character => char.IsAsciiLetterOrDigit(character) || ".!#$%&'*+-/=?^_`{|}~".Contains(character)))
        {
            return null;
        }

        try
        {
            var domain = new IdnMapping { UseStd3AsciiRules = true }.GetAscii(input[(at + 1)..]);
            if (domain.Contains('.') && !domain.EndsWith('.') && local.Length + domain.Length + 1 <= 254)
                return $"{local.ToLowerInvariant()}@{domain.ToLowerInvariant()}";
        }
        catch (ArgumentException)
        {
        }

        return null;
    }

    private static IResult Error(HttpContext context, IdentityError error) => error switch
    {
        IdentityError.AuthenticationRequired => ApiProblems.Create(context, StatusCodes.Status401Unauthorized),
        IdentityError.InvalidChallenge => ApiProblems.Create(context, StatusCodes.Status400BadRequest, "invalid_challenge"),
        IdentityError.RateLimited => ApiProblems.Create(context, StatusCodes.Status429TooManyRequests),
        IdentityError.Unavailable => ApiProblems.Create(context, StatusCodes.Status503ServiceUnavailable, "auth_unavailable"),
        _ => throw new ArgumentOutOfRangeException(nameof(error))
    };

    private sealed record AuthSessionV1(bool Authenticated, bool Available, string? CsrfToken, string? TimeZone);
    private sealed record AuthChallengeV1(string ChallengeId, string Status, int ExpiresInSeconds);
    private sealed record AuthVerificationV1(string Status, string TimeZone);
    private sealed record CodeRequestV1(string? Email, string? Purpose);
    private sealed record CodeVerificationV1(string? ChallengeId, string? Code);
    private sealed record AccountPreferencesV1(string? TimeZone);
}
