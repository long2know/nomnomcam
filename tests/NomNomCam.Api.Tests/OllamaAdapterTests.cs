using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using Xunit;
using static NomNomCam.Api.Tests.InferenceApiTests;

namespace NomNomCam.Api.Tests;

public sealed class OllamaAdapterTests
{
    private static readonly OllamaProfile Profile = new("test", new("http://127.0.0.1:11434"), "local-model:small", Digest);

    [Fact]
    public async Task InstalledDigestAndShowGateVisionAndRejectRemoteModels()
    {
        var responses = new ReplyHandler();
        using var provider = new OllamaAdapter(new HttpClient(responses), new ProposalContracts());
        var ct = CancellationToken.None;
        responses.Tags = """{"models":[]}""";
        await Fails(provider.Qualify(Profile, InferenceCapability.Vision, ct), InferenceReason.ModelNotInstalled);
        Assert.Single(responses.Requests);
        responses.Tags = $$"""{"models":[{"model":"{{Profile.Model}}","digest":"{{new string('b', 64)}}"}]}""";
        await Fails(provider.Qualify(Profile, InferenceCapability.Vision, ct), InferenceReason.DigestMismatch);
        Assert.Equal(2, responses.Requests.Count);
        responses.Tags = Tags();
        responses.Show = """{"capabilities":["completion"]}""";
        await Fails(provider.Qualify(Profile, InferenceCapability.Vision, ct), InferenceReason.VisionRequired);
        await provider.Qualify(Profile, InferenceCapability.Completion, ct);
        var showCall = responses.Requests.Last();
        Assert.Equal("/api/show", showCall.Path);
        Assert.Equal(Profile.Model, showCall.Body.GetProperty("model").GetString());
        responses.Show = """{"capabilities":["completion","vision"],"remote_host":"https://provider.invalid"}""";
        await Fails(provider.Qualify(Profile, InferenceCapability.Vision, ct), InferenceReason.ModelNotLocal);
        responses.Show = """{"capabilities":["completion","vision"]}""";
        await provider.Qualify(Profile, InferenceCapability.Vision, ct);
    }

    [Fact]
    public async Task WireFormatUsesThePublishedSchemasWithoutChatImagesToolsOrOwnerContext()
    {
        var contracts = new ProposalContracts();
        var responses = new ReplyHandler { Chat = ChatReply(Example("photo-proposal.v1")) };
        using var provider = new OllamaAdapter(new HttpClient(responses), contracts);
        var ct = CancellationToken.None;
        var profile = Profile with { Threads = 3 };
        byte[] image = [0xff, 0xd8, 0xff, 0xd9];
        var photo = await provider.AnalyzePhoto(profile, image, new(3), ct);
        Assert.NotEmpty(contracts.Read<PhotoProposalV1>(InferenceRoute.AnalyzePhoto, photo).Groups);
        var draft = DiaryEditor.Save(new("private draft title", "2026-12-05T00:00:00Z", new(2026, 12, 5),
            [new(true, new(1, "g"), Name: "Cooked rice"), new(true, new(1, "portion"), Name: "unrelated-private-name")]), "Etc/UTC");
        responses.Chat = ChatReply(Example("edit-proposal.v1"));
        var edit = await provider.ProposeEdit(profile, draft, "Change rice to 0.5 g.", new("setPortion", draft.Items[0].Id, new(0.5m, "g")), ct);
        Assert.Equal("setPortion", Assert.Single(contracts.Read<EditProposalV1>(InferenceRoute.ProposeEdit, edit).Operations!).Kind);

        Assert.Equal(2, responses.Requests.Count);
        var (p, t) = (responses.Requests[0], responses.Requests[1]);
        foreach (var request in responses.Requests)
        {
            Assert.Equal("/api/chat", request.Path);
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.False(request.Body.GetProperty("stream").GetBoolean());
            Assert.Equal(Profile.Model, request.Body.GetProperty("model").GetString());
            Assert.Equal(3, request.Body.GetProperty("options").GetProperty("num_thread").GetInt32());
            Assert.False(request.Body.TryGetProperty("tools", out _));
            Assert.False(request.Body.TryGetProperty("context", out _));
            Assert.Equal(2, request.Body.GetProperty("messages").GetArrayLength());
        }
        Assert.True(JsonElement.DeepEquals(contracts.Format(InferenceRoute.AnalyzePhoto), p.Body.GetProperty("format")));
        Assert.True(JsonElement.DeepEquals(contracts.Format(InferenceRoute.ProposeEdit), t.Body.GetProperty("format")));
        var photoUser = p.Body.GetProperty("messages")[1];
        Assert.Equal(Convert.ToBase64String(image), Assert.Single(photoUser.GetProperty("images").EnumerateArray()).GetString());
        Assert.DoesNotContain("private draft", p.Body.GetRawText(), StringComparison.Ordinal);
        var editUser = t.Body.GetProperty("messages")[1];
        Assert.False(editUser.TryGetProperty("images", out _));
        using var input = JsonDocument.Parse(editUser.GetProperty("content").GetString()!);
        Assert.Equal(draft.Items[0].Id, input.RootElement.GetProperty("itemId").GetString());
        var system = t.Body.GetProperty("messages")[0].GetProperty("content").GetString()!;
        Assert.Contains($"\"kind\":\"setPortion\",\"itemId\":\"{draft.Items[0].Id}\"", system, StringComparison.Ordinal);
        Assert.Contains("\"portion\":{\"quantity\":0.5,\"unit\":\"g\"}", system, StringComparison.Ordinal);
        Assert.DoesNotContain("unrelated-private-name", t.Body.GetRawText(), StringComparison.Ordinal);
        Assert.DoesNotContain("private draft", t.Body.GetRawText(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task ResponseEnvelopeIsBoundedAndDisallowsToolResponses()
    {
        var responses = new ReplyHandler { Chat = ChatReply(new string('x', 100 * 1024)) };
        using var provider = new OllamaAdapter(new HttpClient(responses), new ProposalContracts());
        var ct = CancellationToken.None;
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct), InferenceReason.InvalidOutput);
        responses.Chat = $$"""{"model":"{{Profile.Model}}","done":true,"message":{"role":"assistant","tool_calls":[],"content":"{}"} }""";
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct), InferenceReason.InvalidOutput);
        responses.Chat = $$"""{"model":"{{Profile.Model}}","done":true,"done_reason":"length","message":{"role":"assistant","thinking":"Unfinished.","content":""} }""";
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct), InferenceReason.InvalidOutput);
        responses.Chat = $$"""{"model":"{{Profile.Model}}","done":true,"remote_model":"other","message":{"role":"assistant","content":"{}"} }""";
        await Fails(provider.AnalyzePhoto(Profile, new byte[] { 1 }, new(1), ct), InferenceReason.ModelNotLocal);
        Assert.Equal(4, responses.Requests.Count);
    }

    [Fact]
    public async Task HostAcceptsOnlyTwoActiveAndTwoWaitingJobs()
    {
        var limits = InferenceLimits.Default with { Queue = TimeSpan.FromSeconds(15) };
        using var gate = new InferenceAdmission(new TestClock(), limits);
        var ct = CancellationToken.None;
        using var first = await gate.Enter("a", InferenceRoute.AnalyzePhoto, ct);
        using var second = await gate.Enter("b", InferenceRoute.ProposeEdit, ct);
        using var waiting = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var third = gate.Enter("c", InferenceRoute.AnalyzePhoto, waiting.Token);
        var fourth = gate.Enter("d", null, ct);
        Assert.False(third.IsCompleted);
        Assert.False(fourth.IsCompleted);
        var rejected = await Assert.ThrowsAsync<InferenceFailure>(() => gate.Enter("e", null, ct));
        Assert.Equal(InferenceReason.Busy, rejected.Reason);
        await waiting.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => third);
        first.Dispose();
        using var admitted = await fourth.WaitAsync(TimeSpan.FromSeconds(3), ct);
    }

    [Fact]
    public void MissingConfigurationDoesNotOptIntoEitherRoute()
    {
        var profiles = new InferenceProfiles(new ConfigurationBuilder().Build());
        Assert.Equal(InferenceReason.Disabled, profiles[InferenceRoute.AnalyzePhoto].Reason);
        Assert.Equal(InferenceReason.Disabled, profiles[InferenceRoute.ProposeEdit].Reason);
    }

    [Theory]
    [InlineData("3", true)]
    [InlineData("0", false)]
    [InlineData("17", false)]
    public void OperatorControlsOnlyABoundedWorkerCount(string threads, bool available)
    {
        var data = Config.ToDictionary(row => row.Item1, row => (string?)row.Item2);
        data.Add("NomNomCam:AI:Profiles:test:Threads", threads);
        var profiles = new InferenceProfiles(new ConfigurationBuilder().AddInMemoryCollection(data).Build());
        var chat = profiles[InferenceRoute.ProposeEdit];
        Assert.Equal(available ? InferenceReason.Ready : InferenceReason.Misconfigured, chat.Reason);
        if (available)
            Assert.Equal(3, chat.Profile!.Threads);
        else
            Assert.Null(chat.Profile);
    }

    private static async Task Fails(Task task, InferenceReason reason)
    {
        var error = await Assert.ThrowsAsync<InferenceFailure>(() => task);
        Assert.Equal(reason, error.Reason);
    }

    private static string ChatReply(string content) => JsonSerializer.Serialize(new
    {
        model = Profile.Model, done = true, message = new { role = "assistant", content }
    });

    private static string Tags() => $$"""{"models":[{"model":"{{Profile.Model}}","digest":"{{Profile.Digest}}"}]}""";

    private sealed class ReplyHandler : HttpMessageHandler
    {
        internal string Tags = OllamaAdapterTests.Tags();
        internal string Show = """{"capabilities":["completion","vision"]}""";
        internal string Chat = ChatReply("""{"question":"Which row?"}""");
        internal readonly List<WireRequest> Requests = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.AbsolutePath;
            using var json = JsonDocument.Parse(request.Content is null ? "{}" : await request.Content.ReadAsStringAsync(cancellationToken));
            Requests.Add(new(path, request.Method, json.RootElement.Clone()));
            return new(HttpStatusCode.OK)
            {
                Content = new StringContent(path switch
                {
                    "/api/tags" => Tags,
                    "/api/show" => Show,
                    "/api/chat" => Chat,
                    _ => throw new InvalidOperationException("Unexpected provider operation.")
                }, Encoding.UTF8, "application/json")
            };
        }
    }

    private sealed record WireRequest(string Path, HttpMethod Method, JsonElement Body);
}
