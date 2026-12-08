using NomNomCam.Api.Diary;
using NomNomCam.Api.Identity;

namespace NomNomCam.Api.Inference;

internal sealed record CopilotModelInfo(string Id, string Name, bool SupportsVision, bool SupportsCompletion,
    string[] ReasoningEfforts);
internal sealed record CopilotModelCatalog(CopilotModelInfo[] Models);
internal sealed record CopilotModel(CopilotModelInfo Info, long MaxJpegBytes);

internal interface ICopilotSdk
{
    Task<ICopilotSdkClient> Open(string clientId, string accessToken, CancellationToken cancellation);
}

internal interface ICopilotSdkClient : IAsyncDisposable
{
    Task<IReadOnlyList<CopilotModel>> ListModels(CancellationToken cancellation);
    Task<string> Complete(InferenceSelection selection, InferencePrompt prompt, CancellationToken cancellation);
}

internal sealed class CopilotInference(IConfiguration configuration, ICopilotSdk sdk)
{
    internal static readonly TimeSpan CatalogTimeout = TimeSpan.FromSeconds(10);
    private const int MaxModels = 100;

    internal void RequireConfigured() => _ = ClientId();

    private string ClientId()
    {
        var optIn = configuration["NomNomCam:Copilot:Enabled"];
        var clientId = configuration["NomNomCam:Copilot:ClientId"];
        if (!bool.TryParse(optIn, out var enabled) || !enabled ||
            clientId is not { Length: > 0 and <= 120 } ||
            !clientId.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))
            throw Unavailable();
        return clientId;
    }

    internal async Task<CopilotRequest> Open(IServiceProvider services, string owner, CancellationToken cancellation)
    {
        var clientId = ClientId();
        var credentials = services.GetService<ICopilotCredentials>() ?? throw NotConnected();
        var token = await credentials.RequireAccessTokenAsync(owner, cancellation);
        if (token is not { Length: > 4 and <= 512 } ||
            !(token.StartsWith("ghu_", StringComparison.Ordinal) || token.StartsWith("gho_", StringComparison.Ordinal)) ||
            !token.All(c => char.IsAsciiLetterOrDigit(c) || c == '_'))
            throw NotConnected();
        cancellation.ThrowIfCancellationRequested();
        var client = await sdk.Open(clientId, token, cancellation);
        try
        {
            var models = (await client.ListModels(cancellation))
                .Where(model => model.Info.SupportsCompletion && InferenceSelection.ValidModelId(model.Info.Id))
                .GroupBy(model => model.Info.Id, StringComparer.Ordinal)
                .Where(group => group.Count() == 1)
                .Select(group => group.Single())
                .OrderBy(model => model.Info.Id, StringComparer.Ordinal).Take(MaxModels)
                .ToDictionary(model => model.Info.Id, StringComparer.Ordinal);
            return new(client, models);
        }
        catch
        {
            await client.DisposeAsync();
            throw;
        }
    }

    internal static DiaryFailure Unavailable() => new(503, "copilot_unavailable",
        "GitHub Copilot is unavailable. Try again later, choose local inference, or keep editing manually.");

    internal static DiaryFailure NotConnected() => new(409, "copilot_not_connected",
        "Connect or reconnect GitHub Copilot in Account before using it.");

    internal static bool NeedsVision(InferenceRoute route) =>
        route is InferenceRoute.AnalyzePhoto or InferenceRoute.ReadMenuPhoto or InferenceRoute.ReadRecipePhoto or InferenceRoute.ReviewComparison;
}

internal sealed class CopilotRequest(ICopilotSdkClient client, IReadOnlyDictionary<string, CopilotModel> models)
    : IAsyncDisposable
{
    internal CopilotModelCatalog Catalog() => new(models.Values.Select(model => model.Info).ToArray());

    internal CopilotModel Model(InferenceSelection selection, bool vision)
    {
        if (!models.TryGetValue(selection.Model, out var model))
            throw new DiaryFailure(422, "copilot_model_unavailable", "This model is not available for GitHub Copilot text completion on this account.");
        if (selection.Effort is { } effort && !model.Info.ReasoningEfforts.Contains(effort, StringComparer.Ordinal))
            throw new DiaryFailure(422, "copilot_reasoning_effort_unsupported", "The selected model does not offer that reasoning effort.");
        if (vision && !model.Info.SupportsVision)
            throw VisionRequired();
        return model;
    }

    internal Task<string> Complete(InferenceSelection selection, InferencePrompt prompt, CancellationToken cancellation)
    {
        var model = Model(selection, !prompt.Image.IsEmpty);
        if (prompt.Image.Length > model.MaxJpegBytes)
            throw new DiaryFailure(422, "copilot_image_limit", "This sanitized image exceeds the selected model's image limit.");
        return client.Complete(selection, prompt, cancellation);
    }

    internal static DiaryFailure VisionRequired() => new(422, "copilot_vision_required",
        "Select a GitHub Copilot model that can read JPEG images, or keep editing manually.");

    public ValueTask DisposeAsync() => client.DisposeAsync();
}
