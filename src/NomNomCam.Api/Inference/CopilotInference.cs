using NomNomCam.Api.Diary;
using NomNomCam.Api.Identity;

namespace NomNomCam.Api.Inference;

internal sealed record CopilotModelInfo(string Id, string Name, bool SupportsVision, bool SupportsCompletion,
    string[] ReasoningEfforts);
internal sealed record CopilotModelCatalog(CopilotModelInfo[] Models, string Source);
internal sealed record CopilotModel(CopilotModelInfo Info, long MaxJpegBytes);

internal interface ICopilotSdk
{
    Task<ICopilotSdkClient> Open(string? clientId, string accessToken, CancellationToken cancellation);
}

internal interface ICopilotSdkClient : IAsyncDisposable
{
    Task<IReadOnlyList<CopilotModel>> ListModels(CancellationToken cancellation);
    Task<string> Complete(InferenceSelection selection, InferencePrompt prompt, Func<CancellationToken, Task> beforeSend,
        CancellationToken cancellation);
}

internal sealed class CopilotInference(CopilotSettings settings, NotebookCopilotSettings notebook,
    NotebookCopilotCredentials broker, ICopilotSdk sdk)
{
    internal static readonly TimeSpan CatalogTimeout = TimeSpan.FromSeconds(10);
    private const int MaxModels = 100;

    internal void RequireConfigured(string source, string owner)
    {
        if (source == InferenceSelection.Notebook) notebook.Require(owner);
        else if (source != InferenceSelection.Personal || settings.ClientId is null) throw Unavailable();
    }

    internal async Task<CopilotRequest> Open(IServiceProvider services, string owner, string source, CancellationToken cancellation)
    {
        RequireConfigured(source, owner);
        string? clientId = null;
        string token;
        Func<CancellationToken, Task> beforeSend;
        Action? invalidate = null;
        if (source == InferenceSelection.Notebook)
        {
            var session = services.GetRequiredService<LiveNotebookSession>();
            Task CheckSession(CancellationToken ct) => session.RequireOwnerAsync(owner, ct);
            var grant = await broker.Acquire(owner, cancellation, CheckSession);
            token = grant.Token;
            invalidate = () => broker.Invalidate(grant);
            beforeSend = async ct =>
            {
                notebook.Require(owner);
                await CheckSession(ct);
                broker.RequireCurrent(grant);
            };
            await beforeSend(cancellation);
        }
        else
        {
            clientId = settings.ClientId;
            var credentials = services.GetService<ICopilotCredentials>() ?? throw NotConnected();
            var grant = await credentials.RequireGrantAsync(owner, cancellation);
            token = grant.Token;
            if (!GitHubDeviceClient.IsAccessToken(token)) throw NotConnected();
            beforeSend = grant.RequireCurrent;
        }
        cancellation.ThrowIfCancellationRequested();
        ICopilotSdkClient? client = null;
        try
        {
            client = await sdk.Open(clientId, token, cancellation);
            await beforeSend(cancellation);
            var models = (await client.ListModels(cancellation))
                .Where(model => model.Info.SupportsCompletion && InferenceSelection.ValidModelId(model.Info.Id))
                .GroupBy(model => model.Info.Id, StringComparer.Ordinal)
                .Where(group => group.Count() == 1)
                .Select(group => group.Single())
                .OrderBy(model => model.Info.Id, StringComparer.Ordinal).Take(MaxModels)
                .ToDictionary(model => model.Info.Id, StringComparer.Ordinal);
            await beforeSend(cancellation);
            var request = new CopilotRequest(client, models, source, beforeSend, invalidate);
            client = null;
            return request;
        }
        catch (DiaryFailure error) when (invalidate is not null && CredentialFailure(error))
        {
            invalidate();
            if (error.Code == "copilot_authentication_failed") throw;
            throw NotebookCopilotCredentials.Unavailable();
        }
        finally
        {
            if (client is not null) await client.DisposeAsync();
        }
    }

    internal static bool CredentialFailure(DiaryFailure error) =>
        error.Code is "copilot_not_connected" or "copilot_unavailable" or "copilot_authentication_failed";

    internal static DiaryFailure Unavailable() => new(503, "copilot_unavailable",
        "GitHub Copilot is unavailable. Try again later, choose local inference, or keep editing manually.");

    internal static DiaryFailure NotConnected() => new(409, "copilot_not_connected",
        "Connect or reconnect GitHub Copilot in Account before using it.");

    internal static bool NeedsVision(InferenceRoute route) =>
        route is InferenceRoute.AnalyzePhoto or InferenceRoute.ReadMenuPhoto or InferenceRoute.ReadRecipePhoto or InferenceRoute.ReviewComparison;
}

internal sealed class CopilotRequest(ICopilotSdkClient client, IReadOnlyDictionary<string, CopilotModel> models,
    string source, Func<CancellationToken, Task> beforeSend, Action? invalidate)
    : IHostedInferenceRequest
{
    internal CopilotModelCatalog Catalog() => new(models.Values.Select(model => model.Info).ToArray(), source);

    internal CopilotModel Model(InferenceSelection selection, bool vision)
    {
        if (selection.Source != source || !models.TryGetValue(selection.Model, out var model))
            throw new DiaryFailure(422, "copilot_model_unavailable", "This exact model is not available for the selected GitHub Copilot connection.");
        if (selection.Effort is { } effort && !model.Info.ReasoningEfforts.Contains(effort, StringComparer.Ordinal))
            throw new DiaryFailure(422, "copilot_reasoning_effort_unsupported", "The selected model does not offer that reasoning effort.");
        if (vision && !model.Info.SupportsVision)
            throw VisionRequired();
        return model;
    }

    public async Task<string> Complete(InferenceSelection selection, InferencePrompt prompt, CancellationToken cancellation)
    {
        var model = Model(selection, !prompt.Image.IsEmpty);
        if (prompt.Image.Length > model.MaxJpegBytes)
            throw new DiaryFailure(422, "copilot_image_limit", "This sanitized image exceeds the selected model's image limit.");
        await beforeSend(cancellation);
        try { return await client.Complete(selection, prompt, beforeSend, cancellation); }
        catch (DiaryFailure error) when (invalidate is not null && CopilotInference.CredentialFailure(error))
        {
            invalidate();
            if (error.Code == "copilot_authentication_failed") throw;
            throw NotebookCopilotCredentials.Unavailable();
        }
    }

    internal static DiaryFailure VisionRequired() => new(422, "copilot_vision_required",
        "Select a GitHub Copilot model that can read JPEG images, or keep editing manually.");

    public ValueTask DisposeAsync() => client.DisposeAsync();
}
