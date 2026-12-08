using Microsoft.Copilot;
using Microsoft.Copilot.Rpc;
using NomNomCam.Api.Inference;
using Xunit;

#pragma warning disable MCPSDK001 // Assert isolation controls in the pinned SDK.

namespace NomNomCam.Api.Tests;

public sealed class CopilotSdkTests
{
    [Fact]
    public async Task OutboundSdkConfigurationCannotDiscoverToolsOrUseStoredUserCredentials()
    {
        var client = CopilotSdk.ClientOptions("SyntheticApp", "ghu_synthetic_test_token");
        Assert.Equal(CopilotClientMode.Empty, client.Mode);
        Assert.IsType<InProcessRuntimeConnection>(client.Runtime);
        Assert.False(client.GitHub.UseLoggedInUser);
        Assert.Equal("ghu_synthetic_test_token", client.GitHub.Token);
        Assert.Equal(CopilotLogLevel.None, client.Observability.LogLevel);
        Assert.Equal("DIRECT", await client.Network!.ResolveProxy!(null!, default));
        Assert.Null(await client.Network.AuthenticateNegotiate!(null!, default));
        Assert.Null(await client.Network.AuthenticateBasic!(null!, default));
        Assert.Empty(client.Plugins.BuiltinDirectories!);
        Assert.False(client.SessionFs!.Capabilities!.Binary);
        Assert.False(client.SessionFs.Capabilities.Sqlite);

        var prompt = new InferencePrompts(new()).ReadRecipeText("1 cup cooked rice");
        var options = CopilotSdk.SessionOptions(new("explicit-model", "max"), prompt, client.GitHub.Token!);
        Assert.Equal("explicit-model", options.Model);
        Assert.Equal("max", options.Inference.ReasoningEffort);
        Assert.False(options.EnableConfigDiscovery);
        Assert.False(options.Git.EnableHostGitOperations);
        Assert.False(options.Filesystem.TrackFileChanges);
        Assert.Empty(options.Filesystem.AdditionalDirectories!);
        Assert.False(options.Hooks.EnableRepositoryHooks);
        Assert.False(options.Extensions.Enabled);
        Assert.Empty(options.Tools.AvailableTools!);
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
        var files = options.State.CreateSessionFsProvider!;
        Assert.NotSame(files(null!), files(null!));
        Assert.Equal(SystemMessageMode.Replace, options.SystemMessage!.Mode);
        Assert.Contains("recipe-extraction", options.SystemMessage.Content);
        var deny = options.Permissions.OnRequest!;
        Assert.IsType<PermissionDecisionReject>(await deny(null!, null!));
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
