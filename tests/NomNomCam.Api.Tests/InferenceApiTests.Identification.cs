using System.Diagnostics;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    [IdentificationFact]
    public async Task PinnedPublicPlatesThroughAuthenticatedAnalyze()
    {
        var arm = Environment.GetEnvironmentVariable("NOMNOMCAM_TEST_PHOTO_ID_ARM");
        var manifest = JsonSerializer.Deserialize<JsonElement>(Example("photo-identification.v1"));
        var fixtures = manifest.GetProperty("cases").EnumerateArray().ToList();
        if (arm is "diagnostic" or "challenger")
            fixtures.Add(JsonSerializer.Deserialize<JsonElement>(Example("photo-identification.v2")).GetProperty("holdback"));
        var model = Text(manifest, "model");
        using var relay = new IdentificationRelay();
        using var site = new IdentityTestSite();
        using var app = site.StartWith(services =>
        {
            services.RemoveAll<ILocalInference>();
            services.AddSingleton<ILocalInference>(sp => new OllamaAdapter(new HttpClient(relay, disposeHandler: false)
                { Timeout = Timeout.InfiniteTimeSpan }, sp.GetRequiredService<ProposalContracts>()));
        }, [.. Config.Select(row => row.Item1 == Prefix + "Profiles:test:Model" ? (row.Item1, model) : row),
            (Prefix + "Profiles:test:Digest", Text(manifest, "digest"))]);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        using var publicFiles = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
        { Timeout = TimeSpan.FromSeconds(30), MaxResponseContentBufferSize = PhotoUpload.MaxImageBytes };
        publicFiles.DefaultRequestHeaders.UserAgent.ParseAdd("NomNomCam-public-fixture-qualification/1.0");
        var failures = new List<string>();
        var evaluated = 0;
        var only = Environment.GetEnvironmentVariable("NOMNOMCAM_PHOTO_ID_CASE");
        Assert.True(only is null or "A" or "B" or "C");
        foreach (var fixture in fixtures)
        {
            var id = Text(fixture, "id");
            if (only is not null && id != only || arm == "diagnostic" && id == "A") continue;
            evaluated++;
            // Only download these pinned public files. Neither their titles nor URLs enter the app request.
            var url = new Uri(Text(fixture, "url"));
            Assert.Equal(("https", id == "C" ? "storage.googleapis.com" : "upload.wikimedia.org"), (url.Scheme, url.Host));
            var media = fixture.TryGetProperty("media", out var type) ? type.GetString()! : "image/jpeg";
            byte[] bytes;
            if (Environment.GetEnvironmentVariable("NOMNOMCAM_PUBLIC_PHOTO_ID_CACHE") is { Length: > 0 } cache)
            {
                var file = new FileInfo(Path.Combine(cache, Text(fixture, "sha256") + (media == "image/png" ? ".png" : ".jpg")));
                Assert.Equal(fixture.GetProperty("bytes").GetInt64(), file.Length);
                bytes = await File.ReadAllBytesAsync(file.FullName);
            }
            else
                bytes = await publicFiles.GetByteArrayAsync(url);
            Assert.Equal(fixture.GetProperty("bytes").GetInt32(), bytes.Length);
            Assert.Equal(Text(fixture, "sha256"), Hash(bytes));
            if (fixture.TryGetProperty("stillBytes", out var length))
            {
                bytes = bytes[..length.GetInt32()];
                Assert.Equal(Text(fixture, "stillSha256"), Hash(bytes));
            }
            using var upload = new PhotoUpload(1, media, new MemoryStream(bytes, 0, bytes.Length, writable: true, publiclyVisible: true));
            relay.ExpectImage = Hash(upload.Sanitize(default).Span);
            relay.ChatCalls = 0;
            var clock = Stopwatch.StartNew();
            using var response = await Photo(browser, path, bytes, media);
            clock.Stop();
            report.WriteLine($"CONTROL {arm}/{id} status={(int)response.StatusCode} seconds={clock.Elapsed.TotalSeconds:F2} " +
                $"calls={relay.ChatCalls} image={relay.ExpectImage} settings={relay.Settings} prompt={relay.Prompt}");
            Assert.Equal(1, relay.ChatCalls);
            Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
            await AssertNoMeal(browser);
            if (response.StatusCode != HttpStatusCode.OK)
            {
                failures.Add($"{id}: HTTP {(int)response.StatusCode}");
                continue;
            }
            var result = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
            Assert.Equal("photo-proposal.v1", Text(result, "schemaVersion"));
            if (Text(result, "decision") != "proposal")
            {
                failures.Add($"{id}: no proposal");
                continue;
            }
            var preview = result.GetProperty("preview");
            var checkedSource = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/nutrition-review",
                new DraftNutritionReviewInputV1(1, Source(result))));
            Assert.True(JsonElement.DeepEquals(preview, checkedSource.GetProperty("preview")));
            var issues = result.TryGetProperty("nutritionEstimateIssues", out var notices)
                ? notices.EnumerateArray().ToDictionary(n => Text(n, "itemId"), n => Text(n, "status")) : [];
            var rows = preview.Deserialize<DiaryDocument>(ProposalContracts.StrictJson)!.Items;
            var photo = result.GetProperty("proposal").Deserialize<PhotoProposalV1>(ProposalContracts.StrictJson)!;
            var i = 0;
            var groups = photo.Groups.Select(group => new
            {
                group.Label, rows = group.Components.Select(c =>
                {
                    var rawEstimate = relay.RawEstimates[i];
                    var row = rows[i++];
                    return new { c.Name, c.Preparation, c.Placement, c.Role, row.Included, row.Portion, row.Nutrition,
                        origin = row.Origins.KcalMilli.Kind, source = row.Food?.FoodId, rawEstimate, estimateIssue = issues.GetValueOrDefault(row.Id) };
                }).ToArray()
            }).ToArray();
            Assert.Equal(rows.Count, i);
            Assert.Equal(rows.Count, relay.RawEstimates.Length);
            report.WriteLine("PREVIEW " + JsonSerializer.Serialize(new { arm, id, groups, photo.Questions, photo.Assumptions,
                generation = relay.Generation, format = relay.Format,
                coverage = preview.GetProperty("nutritionCoverage") }, ProposalContracts.StrictJson));
        }
        Assert.True(evaluated > 0, "Select a fixture available in this arm.");
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        Assert.Empty(failures);
    }

    private static string Hash(ReadOnlySpan<byte> bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    private sealed class IdentificationFactAttribute : FactAttribute
    {
        public IdentificationFactAttribute()
        {
            if (Environment.GetEnvironmentVariable("NOMNOMCAM_TEST_PHOTO_ID_ARM") is not ("baseline" or "candidate" or "diagnostic" or "challenger"))
                Skip = "Opt in to one public, pinned fixture pair on the authorized local Qwen relay.";
        }
    }

    private sealed class IdentificationRelay : HttpMessageHandler
    {
        private readonly HttpClient local = OllamaAdapter.CreateClient();
        internal string? ExpectImage, Settings, Prompt, Generation, Format;
        internal string[] RawEstimates = [];
        internal int ChatCalls;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var uri = request.RequestUri!;
            Assert.Equal(("http", "127.0.0.1", 11434), (uri.Scheme, uri.Host, uri.Port));
            Assert.Contains(uri.AbsolutePath, new[] { "/api/tags", "/api/show", "/api/chat" });
            if (uri.AbsolutePath == "/api/chat")
            {
                Assert.Equal(1, ++ChatCalls); // Never forward a retry for an arm.
                var payload = JsonSerializer.Deserialize<JsonElement>(await request.Content!.ReadAsByteArrayAsync(ct));
                var messages = payload.GetProperty("messages");
                Assert.Equal(2, messages.GetArrayLength());
                var image = Assert.Single(messages[1].GetProperty("images").EnumerateArray());
                Assert.Equal(ExpectImage, Hash(image.GetBytesFromBase64()));
                Assert.Equal(new[] { "content", "images", "role" }, messages[1].EnumerateObject().Select(p => p.Name).Order());
                var config = new[] { "model", "stream", "think", "format", "options" }.ToDictionary(key => key, payload.GetProperty);
                var settings = Hash(JsonSerializer.SerializeToUtf8Bytes(config));
                Assert.Equal(Settings ?? settings, settings);
                Settings = settings;
                Format = Hash(JsonSerializer.SerializeToUtf8Bytes(config["format"]));
                config.Remove("format");
                Generation = Hash(JsonSerializer.SerializeToUtf8Bytes(config));
                var prompt = Hash(Encoding.UTF8.GetBytes(Text(messages[0], "content") + "\n" + Text(messages[1], "content")));
                Assert.Equal(Prompt ?? prompt, prompt);
                Prompt = prompt;
            }
            using var forward = new HttpRequestMessage(request.Method, uri) { Content = request.Content };
            var response = await local.SendAsync(forward, HttpCompletionOption.ResponseHeadersRead, ct);
            if (uri.AbsolutePath == "/api/chat" && response.IsSuccessStatusCode)
            {
                // Observe field presence only on these hash-pinned public controls. Do not store the raw response.
                await response.Content.LoadIntoBufferAsync(96 * 1024, ct);
                try
                {
                    var envelope = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsByteArrayAsync(ct));
                    var raw = JsonSerializer.Deserialize<JsonElement>(Text(envelope.GetProperty("message"), "content"));
                    RawEstimates = raw.GetProperty("groups").EnumerateArray().SelectMany(group =>
                        group.GetProperty("components").EnumerateArray().Select(row =>
                            !row.TryGetProperty("nutritionEstimate", out var value) ? "omitted" :
                            value.ValueKind == JsonValueKind.Null ? "null" : value.ValueKind == JsonValueKind.Object ? "object" : "other")).ToArray();
                }
                catch (Exception ex) when (ex is JsonException or InvalidOperationException or KeyNotFoundException)
                {
                    RawEstimates = []; // Let the real adapter/validator classify an invalid envelope or proposal.
                }
            }
            return response;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) local.Dispose();
            base.Dispose(disposing);
        }
    }
}
