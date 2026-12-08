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
        Assert.Equal("copilot_unavailable", failure.Code);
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
        Assert.Equal("copilot_unavailable", failure.Code);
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
        Assert.Equal("copilot_model_unavailable", failure.Code);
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
            Assert.Equal("copilot_model_unavailable", (await Assert.ThrowsAsync<DiaryFailure>(Check)).Code);
        Assert.Equal(exactIntersection ? new[] { "managed", "narrow", "managed" } : ["managed", "narrow"], trace);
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
