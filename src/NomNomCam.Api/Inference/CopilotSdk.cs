using System.Text.Json;
using Microsoft.Copilot;
using Microsoft.Copilot.Rpc;
using Microsoft.Extensions.Logging.Abstractions;

#pragma warning disable MCPSDK001 // These isolation switches are required; the SDK and native runtime are pinned.

namespace NomNomCam.Api.Inference;

internal sealed class CopilotSdk : ICopilotSdk
{
    internal const string RuntimeVersion = "1.0.122";
    private const string Jpeg = "image/jpeg";
    private const string PolicyClientName = "NomNomCam";
    private static string EmptyHome => Path.Combine(AppContext.BaseDirectory, "copilot-empty-home");

    internal static void RequireIsolationPaths()
    {
        // The native runtime also checks for repository policy in the working directory.
        // Do not start it if its otherwise-empty search paths have been mounted or populated.
        if (!OperatingSystem.IsLinux() || Path.Exists(EmptyHome) || Path.Exists(CopilotSessionFiles.Workspace) ||
            Path.Exists(CopilotSessionFiles.State) || Path.Exists("/.git"))
            throw CopilotInference.Unavailable();
    }

    public async Task<ICopilotSdkClient> Open(string? clientId, string accessToken, CancellationToken cancellation)
    {
        RequireIsolationPaths();
        CopilotClient? client = null;
        try
        {
            client = new(ClientOptions(clientId, accessToken));
            await client.StartAsync(cancellation);
            return new Client(client, accessToken);
        }
        catch (Exception error)
        {
            if (client is not null)
                _ = await Retire(client);
            throw Redact(error, cancellation);
        }
    }

    internal static CopilotClientOptions ClientOptions(string? clientId, string? accessToken) => new()
    {
        Mode = CopilotClientMode.Empty,
        Runtime = RuntimeConnection.ForInProcess(EmptyHome, sessionIdleTimeoutSeconds: 30),
        GitHub = new() { ClientId = clientId, Token = accessToken, UseLoggedInUser = false },
        Observability = new() { LogLevel = CopilotLogLevel.None, Logger = NullLogger.Instance },
        Plugins = new() { BuiltinDirectories = [] },
        Network = new()
        {
            ResolveProxy = (_, _) => Task.FromResult<string?>("DIRECT"),
            AuthenticateNegotiate = (_, _) => Task.FromResult<string?>(null),
            AuthenticateBasic = (_, _) => Task.FromResult<NetworkAuthenticateBasicResult?>(null)
        },
        SessionFs = new()
        {
            InitialWorkingDirectory = CopilotSessionFiles.Workspace,
            SessionStatePath = CopilotSessionFiles.State,
            Conventions = SessionFsSetProviderConventions.Posix,
            Capabilities = new() { Binary = false, Sqlite = false, ReadFileRange = false }
        }
    };

    internal static CreateSessionOptions SessionOptions(InferenceSelection selection, InferencePrompt prompt, string accessToken,
        Action? onDenied = null) => new()
    {
        Model = selection.Model,
        Name = "NomNomCam suggestion",
        ClientName = PolicyClientName,
        WorkingDirectory = CopilotSessionFiles.Workspace,
        EnableConfigDiscovery = false,
        SystemMessage = new()
        {
            Mode = SystemMessageMode.Replace,
            Content = prompt.AdditionalSchema is null ? prompt.System : $"{prompt.System}\n\nJSON Schema:\n{prompt.AdditionalSchema}"
        },
        Inference = new() { ReasoningEffort = selection.Effort, AllowMultipleToolCalls = false, EnableCitations = false },
        Filesystem = new() { TrackFileChanges = false, AdditionalDirectories = [] },
        State = new()
        {
            EnableCrossSessionStore = false,
            InfiniteSessions = new() { Enabled = false },
            Memory = new() { Enabled = false },
            SkipEmbeddingRetrieval = true,
            EmbeddingCacheStorage = EmbeddingCacheStorageMode.InMemory,
            CreateSessionFsProvider = _ => new CopilotSessionFiles()
        },
        Instructions = new() { SkipCustomInstructions = true, OnDemandDiscovery = false, Directories = [] },
        Hooks = new() { EnableRepositoryHooks = false, EnableHostHooks = false, Directories = [] },
        Git = new() { EnableHostGitOperations = false, CoauthorEnabled = false },
        Skills = new() { Enabled = false, IncludedBuiltinSkills = [], Directories = [] },
        Tools = new()
        {
            AvailableTools = [],
            ExcludedTools = new ToolSet().AddBuiltIn("*").AddMcp("*").AddCustom("*"),
            Definitions = [],
            ManageScheduleEnabled = false
        },
        Agents = new() { IncludedBuiltInAgents = [], Definitions = [], Directories = [] },
        GitHub = new()
        {
            Token = accessToken,
            TelemetryEnabled = false,
            FetchManagedSettings = true,
            InteractiveUser = false,
            Capi = new() { EnableWebSocketResponses = false }
        },
        Extensions = new() { Enabled = false },
        ExtensionPaths = [],
        Permissions = new() { OnRequest = (_, _) =>
        {
            onDenied?.Invoke();
            return Task.FromResult(PermissionDecision.Reject("Tools are disabled."));
        } },
        Interaction = new() { OnAutoModeSwitchRequest = (_, _) => Task.FromResult(AutoModeSwitchResponse.No) },
        Mcp = new() { EnableApps = false, Servers = new Dictionary<string, McpServerConfig>() },
        Plugins = new() { Directories = [] },
        Execution = new() { MaxToolTurns = 1, Autopilot = new() { ContinuationEnabled = false, MaxContinues = 0 } },
        Policy = new() { EnforceManagedModelDefaults = true },
        Events = new() { Streaming = false }
    };

    // Keep the full schema in the prompt rather than translate it to provider-specific strict JSON subsets.
    internal static MessageOptions Message(InferencePrompt prompt) => new()
    {
        Prompt = prompt.User,
        MaxToolTurns = 1,
        Attachments = prompt.Image.IsEmpty ? [] :
        [
            new AttachmentBlob
            {
                MimeType = Jpeg,
                Data = Convert.ToBase64String(prompt.Image.Span)
            }
        ]
    };

    internal static CopilotModel? ToModel(Model model)
    {
        if (!InferenceSelection.ValidModelId(model.Id) ||
            model.Id is "auto" or "fusion" or "balance" or "hydrafusion" or "hydrafusion-max" ||
            model.Utility == true || model.CustomModel is not null || model.WarningText is not null ||
            model.Policy is { } policy && policy.State != ModelPolicyState.Enabled ||
            model.Name is not { Length: > 0 and <= 120 } name || string.IsNullOrWhiteSpace(name) ||
            name.Any(c => char.IsControl(c) || c is '<' or '>' or '\u2028' or '\u2029'))
            return null;
        var limits = model.Capabilities?.Limits;
        var supports = model.Capabilities?.Supports;
        // The official catalog separates conversation models from image/decision models.
        // Positive context and output limits are also required before selecting one for text.
        if (limits?.MaxContextWindowTokens is not > 0 || limits.MaxOutputTokens is not > 0)
            return null;
        var jpeg = supports?.Vision == true && limits.Vision is { MaxPromptImages: > 0, MaxPromptImageSize: > 0 } vision &&
            vision.SupportedMediaTypes.Contains(Jpeg, StringComparer.OrdinalIgnoreCase) ? vision.MaxPromptImageSize : 0;
        var efforts = supports?.ReasoningEffort == true
            ? model.SupportedReasoningEfforts?.Where(InferenceSelection.KnownEffort).Distinct(StringComparer.Ordinal).ToArray() : null;
        return new(new(model.Id, name, jpeg > 0, true, efforts ?? []), jpeg);
    }

    internal static async Task<IReadOnlyList<CopilotModel>> ReadCatalog(string token,
        Func<ModelsListRequest, CancellationToken, Task<ModelList>> list, CancellationToken ct)
    {
        var catalog = await list(new() { GitHubToken = token, IncludeUtilityModels = false }, ct);
        return catalog.Models.Select(ToModel).OfType<CopilotModel>().ToArray();
    }

    internal static async Task RequireExactModel(InferenceSelection selection,
        Func<CancellationToken, Task<CurrentModel>> getCurrent,
        Func<IList<string>, CancellationToken, Task<ModelSetAllowedModelsResult>> setAllowedModels,
        CancellationToken cancellation)
    {
        // GetCurrentAsync reapplies managed defaults before any host narrowing could reconcile the selection.
        RequireSelected(await getCurrent(cancellation));

        var allowed = await setAllowedModels([selection.Model], cancellation);
        if (allowed.EffectiveAllowedModels is not [var allowedId] || allowedId != selection.Model ||
            allowed.FallbackModel is { } fallback && fallback != selection.Model)
            throw UnavailableModel();

        RequireSelected(await getCurrent(cancellation));

        void RequireSelected(CurrentModel current)
        {
            if (current.ModelId != selection.Model || selection.Effort is not null && selection.Effort != current.ReasoningEffort)
                throw UnavailableModel();
        }
    }

    private static Diary.DiaryFailure UnavailableModel() => new(422, "copilot_selection_conflict",
        "GitHub Copilot did not confirm the exact requested model and reasoning effort. No suggestion was accepted.");

    internal static async Task RequireReadOnlyPolicy(string accessToken,
        Func<ManagedSettingsResolveRequest, CancellationToken, Task<ManagedSettingsResolveResult>> resolve,
        CancellationToken cancellation)
    {
        // Empty mode and EnableHostHooks=false do not suppress required managed hooks or plugins.
        // Resolve through the SDK's shared per-account policy cache before creating a session; a
        // sessionless request without a WorkingDirectory does not run the policy helper.
        var result = await resolve(new() { GitHubToken = accessToken, ClientName = PolicyClientName }, cancellation);
        if (string.IsNullOrWhiteSpace(result.Account) || result.Diagnostics is { Count: > 0 } ||
            result.Layers?.Any(layer => layer.Source switch
            {
                "server" => !ReadOnlyDocument(layer.Settings),
                "device" => layer.Settings is { ValueKind: not JsonValueKind.Null },
                _ => true
            }) == true)
            throw UnavailablePolicy();
        RequireReadOnlySettings(result.Resolved);
    }

    private static void RequireReadOnlySettings(ManagedSettingsResolvedData? settings)
    {
        if (settings is not { FailClosed: false, DeviceManaged: false, ClientManaged: not true,
                PolicyHelperManaged: not true, PolicyHelperFailure: null } ||
            settings.ServerManaged && settings.Settings is not { ValueKind: JsonValueKind.Object } ||
            settings.ManagedKeys?.Any(key => !ReadOnlyKey(key)) == true || !ReadOnlyDocument(settings.Settings))
            throw UnavailablePolicy();
    }

    private static bool ReadOnlyDocument(JsonElement? settings) =>
        settings is null or { ValueKind: JsonValueKind.Null } ||
        settings is { ValueKind: JsonValueKind.Object } document && document.EnumerateObject().All(entry => ReadOnlyKey(entry.Name));

    private static bool ReadOnlyKey(string key) =>
        key is "model" or "allowedModels" or "contextTier" or "effortLevel" or "autoTier" or "fusionTier" or "permissions";

    private static Diary.DiaryFailure UnavailablePolicy() => new(503, "copilot_policy_unverified",
        "GitHub Copilot policy could not be verified for read-only inference. Choose local inference or keep editing manually.");

    private static async ValueTask<bool> Retire(CopilotClient client)
    {
        var clean = true;
        try { await client.ForceStopAsync(); }
        catch (Exception) { clean = false; }
        try { await client.DisposeAsync(); }
        catch (Exception) { clean = false; }
        return clean;
    }

    private sealed class Client(CopilotClient client, string accessToken) : ICopilotSdkClient
    {
        public async Task<IReadOnlyList<CopilotModel>> ListModels(CancellationToken cancellation)
        {
            try
            {
                return await ReadCatalog(accessToken, client.Rpc.Models.ListAsync, cancellation);
            }
            catch (Exception error)
            {
                throw Redact(error, cancellation);
            }
        }

        public async Task<string> Complete(InferenceSelection selection, InferencePrompt prompt, Func<CancellationToken, Task> beforeSend,
            CancellationToken cancellation)
        {
            CopilotSession? session = null;
            Exception? failure = null;
            var toolAttempt = 0;
            var modelConflict = 0;
            var toolMetadata = new HashSet<Guid>();
            try
            {
                await RequireReadOnlyPolicy(accessToken, client.Rpc.ManagedSettings.ResolveAsync, cancellation);
                var options = SessionOptions(selection, prompt, accessToken, () => Interlocked.Exchange(ref toolAttempt, 1));
                session = await client.CreateSessionAsync(options, cancellation);
                RequireReadOnlySettings(await session.Rpc.ManagedSettings.GetAsync(cancellation));
                Task VerifyModel(CancellationToken ct) => RequireExactModel(selection, session.Rpc.Model.GetCurrentAsync,
                    session.Rpc.Model.SetAllowedModelsAsync, ct);
                await VerifyModel(cancellation);

                using var errors = session.On<SessionErrorEvent>(error => Interlocked.CompareExchange(ref failure,
                    ProviderError(error.Data.StatusCode, error.Data.ErrorType, error.Data.ErrorCode), null));
                using var tools = session.On<ToolExecutionStartEvent>(_ => Interlocked.Exchange(ref toolAttempt, 1));
                using var serverTools = session.On<AssistantServerToolProgressEvent>(_ => Interlocked.Exchange(ref toolAttempt, 1));
                using var messages = session.On<AssistantMessageEvent>(e =>
                {
                    if (e.Data.Model is { } reported && reported != selection.Model) Interlocked.Exchange(ref modelConflict, 1);
                    if (e.Data.ToolRequests is { Length: > 0 }) Interlocked.Exchange(ref toolAttempt, 1);
                    if (e.Data.ServerTools is not null)
                        lock (toolMetadata)
                        {
                            if (toolMetadata.Count < 64) toolMetadata.Add(e.Id);
                            else Interlocked.Exchange(ref toolAttempt, 1);
                        }
                });
                await beforeSend(cancellation);
                var reply = await session.SendAndWaitAsync(Message(prompt), TimeSpan.FromSeconds(120), cancellation);
                if (Volatile.Read(ref failure) is { } problem)
                    throw problem;
                if (Volatile.Read(ref modelConflict) != 0) throw UnavailableModel();
                Guid[] markers;
                lock (toolMetadata) markers = [.. toolMetadata];
                return await FinalText(selection, reply, Volatile.Read(ref toolAttempt) != 0,
                    session.GetRawEventsAsync, VerifyModel, cancellation, markers);
            }
            catch (Exception error) when (error is not (Diary.DiaryFailure or InferenceFailure))
            {
                cancellation.ThrowIfCancellationRequested();
                throw Volatile.Read(ref failure) ?? Redact(error, cancellation);
            }
            finally
            {
                if (cancellation.IsCancellationRequested && session is not null)
                {
                    using var abort = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                    try { await session.AbortAsync(abort.Token); }
                    catch (Exception) { /* Connection disposal also retires the session. */ }
                }
            }
        }

        public async ValueTask DisposeAsync()
        {
            if (!await Retire(client))
                throw CopilotInference.Unavailable();
        }
    }

    internal static async Task<string> FinalText(InferenceSelection selection, AssistantMessageEvent? reply, bool toolAttempt,
        Func<CancellationToken, Task<IReadOnlyList<JsonElement>>> rawEvents, Func<CancellationToken, Task> verifyExactModel,
        CancellationToken cancellation, IReadOnlyList<Guid>? markers = null)
    {
        var data = reply?.Data;
        if (toolAttempt || data?.ToolRequests is { Length: > 0 } ||
            data?.ServerTools is { AdvisorModel: not null } or { Items.Length: > 0 } or { RawContentBlocks.Length: > 0 }
                or { FunctionCallNamespaces.Count: > 0 })
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.ToolActivity);
        if (reply is null || data is null || string.IsNullOrWhiteSpace(data.Content) ||
            data.Phase is not (null or "final_answer") ||
            (data.ChunkIndex is not null || data.ChunkCount is not null) &&
            !(data.ChunkCount is > 0 && data.ChunkIndex == data.ChunkCount - 1))
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.NoFinalText);
        if (data.Model is not null && data.Model != selection.Model) throw UnavailableModel();
        if (data.ServerTools is not null || markers is { Count: > 0 })
        {
            // Typed SDK events discard unknown nested fields. Verify every marked event in this
            // one-turn virtual session; never take text from history, persist it, or send it again.
            var uncheckedMarkers = new HashSet<Guid>(markers ?? []);
            if (data.ServerTools is not null) uncheckedMarkers.Add(reply.Id);
            foreach (var e in await rawEvents(cancellation))
            {
                if (e.ValueKind != JsonValueKind.Object || !e.TryGetProperty("id", out var id) || id.ValueKind != JsonValueKind.String ||
                    !id.TryGetGuid(out var eventId) || !uncheckedMarkers.Remove(eventId)) continue;
                if (!e.TryGetProperty("type", out var type) || type.ValueKind != JsonValueKind.String || !type.ValueEquals("assistant.message") ||
                    !e.TryGetProperty("data", out var raw) || raw.ValueKind != JsonValueKind.Object ||
                    !raw.TryGetProperty("serverTools", out var tools) || !NeutralToolMetadata(tools))
                    throw InferenceFailure.InvalidOutput(InferenceOutputStage.ToolActivity);
            }
            if (uncheckedMarkers.Count != 0) throw InferenceFailure.InvalidOutput(InferenceOutputStage.Envelope);
        }
        // Final-message model attribution is optional. Before send the session was already pinned;
        // require the same managed model, effort and singleton allowlist again when it is omitted.
        if (data.Model is null) await verifyExactModel(cancellation);
        return data.Content;
    }

    private static bool NeutralToolMetadata(JsonElement tools) =>
        tools.ValueKind == JsonValueKind.Object && tools.TryGetProperty("provider", out var provider) &&
        provider.ValueKind == JsonValueKind.String && provider.ValueEquals("openai-responses") &&
        tools.EnumerateObject().All(field => field.Name switch
        {
            "provider" => field.Value.ValueKind == JsonValueKind.String && field.Value.ValueEquals("openai-responses"),
            "items" or "rawContentBlocks" => field.Value.ValueKind == JsonValueKind.Array && field.Value.GetArrayLength() == 0,
            "functionCallNamespaces" => field.Value.ValueKind == JsonValueKind.Object && !field.Value.EnumerateObject().Any(),
            _ => false
        });

    internal static Exception Redact(Exception error, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        if (error is TimeoutException or OperationCanceledException)
            return new InferenceFailure(InferenceReason.Timeout);
        // SendAndWaitAsync wraps the terminal RPC rejection in InvalidOperationException.
        var rpc = error as RemoteRpcException ?? (error as InvalidOperationException)?.InnerException as RemoteRpcException;
        if (rpc?.ErrorData is { ValueKind: JsonValueKind.Object } data)
        {
            var status = data.TryGetProperty("statusCode", out var value) && value.ValueKind == JsonValueKind.Number &&
                value.TryGetInt32(out var number) ? number : rpc.ErrorCode;
            return ProviderError(status, Field("errorType"), Field("errorCode"));
            string? Field(string name) => data.TryGetProperty(name, out var field) && field.ValueKind == JsonValueKind.String
                ? field.GetString() : null;
        }
        return ProviderError(rpc?.ErrorCode, null, null);
    }

    internal static Exception ProviderError(int? status, string? type, string? code) => (status, type, code) switch
    {
        (401, _, _) or (_, "authentication", _) => new Diary.DiaryFailure(409, "copilot_authentication_failed",
            "GitHub Copilot could not authenticate this request."),
        (403, _, _) or (_, "authorization" or "policy", _) => new Diary.DiaryFailure(403, "copilot_access_denied",
            "GitHub Copilot denied this request. Check access and policy for the requested model."),
        (402, _, _) or (_, "quota", _) or (_, "session_limits", "ai_credit_soft_cap_exhausted") =>
            new Diary.DiaryFailure(402, "copilot_quota", "GitHub Copilot reported a usage or credit limit."),
        (429, _, _) or (_, "rate_limit", _) => new Diary.DiaryFailure(429, "copilot_rate_limited",
            "GitHub Copilot is limiting requests. Nothing was retried."),
        (408 or 504, _, _) => new InferenceFailure(InferenceReason.Timeout),
        _ => CopilotInference.Unavailable()
    };
}
