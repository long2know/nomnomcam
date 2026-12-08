using System.Text.Json;
using Microsoft.Copilot;
using Microsoft.Copilot.Rpc;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Inference;
using Xunit;

#pragma warning disable MCPSDK001 // Assert isolation controls in the pinned SDK.

namespace NomNomCam.Api.Tests;

public sealed class CopilotSdkTests
{
    [Theory]
    [InlineData("SyntheticApp", "ghu_synthetic_test_token")]
    [InlineData(null, "github_pat_synthetic_operator")]
    [InlineData(null, "ghs_synthetic_installation")]
    public async Task OutboundSdkConfigurationCannotDiscoverToolsOrUseStoredUserCredentials(string? clientId, string token)
    {
        var client = CopilotSdk.ClientOptions(clientId, token);
        Assert.Equal(CopilotClientMode.Empty, client.Mode);
        Assert.IsType<InProcessRuntimeConnection>(client.Runtime);
        Assert.False(client.GitHub.UseLoggedInUser);
        Assert.Equal(clientId, client.GitHub.ClientId);
        Assert.Equal(token, client.GitHub.Token);
        await CopilotSdk.ReadCatalog(token, (request, _) =>
        {
            Assert.Equal(token, request.GitHubToken);
            Assert.Null(request.SelectionId);
            Assert.False(request.IncludeUtilityModels);
            return Task.FromResult(new ModelList { Models = [] });
        }, default);
        Assert.Equal(CopilotLogLevel.None, client.Observability.LogLevel);
        Assert.Equal("DIRECT", await client.Network!.ResolveProxy!(null!, default));
        Assert.Null(await client.Network.AuthenticateNegotiate!(null!, default));
        Assert.Null(await client.Network.AuthenticateBasic!(null!, default));
        Assert.Empty(client.Plugins.BuiltinDirectories!);
        Assert.False(client.SessionFs!.Capabilities!.Binary);
        Assert.False(client.SessionFs.Capabilities.Sqlite);

        var prompt = new InferencePrompts(new()).ReadRecipeText("1 cup cooked rice");
        var options = CopilotSdk.SessionOptions(new("explicit-model", "max"), prompt, client.GitHub.Token!);
        Assert.Equal(token, options.GitHub.Token);
        Assert.Equal("explicit-model", options.Model);
        Assert.Equal("max", options.Inference.ReasoningEffort);
        Assert.False(options.EnableConfigDiscovery);
        Assert.False(options.Git.EnableHostGitOperations);
        Assert.False(options.Filesystem.TrackFileChanges);
        Assert.Empty(options.Filesystem.AdditionalDirectories!);
        Assert.False(options.Hooks.EnableRepositoryHooks);
        Assert.False(options.Extensions.Enabled);
        Assert.Empty(options.Tools.AvailableTools!);
        Assert.Equal(new[] { "builtin:*", "mcp:*", "custom:*" }, options.Tools.ExcludedTools);
        Assert.Empty(options.Tools.Definitions!);
        Assert.Empty(options.Agents.IncludedBuiltInAgents!);
        Assert.Empty(options.Mcp.Servers!);
        Assert.Empty(options.Plugins.Directories!);
        Assert.False(options.Skills.Enabled);
        Assert.False(options.State.InfiniteSessions!.Enabled);
        Assert.False(options.State.Memory!.Enabled);
        Assert.False(options.State.EnableCrossSessionStore);
        Assert.False(options.Execution.Autopilot!.ContinuationEnabled);
        Assert.Equal(1U, options.Execution.MaxToolTurns);
        Assert.False(options.GitHub.TelemetryEnabled);
        Assert.True(options.GitHub.FetchManagedSettings);
        Assert.True(options.Policy.EnforceManagedModelDefaults);
        Assert.Null(options.Policy.ExcludedManagedSettings);
        var files = options.State.CreateSessionFsProvider!;
        Assert.NotSame(files(null!), files(null!));
        Assert.Equal(SystemMessageMode.Replace, options.SystemMessage!.Mode);
        Assert.Contains("recipe-extraction", options.SystemMessage.Content);
        var deny = options.Permissions.OnRequest!;
        Assert.IsType<PermissionDecisionReject>(await deny(null!, null!));
        Assert.Equal(AutoModeSwitchResponse.No, await options.Interaction.OnAutoModeSwitchRequest!(null!, null!));
    }

    [Fact]
    public async Task SessionlessPolicyResolutionUsesOnlyTheOwnerTokenAndAcceptsPassiveModelRestrictions()
    {
        const string token = "ghu_synthetic_test_token";
        var session = CopilotSdk.SessionOptions(new("selected-model", "max"), new("system", "prompt", 10), token);
        var policy = JsonSerializer.SerializeToElement(new { model = "selected-model", effortLevel = "max" });
        await CopilotSdk.RequireReadOnlyPolicy(token, (request, _) =>
        {
            Assert.Equal(token, request.GitHubToken);
            Assert.Equal(session.ClientName, request.ClientName);
            Assert.Null(request.SelectionId);
            Assert.Null(request.WorkingDirectory);
            return Task.FromResult(new ManagedSettingsResolveResult
            {
                Account = "synthetic-owner",
                Layers = [new() { Source = "server", Settings = policy }, new() { Source = "device" }],
                Resolved = new() { ServerManaged = true, Settings = policy, ManagedKeys = ["model", "effortLevel"] }
            });
        }, CancellationToken.None);
    }

    [Theory]
    [InlineData("server", "hooks")]
    [InlineData("server", "enabledPlugins")]
    [InlineData("server", "mcpServers")]
    [InlineData("server", "policyHelper")]
    [InlineData("server", "futureSetting")]
    [InlineData("device", "model")]
    public async Task DisallowedManagedLayersAreRejectedEvenIfTheMergedModelLooksSafe(string source, string setting)
    {
        var activeLayer = JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [setting] = new object() });
        var safeModel = JsonSerializer.SerializeToElement(new { model = "selected-model" });
        var failure = await Assert.ThrowsAsync<DiaryFailure>(() => CopilotSdk.RequireReadOnlyPolicy("ghu_synthetic_test_token", (_, _) =>
            Task.FromResult(new ManagedSettingsResolveResult
            {
                Account = "synthetic-owner",
                Layers = [new() { Source = source, Settings = activeLayer }],
                Resolved = new() { ServerManaged = true, Settings = safeModel, ManagedKeys = ["model"] }
            }), CancellationToken.None));
        Assert.Equal(503, failure.Status);
        Assert.Equal("copilot_policy_unverified", failure.Code);
    }

    [Theory]
    [InlineData(null, false, false)]
    [InlineData("synthetic-owner", true, false)]
    [InlineData("synthetic-owner", false, true)]
    public async Task UnconfirmedPolicyIsNotTreatedAsAnUnmanagedAccount(string? account, bool failClosed, bool stale)
    {
        var failure = await Assert.ThrowsAsync<DiaryFailure>(() => CopilotSdk.RequireReadOnlyPolicy("ghu_synthetic_test_token", (_, _) =>
            Task.FromResult(new ManagedSettingsResolveResult
            {
                Account = account,
                Diagnostics = stale ? [new() { Message = "synthetic stale policy warning", Path = "" }] : [],
                Resolved = new() { FailClosed = failClosed }
            }), CancellationToken.None));
        Assert.Equal("copilot_policy_unverified", failure.Code);
    }

    [Theory]
    [InlineData("organizational-default", "max")]
    [InlineData("selected-model", "low")]
    public async Task ManagedModelOrEffortConflictStopsBeforeTheHostCanNarrow(string managedModel, string managedEffort)
    {
        var failure = await Assert.ThrowsAsync<DiaryFailure>(() => CopilotSdk.RequireExactModel(new("selected-model", "max"),
            _ => Task.FromResult(new CurrentModel { ModelId = managedModel, ReasoningEffort = managedEffort }),
            (_, _) => throw new InvalidOperationException("The startup policy denied the selection; do not reconcile it."),
            CancellationToken.None));
        Assert.Equal(422, failure.Status);
        Assert.Equal("copilot_selection_conflict", failure.Code);
    }

    [Theory]
    [InlineData("", null, "selected-model")]
    [InlineData("wildcard-*", null, "selected-model")]
    [InlineData("selected-model,other-model", null, "selected-model")]
    [InlineData("selected-model", "other-model", "selected-model")]
    [InlineData("selected-model", null, "other-model")]
    [InlineData("selected-model", null, "selected-model")]
    public async Task ExactHostNarrowingMustPreserveTheEffectivePolicyAndSelectedModel(
        string intersection, string? fallback, string modelAfter)
    {
        var trace = new List<string>();
        var selection = new InferenceSelection("selected-model", "max");
        var allowed = intersection.Split(',', StringSplitOptions.RemoveEmptyEntries);

        Task Check() => CopilotSdk.RequireExactModel(selection, _ =>
        {
            var model = trace.Count == 0 ? selection.Model : modelAfter;
            trace.Add("managed");
            return Task.FromResult(new CurrentModel { ModelId = model, ReasoningEffort = "max" });
        }, (models, _) =>
        {
            Assert.Equal(selection.Model, Assert.Single(models));
            trace.Add("narrow");
            return Task.FromResult(new ModelSetAllowedModelsResult
            {
                AllowedModels = models, EffectiveAllowedModels = allowed, FallbackModel = fallback
            });
        }, CancellationToken.None);

        var exactIntersection = intersection == selection.Model && fallback is null;
        if (exactIntersection && modelAfter == selection.Model)
            await Check();
        else
            Assert.Equal("copilot_selection_conflict", (await Assert.ThrowsAsync<DiaryFailure>(Check)).Code);
        Assert.Equal(exactIntersection ? new[] { "managed", "narrow", "managed" } : ["managed", "narrow"], trace);
    }

    [Theory]
    [InlineData(null, "authentication", "no_account", 409, "copilot_authentication_failed")]
    [InlineData(403, "authorization", null, 403, "copilot_access_denied")]
    [InlineData(null, "policy", null, 403, "copilot_access_denied")]
    [InlineData(402, "quota", "future_private_code", 402, "copilot_quota")]
    [InlineData(null, "session_limits", "ai_credit_soft_cap_exhausted", 402, "copilot_quota")]
    [InlineData(429, "rate_limit", "user_model_rate_limited", 429, "copilot_rate_limited")]
    [InlineData(500, "query", "future_private_code", 503, "copilot_unavailable")]
    public void TerminalEventAndWrappedCompletionRpcUseOnlyReviewedClassifications(
        int? statusCode, string errorType, string? errorCode, int expectedStatus, string expectedCode)
    {
        var wire = JsonSerializer.SerializeToElement(new { errorType, errorCode, statusCode,
            message = "private content", stack = "private stack", providerErrorCode = "private upstream code" });
        var evt = Assert.IsType<SessionErrorEvent>(SessionEvent.FromJson(JsonSerializer.Serialize(new
        {
            type = "session.error", id = Guid.NewGuid(), timestamp = DateTimeOffset.UtcNow, parentId = (string?)null, data = wire
        }))).Data;
        var rpc = new RemoteRpcException("private RPC diagnostic", -32603, wire, null);
        foreach (var error in new[] { CopilotSdk.ProviderError(evt.StatusCode, evt.ErrorType, evt.ErrorCode),
            CopilotSdk.Redact(new InvalidOperationException("private SDK detail", rpc), default) })
        {
            var failure = Assert.IsType<DiaryFailure>(error);
            Assert.Equal(expectedStatus, failure.Status);
            Assert.Equal(expectedCode, failure.Code);
            Assert.DoesNotContain("private", failure.Detail);
            Assert.Null(failure.InnerException);
        }
    }

    internal static (AssistantMessageEvent Reply, JsonElement Wire) FinalEvent(Dictionary<string, object?> data)
    {
        var wire = JsonSerializer.SerializeToElement(new { type = "assistant.message", id = Guid.NewGuid(),
            parentId = (string?)null, timestamp = DateTimeOffset.UtcNow, data });
        return (Assert.IsType<AssistantMessageEvent>(SessionEvent.FromJson(wire.GetRawText())), wire);
    }

    [Theory]
    [InlineData("""{"provider":"openai-responses"}""", false)]
    [InlineData("""{"provider":"openai-responses","items":[],"rawContentBlocks":[],"functionCallNamespaces":{}}""", false)]
    [InlineData("""{"provider":"openai-responses","items":[{}]}""", true)]
    [InlineData("""{"provider":"openai-responses","rawContentBlocks":[{"type":"future"}]}""", true)]
    [InlineData("""{"provider":"openai-responses","advisorModel":"other"}""", true)]
    [InlineData("""{"provider":"openai-responses","functionCallNamespaces":{"call":"other"}}""", true)]
    [InlineData("""{"provider":"openai-responses","futureToolCount":1}""", true)]
    [InlineData("""{"provider":"unknown-provider"}""", true)]
    public async Task OnlyVerifiedNeutralServerToolMetadataCanAccompanyFinalText(string container, bool reject)
    {
        var selection = new InferenceSelection("gpt-6.2-sol", "max");
        var (reply, wire) = FinalEvent(new() { ["messageId"] = "m", ["model"] = selection.Model,
            ["content"] = """{"groups":[]}""", ["serverTools"] = JsonDocument.Parse(container).RootElement });
        Assert.NotNull(reply.Data.ServerTools); // v0.9.0 rejected even the runtime's provider-only marker.
        Task<string> Read() => CopilotSdk.FinalText(selection, reply, false, _ => Task.FromResult<IReadOnlyList<JsonElement>>([wire]),
            _ => throw new InvalidOperationException("The final event has explicit model attribution."), default);
        if (reject) Assert.Equal(InferenceOutputStage.ToolActivity, (await Assert.ThrowsAsync<InferenceFailure>(Read)).OutputStage);
        else Assert.Equal(reply.Data.Content, await Read());
    }

    [Fact]
    public async Task EarlierMarkedAssistantFramesMustAlsoHaveVerifiedEmptyToolMetadata()
    {
        var selection = new InferenceSelection("fixture", null);
        var data = new Dictionary<string, object?> { ["model"] = selection.Model, ["messageId"] = "m", ["content"] = "{}",
            ["serverTools"] = new { provider = "openai-responses", newField = "unknown" } };
        var earlier = FinalEvent(data);
        data["serverTools"] = new { provider = "openai-responses" };
        var final = FinalEvent(data);
        var failure = await Assert.ThrowsAsync<InferenceFailure>(() => CopilotSdk.FinalText(selection, final.Reply, false,
            _ => Task.FromResult<IReadOnlyList<JsonElement>>([earlier.Wire, final.Wire]), _ => throw new InvalidOperationException(),
            default, [earlier.Reply.Id, final.Reply.Id]));
        Assert.Equal(InferenceOutputStage.ToolActivity, failure.OutputStage);
    }

    [Fact]
    public async Task OptionalFinalModelNeedsFreshExactAttestationAndCannotMaskAnExplicitMismatch()
    {
        var selection = new InferenceSelection("gpt-6.2-sol", "max");
        var data = new Dictionary<string, object?> { ["messageId"] = "m", ["content"] = """{"fixture":true}""" };
        var verified = 0;
        Task<string> Read(Func<CancellationToken, Task> attest) => CopilotSdk.FinalText(selection, FinalEvent(data).Reply, false,
            _ => throw new InvalidOperationException("No tool metadata requires a journal read."), attest, default);
        Assert.Equal(data["content"], await Read(_ => { verified++; return Task.CompletedTask; }));
        Assert.Equal(1, verified);
        var denied = await Assert.ThrowsAsync<DiaryFailure>(() => Read(ct => CopilotSdk.RequireExactModel(selection,
            _ => Task.FromResult(new CurrentModel { ModelId = selection.Model, ReasoningEffort = "low" }),
            (_, _) => throw new InvalidOperationException("Do not reconcile conflicting policy."), ct)));
        Assert.Equal("copilot_selection_conflict", denied.Code);
        data["model"] = "other-model";
        Assert.Equal(denied.Code, (await Assert.ThrowsAsync<DiaryFailure>(() => Read(_ =>
            throw new InvalidOperationException("A conflicting model cannot be excused by rechecking.")))).Code);
    }

    [Theory]
    [InlineData("tool-event")]
    [InlineData("tool-request")]
    [InlineData("no-final-event")]
    [InlineData("reasoning-only")]
    [InlineData("partial-chunk")]
    [InlineData("commentary")]
    [InlineData("unmatched-raw-event")]
    public async Task NonFinalOrToolUsingRepliesCannotYieldText(string reason)
    {
        var selection = new InferenceSelection("synthetic-model", null);
        var data = new Dictionary<string, object?> { ["messageId"] = "m", ["model"] = selection.Model, ["content"] = "{}" };
        if (reason == "tool-request") data["toolRequests"] = new[] { new { toolCallId = "id", name = "fixture" } };
        if (reason == "reasoning-only") { data["content"] = " "; data["reasoningText"] = "{}"; }
        if (reason == "partial-chunk") { data["chunkCount"] = 2; data["chunkIndex"] = 0; }
        if (reason == "commentary") data["phase"] = "commentary";
        if (reason == "unmatched-raw-event") data["serverTools"] = new { provider = "openai-responses" };
        var reply = reason == "no-final-event" ? null : FinalEvent(data).Reply;
        var failure = await Assert.ThrowsAsync<InferenceFailure>(() => CopilotSdk.FinalText(selection, reply, reason == "tool-event",
            _ => Task.FromResult<IReadOnlyList<JsonElement>>([FinalEvent(data).Wire]), _ => throw new InvalidOperationException(), default));
        Assert.Equal(reason switch { "tool-event" or "tool-request" => InferenceOutputStage.ToolActivity,
            "unmatched-raw-event" => InferenceOutputStage.Envelope, _ => InferenceOutputStage.NoFinalText }, failure.OutputStage);
    }

    [Fact]
    public void ModelCatalogCannotRelabelUnqualifiedModelsOrInventVisionAndReasoning()
    {
        var model = NewModel("exact-model");
        var limits = model.Capabilities.Limits!;
        var supports = model.Capabilities.Supports!;
        var text = CopilotSdk.ToModel(model)!;
        Assert.Equal("exact-model", text.Info.Id);
        Assert.True(text.Info.SupportsCompletion);
        Assert.False(text.Info.SupportsVision);
        Assert.Empty(text.Info.ReasoningEfforts);
        Assert.Null(CopilotSdk.ToModel(NewModel("auto")));
        Assert.Null(CopilotSdk.ToModel(NewModel("not/a/model")));

        supports.Vision = true;
        supports.ReasoningEffort = true;
        limits.Vision = new() { MaxPromptImages = 1, MaxPromptImageSize = 1200, SupportedMediaTypes = ["image/png"] };
        model.SupportedReasoningEfforts = ["high", "unknown", "high"];
        var pngOnly = CopilotSdk.ToModel(model)!;
        Assert.False(pngOnly.Info.SupportsVision);
        Assert.Equal(new[] { "high" }, pngOnly.Info.ReasoningEfforts);
        limits.Vision!.SupportedMediaTypes = ["image/jpeg"];
        model.SupportedReasoningEfforts!.Add("max");
        var photo = CopilotSdk.ToModel(model)!;
        Assert.True(photo.Info.SupportsVision);
        Assert.Equal(1200, photo.MaxJpegBytes);
        Assert.Equal(new[] { "high", "max" }, photo.Info.ReasoningEfforts);

        model.Policy = new() { State = ModelPolicyState.Disabled, Terms = "Opt in must occur elsewhere." };
        Assert.Null(CopilotSdk.ToModel(model));
        model.Policy = null;
        limits.MaxOutputTokens = 0;
        Assert.Null(CopilotSdk.ToModel(model));

        static Model NewModel(string id) => new()
        {
            Id = id, Name = "Synthetic Model",
            Capabilities = new()
            {
                Supports = new(),
                Limits = new() { MaxContextWindowTokens = 8192, MaxOutputTokens = 2048 }
            }
        };
    }
}
