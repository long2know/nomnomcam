using System.Security.Claims;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Identity;

namespace NomNomCam.Api.Inference;

internal static partial class InferenceEndpoints
{
    private sealed record PublicFoodQuery(string PublicQuery, bool Confirmed);
    private sealed record PublicFoodReview(string ReviewTicket, string Model, bool Confirmed);
    private sealed record FoodResearchCapability(bool ReferenceAvailable, bool WebSearchAvailable, string Reason);

    private static void AddFoodResearch(IServiceCollection services)
    {
        services.AddSingleton<FoodResearchSource>();
        services.AddSingleton<FoodResearchReview>();
        services.AddHttpClient(FoodResearchSource.ClientName, client =>
        {
            client.Timeout = Timeout.InfiniteTimeSpan; // Both calls and body reads share one endpoint deadline.
            client.DefaultRequestHeaders.UserAgent.ParseAdd("NomNomCam");
            client.DefaultRequestHeaders.Accept.ParseAdd("application/json");
        }).ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
        {
            AllowAutoRedirect = false, UseCookies = false, UseProxy = false, ActivityHeadersPropagator = null
        }).RemoveAllLoggers();
    }

    private static void MapFoodResearch(RouteGroupBuilder api)
    {
        var routes = api.MapGroup("/food-research/copilot");
        routes.MapGet("", (HttpContext http, FoodResearchSource source, CopilotSettings settings, CopilotAuthorization auth) =>
            DiaryEndpoints.Handle(http, async (owner, ct) =>
            {
                RejectResearchOverrides(http);
                var reason = !source.Configured || settings.ClientId is null ? "disabled" :
                    await IsConnected(http, owner, auth, ct) ? "ready" : "not_connected";
                // CLI built-in tools are not an app API. No approved public-web MCP tool or schema is documented.
                return Results.Ok(new FoodResearchCapability(reason == "ready", false, reason));
            }));
        routes.MapPost("/references", (HttpContext http, FoodResearchSource source, FoodResearchReview review,
            CopilotAuthorization auth, CopilotInference copilot, InferenceAdmission admission) =>
            ResearchAction(http, admission, source, copilot, TimeSpan.FromSeconds(12), async (owner, ct) =>
            {
                var input = await ReadBoundedJson<PublicFoodQuery>(http.Request, 512, ct, "research");
                if (!input.Confirmed || !FoodResearchReview.ValidQuery(input.PublicQuery)) throw InvalidResearch();
                if (!await IsConnected(http, owner, auth, ct)) throw CopilotInference.NotConnected();
                var references = await source.Find(input.PublicQuery, ct);
                return Results.Ok(new { references, reviewTicket = references.Length == 0 ? null :
                    review.Issue(owner, Session(http), input.PublicQuery, references) });
            }));
        routes.MapPost("/compare", (HttpContext http, FoodResearchSource source, FoodResearchReview review,
            CopilotInference copilot, InferenceAdmission admission) =>
            ResearchAction(http, admission, source, copilot, TimeSpan.FromSeconds(45), async (owner, ct) =>
            {
                var input = await ReadBoundedJson<PublicFoodReview>(http.Request, 10 * 1024, ct, "research");
                if (!input.Confirmed || !InferenceSelection.ValidModelId(input.Model)) throw InvalidResearch();
                var material = review.Verify(owner, Session(http), input.ReviewTicket);
                await using var hosted = await copilot.Open(http.RequestServices, owner, ct);
                var output = await hosted.Complete(new(input.Model, null), FoodResearchReview.Prompt(material), ct);
                return Results.Ok(FoodResearchReview.Read(output, material));
            }));
    }

    private static Task<IResult> ResearchAction(HttpContext http, InferenceAdmission admission, FoodResearchSource source,
        CopilotInference copilot, TimeSpan timeout, Func<string, CancellationToken, Task<IResult>> action) =>
        DiaryEndpoints.Handle(http, async (owner, disconnected) =>
        {
            RejectResearchOverrides(http);
            if (!source.Configured) throw FoodResearchSource.Unavailable();
            copilot.RequireConfigured();
            using var deadline = Deadline(disconnected, timeout);
            try
            {
                using var lease = await admission.EnterResearch(owner, deadline.Token);
                var result = await action(owner, deadline.Token);
                deadline.Token.ThrowIfCancellationRequested();
                return result;
            }
            catch (InferenceFailure error) { throw Problem(http, error.Reason, hosted: true); }
            catch (OperationCanceledException) when (!disconnected.IsCancellationRequested)
            {
                throw new DiaryFailure(504, "food_research_timeout", "Public food research timed out. Nothing was retried.");
            }
        });

    private static async Task<bool> IsConnected(HttpContext http, string owner, CopilotAuthorization auth, CancellationToken ct) =>
        (await auth.StatusAsync(owner, Session(http), ct)).Status == "connected";
    private static string Session(HttpContext http) => http.User.FindFirstValue(IdentityClaims.SessionId) ?? throw CopilotInference.NotConnected();
    private static DiaryFailure InvalidResearch() => new(400, "invalid_food_research",
        "Confirm a short public food name or the reviewed reference list and exact model.");
    private static void RejectResearchOverrides(HttpContext http)
    {
        RejectQuery(http);
        if (InferenceSelection.Read(http.Request.Headers) is not null) throw InvalidResearch();
    }
}
