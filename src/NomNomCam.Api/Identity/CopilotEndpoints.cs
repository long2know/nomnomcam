using System.Globalization;
using System.Security.Claims;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Net.Http.Headers;
using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Identity;

internal static class CopilotEndpoints
{
    internal static void AddCopilotAuthorization(this IServiceCollection services)
    {
        services.AddHttpContextAccessor();
        services.AddSingleton<CopilotSettings>();
        services.AddSingleton<NotebookCopilotSettings>();
        services.AddSingleton<INotebookSecretFiles, NotebookSecretFiles>();
        services.AddSingleton<NotebookCopilotCredentials>();
        services.AddSingleton<GitHubDeviceClient>();
        services.AddSingleton<CopilotRequestLimits>();
        services.AddScoped<CopilotAuthorization>();
        services.AddScoped<ICopilotCredentials>(provider => provider.GetRequiredService<CopilotAuthorization>());
        foreach (var name in new[] { GitHubDeviceClient.Name, NotebookCopilotCredentials.ClientName })
        {
            services.AddHttpClient(name, client =>
            {
                client.Timeout = TimeSpan.FromSeconds(GitHubDeviceClient.TimeoutSeconds);
                client.MaxResponseContentBufferSize = 16 * 1024;
                client.DefaultRequestHeaders.UserAgent.ParseAdd("NomNomCam");
            }).ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
            {
                AllowAutoRedirect = false,
                UseCookies = false,
                UseProxy = false,
                ActivityHeadersPropagator = null
            }).RemoveAllLoggers();
        }
    }

    internal static void MapCopilot(this RouteGroupBuilder account)
    {
        var routes = account.MapGroup("/copilot");
        routes.AddEndpointFilter((invocation, next) =>
        {
            var context = invocation.HttpContext;
            if (context.Request.QueryString.HasValue || context.Features.Get<IHttpRequestBodyDetectionFeature>()?.CanHaveBody == true ||
                context.Request.Headers.ContainsKey(Inference.InferenceSelection.SourceHeader))
                return ValueTask.FromResult<object?>(ApiProblems.Create(context, 400, "invalid_request"));
            return next(invocation);
        });
        routes.MapGet("", (HttpContext context, CopilotAuthorization connector, NotebookCopilotSettings notebook) =>
            Status(context, async (owner, session, ct) =>
                (await connector.StatusAsync(owner, session, ct)) with { AccountId = owner, Notebook = notebook.Describe(owner) }));
        routes.MapPost("/connect", (HttpContext context, CopilotAuthorization connector, CopilotSettings settings,
            IdentityCookies cookies, IdentitySecrets secrets, CopilotRequestLimits limits) =>
            settings.ClientId is not null &&
            limits.Connect(Owner(context), secrets.BrowserDigest(cookies.Browser(context.Request)!),
                secrets.NetworkDigest(context.Connection.RemoteIpAddress)) is { } retry
                ? Task.FromResult(RateLimited(context, retry))
                : Status(context, connector.ConnectAsync));
        routes.MapPost("/poll", (HttpContext context, CopilotAuthorization connector, CopilotSettings settings,
            CopilotRequestLimits limits) => settings.ClientId is not null && limits.Poll(Owner(context)) is { } retry
                ? Task.FromResult(RateLimited(context, retry))
                : Status(context, connector.PollAsync));
        routes.MapDelete("/challenge", (HttpContext context, CopilotAuthorization connector) =>
            Clear(context, connector, disconnect: false));
        routes.MapDelete("", (HttpContext context, CopilotAuthorization connector) =>
            Clear(context, connector, disconnect: true));
    }

    private static async Task<IResult> Status(HttpContext context,
        Func<string, string, CancellationToken, Task<CopilotStatusV1>> operation)
    {
        try { return Results.Json(await operation(Owner(context), Session(context), context.RequestAborted)); }
        catch (DiaryFailure failure) { return ApiProblems.Create(context, failure.Status, failure.Code); }
    }

    private static async Task<IResult> Clear(HttpContext context, CopilotAuthorization connector, bool disconnect)
    {
        try
        {
            await connector.ClearAsync(Owner(context), Session(context), disconnect, context.RequestAborted);
            return Results.NoContent();
        }
        catch (DiaryFailure failure) { return ApiProblems.Create(context, failure.Status, failure.Code); }
    }

    private static IResult RateLimited(HttpContext context, int retry)
    {
        context.Response.Headers[HeaderNames.RetryAfter] = retry.ToString(CultureInfo.InvariantCulture);
        return ApiProblems.Create(context, StatusCodes.Status429TooManyRequests);
    }

    private static string Owner(HttpContext context) => context.User.FindFirstValue(ClaimTypes.NameIdentifier)!;
    private static string Session(HttpContext context) => context.User.FindFirstValue(IdentityClaims.SessionId)!;
}

internal sealed class CopilotRequestLimits : IDisposable
{
    private readonly PartitionedRateLimiter<(string Key, int Limit, int Seconds)> limiter =
        PartitionedRateLimiter.Create<(string Key, int Limit, int Seconds), string>(scope =>
            RateLimitPartition.GetFixedWindowLimiter(scope.Key, _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = scope.Limit, Window = TimeSpan.FromSeconds(scope.Seconds), QueueLimit = 0
            }));

    internal int? Connect(string owner, string browser, string network) =>
        Acquire($"start-owner:{owner}", 4, 300) ??
        Acquire($"start-browser:{browser}", 6, 300) ??
        Acquire($"start-network:{network}", 30, 300);

    internal int? Poll(string owner) => Acquire($"poll-owner:{owner}", 36, 60);

    private int? Acquire(string key, int limit, int seconds)
    {
        using var lease = limiter.AttemptAcquire((key, limit, seconds));
        return lease.IsAcquired ? null : lease.TryGetMetadata(MetadataName.RetryAfter, out var retry)
            ? Math.Max(1, (int)Math.Ceiling(retry.TotalSeconds)) : seconds;
    }

    public void Dispose() => limiter.Dispose();
}
