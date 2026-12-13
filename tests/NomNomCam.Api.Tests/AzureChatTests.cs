using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Inference;
using Xunit;

namespace NomNomCam.Api.Tests;

internal sealed class AzureWire(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send) : HttpMessageHandler
{
    internal const string Origin = "https://fixture.openai.azure.com", Key = "synthetic-operator-test-key", Model = "gpt-6.2-sol";
    internal const string FoundryResource = "fixture-foundry", FoundryOrigin = "https://" + FoundryResource + ".services.ai.azure.com";
    internal int Calls { get; private set; }
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
    {
        Calls++;
        return send(request, cancellation);
    }

    internal static HttpResponseMessage Reply(string text, bool responses)
    {
        // Azure's reported product/version need not be the operator's deployment alias.
        const string model = "underlying-model-version";
        var mid = text.Length / 2;
        return new(HttpStatusCode.OK) { Content = responses ? JsonContent.Create(new { model, status = "completed", output = new object[] {
            new { type = "reasoning", summary = Array.Empty<object>() },
            new { type = "message", status = "completed", role = "assistant", phase = "commentary", content = new[] {
                new { type = "output_text", text = "Intermediate text is not the final answer." } } },
            new { type = "message", status = "completed", role = "assistant", content = new[] {
                new { type = "output_text", text = text[..mid] }, new { type = "output_text", text = text[mid..] } } } } }) :
            JsonContent.Create(new { model, choices = new[] { new { finish_reason = "stop", message = new { role = "assistant", content = text } } } }) };
    }

    internal static AzureChatSettings Settings(string model = Model, string version = "2025-01-01-preview", string endpoint = Origin,
        string resource = "derived", string key = Key, string mode = "") => new(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> {
            ["NomNomCam:Azure:Deployment"] = model, ["NomNomCam:Azure:ApiVersion"] = version, ["NomNomCam:Azure:Endpoint"] = endpoint,
            ["NomNomCam:Azure:ResourceName"] = resource, ["NomNomCam:Azure:ApiKey"] = key, ["NomNomCam:Azure:ApiMode"] = mode
        }).Build());

    internal static InferenceSelection Select(string model = Model) => new(model, null, InferenceSelection.Azure);
}

public sealed class AzureChatTests
{
    private static readonly InferencePrompt Prompt = new("Review one meal.", """{"message":"fixture turn","rows":[]}""", 240,
        AdditionalSchema: """{"type":"object","required":["kind"]}""");

    [Theory]
    [InlineData("gpt-6.2-sol", "2025-01-01-preview", AzureWire.Origin, "", true, AzureWire.Origin + "/openai/v1/responses")]
    [InlineData("GPT-5.6-fast", "v1", "", "auto", true, "https://derived.openai.azure.com/openai/v1/responses")]
    [InlineData("gpt-60", "2025-01-01-preview", AzureWire.Origin + "/", "auto", false, AzureWire.Origin + "/openai/deployments/gpt-60/chat/completions?api-version=2025-01-01-preview")]
    [InlineData("my_deployment", "2024-10-21", "", "", false, "https://derived.openai.azure.com/openai/deployments/my_deployment/chat/completions?api-version=2024-10-21")]
    [InlineData("my-deployment", "", AzureWire.Origin, "", false, AzureWire.Origin + "/openai/v1/chat/completions")]
    [InlineData("my-deployment", "v1", "https://fixture.cognitiveservices.azure.com", "", false, "https://fixture.cognitiveservices.azure.com/openai/v1/chat/completions")]
    [InlineData("my-deployment", "", "https://fixture.cognitiveservices.azure.com", "", false, "https://fixture.cognitiveservices.azure.com/openai/deployments/my-deployment/chat/completions?api-version=2025-01-01-preview")]
    [InlineData("alias", "2025-01-01-preview", AzureWire.FoundryOrigin + "/", "responses", true, AzureWire.FoundryOrigin + "/openai/v1/responses")]
    [InlineData("gpt-6", "", AzureWire.FoundryOrigin, "chat-completions", false, AzureWire.FoundryOrigin + "/openai/v1/chat/completions")]
    public async Task PostsOneBoundedJsonTurnWithOperatorCredentialsToTheExactTransport(string model, string version, string endpoint, string mode, bool responses, string expected)
    {
        const string final = """{"kind":"mealContents","row":"","targetText":"","valueText":""}""";
        var wire = new AzureWire(async (request, ct) =>
        {
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal(expected, request.RequestUri!.AbsoluteUri);
            Assert.Equal(AzureWire.Key, Assert.Single(request.Headers.GetValues("api-key")));
            Assert.Null(request.Headers.Authorization);
            var raw = await request.Content!.ReadAsStringAsync(ct);
            Assert.DoesNotContain(AzureWire.Key, raw);
            using var json = JsonDocument.Parse(raw);
            var body = json.RootElement;
            Assert.Equal(model, body.GetProperty("model").GetString());
            Assert.False(body.GetProperty("stream").GetBoolean());
            var format = responses ? body.GetProperty("text").GetProperty("format") : body.GetProperty("response_format");
            Assert.Equal("json_object", format.GetProperty("type").GetString());
            Assert.InRange(body.GetProperty(responses ? "max_output_tokens" : "max_completion_tokens").GetInt32(), 240, 4096);
            if (responses) Assert.False(body.GetProperty("store").GetBoolean());
            Assert.False(body.TryGetProperty(responses ? "messages" : "input", out _));
            foreach (var key in new[] { "tools", "temperature", "max_tokens", "previous_response_id", "conversation", "reasoning_effort" })
                Assert.False(body.TryGetProperty(key, out _), key);
            var messages = body.GetProperty(responses ? "input" : "messages");
            Assert.Equal(new[] { "system", "user" }, messages.EnumerateArray().Select(m => m.GetProperty("role").GetString()));
            Assert.Contains(Prompt.AdditionalSchema!, messages[0].GetProperty("content").GetString());
            Assert.Equal(Prompt.User, messages[1].GetProperty("content").GetString());
            return AzureWire.Reply(final, responses);
        });
        var checks = 0;
        await using var adapter = new AzureChatRequest(AzureWire.Settings(model, version, endpoint, mode: mode), new(wire), _ => { checks++; return Task.CompletedTask; });
        Assert.Equal(final, await adapter.Complete(AzureWire.Select(model), Prompt, default));
        Assert.Equal((2, 1), (checks, wire.Calls));
    }

    [Theory]
    [InlineData("", "https://fixture.openai.azure.com/private", "valid", "v1")]
    [InlineData("bad/name", AzureWire.Origin, "valid", "v1")]
    [InlineData("ok", "https://fixture.openai.azure.com:8443", "valid", "v1")]
    [InlineData("ok", "https://name:secret@fixture.openai.azure.com", "valid", "v1")]
    [InlineData("ok", "https://fixture.openai.azure.com/?key=sentinel", "valid", "v1")]
    [InlineData("ok", "https://fixture.openai.azure.com/../", "valid", "v1")]
    [InlineData("ok", "https://fixture.openai.azure.com.evil.test", "valid", "v1")]
    [InlineData("ok", "https://nested.fixture.services.ai.azure.com", "valid", "v1")]
    [InlineData("ok", "https://-fixture.services.ai.azure.com", "valid", "v1")]
    [InlineData("ok", "https://fixture.services.ai.azure.com.evil.test", "valid", "v1")]
    [InlineData("ok", AzureWire.FoundryOrigin + ":443", "valid", "v1")]
    [InlineData("ok", "http://fixture.openai.azure.com", "valid", "v1")]
    [InlineData("ok", "", "two.labels", "v1")]
    [InlineData("ok", AzureWire.Origin, "", "2025-02-31-preview")]
    [InlineData("ok", AzureWire.Origin, "", "v1?select=anything")]
    public void InvalidConfigurationDoesNotExposeCallerInputOrFallBack(string model, string endpoint, string resource, string version)
    {
        var config = AzureWire.Settings(model, version, endpoint, resource);
        Assert.Equal("azure_misconfigured", config.Status.Code);
        Assert.Null(config.Status.Deployment);
        Assert.DoesNotContain("sentinel", config.Status.Guidance);
        Assert.DoesNotContain("fixture.openai.azure.com", config.Status.Guidance);
        Assert.DoesNotContain(AzureWire.Key, JsonSerializer.Serialize(config.Status));
        Assert.Equal(config.Status.Code, Assert.Throws<DiaryFailure>(() => config.Require(AzureWire.Select())).Code);
    }

    [Theory]
    [InlineData(true, """{"status":"incomplete","output":[]}""")]
    [InlineData(true, """{"status":"completed","output":[{"type":"message","status":"completed","role":"assistant","content":[{"type":"refusal","refusal":"No"}]}]}""")]
    [InlineData(true, """{"status":"completed","output":[{"type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"{}"}]},{"type":"function_call"}]}""")]
    [InlineData(true, """{"status":"completed","output":[{"type":"reasoning","summary":[]}]}""")]
    [InlineData(true, """{"status":"completed","output":[{"type":"message","status":"completed","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"{}"}]}]}""")]
    [InlineData(true, """{"status":"incomplete","status":"completed","output":[]}""")]
    [InlineData(false, """{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"{}","refusal":"No"}}]}""")]
    [InlineData(false, """{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"{}","tool_calls":[{}]}}]}""")]
    [InlineData(false, """{"choices":[{"finish_reason":"length","message":{"role":"assistant","content":"{}"}}]}""")]
    [InlineData(false, """{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","tool_calls":[{}]}}]}""")]
    [InlineData(false, """{"choices":[false]}""")]
    [InlineData(false, """{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"\uD800"}}]}""")]
    [InlineData(false, "not JSON")]
    public async Task RejectsRefusedTruncatedToolAndMalformedResults(bool responses, string envelope)
    {
        var wire = new AzureWire((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(envelope) }));
        var model = responses ? AzureWire.Model : "alias";
        await using var adapter = new AzureChatRequest(AzureWire.Settings(model), new(wire), _ => Task.CompletedTask);
        var error = await Assert.ThrowsAsync<InferenceFailure>(() => adapter.Complete(AzureWire.Select(model), Prompt, default));
        Assert.Equal(InferenceReason.InvalidOutput, error.Reason);
        Assert.Equal(1, wire.Calls);
    }

    [Theory]
    [InlineData("ordinary", 401, 503, "azure_authentication_failed")]
    [InlineData("gpt-6", 403, 403, "azure_access_denied")]
    [InlineData("ordinary", 429, 429, "azure_rate_limited")]
    [InlineData("gpt-5.6", 504, 504, "azure_timeout")]
    [InlineData("ordinary", 307, 503, "azure_unavailable")]
    [InlineData("gpt-6", 500, 503, "azure_unavailable")]
    public async Task MapsOnlyUpstreamStatusAndNeverRetries(string model, int upstream, int status, string code)
    {
        var wire = new AzureWire((_, _) => Task.FromResult(new HttpResponseMessage((HttpStatusCode)upstream)
            { Content = new StringContent("PRIVATE_PROVIDER_DIAGNOSTIC"), Headers = { Location = new("https://wrong.test/") } }));
        await using var adapter = new AzureChatRequest(AzureWire.Settings(model), new(wire), _ => Task.CompletedTask);
        var error = await Assert.ThrowsAsync<DiaryFailure>(() => adapter.Complete(AzureWire.Select(model), Prompt, default));
        Assert.Equal((status, code), (error.Status, error.Code));
        Assert.DoesNotContain("PRIVATE_PROVIDER_DIAGNOSTIC", error.Message);
        Assert.DoesNotContain(AzureWire.Key, error.Message);
        Assert.Equal(1, wire.Calls);
    }

    [Fact]
    public async Task EnforcesStreamingBodyLimitAndPropagatesCancellation()
    {
        using var cancel = new CancellationTokenSource();
        var wire = new AzureWire((_, ct) =>
        {
            cancel.Cancel();
            ct.ThrowIfCancellationRequested();
            throw new InvalidOperationException("Cancellation was not passed to transport");
        });
        await using var adapter = new AzureChatRequest(AzureWire.Settings(), new(wire), _ => Task.CompletedTask);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => adapter.Complete(AzureWire.Select(), Prompt, cancel.Token));
        var large = new AzureWire((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContent(new NonSeekableBody(Encoding.UTF8.GetBytes(new string(' ', 65537))))
        }));
        await using var limited = new AzureChatRequest(AzureWire.Settings(), new(large), _ => Task.CompletedTask);
        var error = await Assert.ThrowsAsync<InferenceFailure>(() => limited.Complete(AzureWire.Select(), Prompt, default));
        Assert.Equal(InferenceOutputStage.ResponseLimit, error.OutputStage);
    }

    private sealed class NonSeekableBody(byte[] bytes) : MemoryStream(bytes) { public override bool CanSeek => false; }

    [Fact]
    public void ActualAzureTransportNeverFollowsRedirectsOrUsesAmbientCredentials()
    {
        var services = new ServiceCollection();
        AzureChatRequest.Register(services);
        using var provider = services.BuildServiceProvider();
        var handler = provider.GetRequiredService<IHttpMessageHandlerFactory>().CreateHandler(AzureChatRequest.ClientName);
        while (handler is DelegatingHandler layer) handler = layer.InnerHandler!;
        var sockets = Assert.IsType<SocketsHttpHandler>(handler);
        Assert.False(sockets.AllowAutoRedirect);
        Assert.False(sockets.UseProxy);
        Assert.False(sockets.UseCookies);
        Assert.Null(sockets.Credentials);
        Assert.Null(sockets.ActivityHeadersPropagator);
    }
}
