using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Inference;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ComparisonIsOnePrivateVisionTurnAndNeitherChoiceIsApplied(bool chooseA)
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        var log = new InferenceLog();
        using var app = site.StartWith(Services(fake, log: log), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Metadata = new(Description: "Private saved description") });
        var path = PathFor(draft);
        var jpeg = Encode(24, 24, SKEncodedImageFormat.Jpeg);
        byte[] comment = [0xff, 0xfe, 0, 9, .. "PRIVATE"u8];
        byte[] tagged = [.. jpeg[..2], .. comment, .. jpeg[2..]];
        ReadOnlyMemory<byte> sanitized = default;
        var (a, b) = await CandidatePair(fake, browser, path, tagged, image => sanitized = image.ToArray());
        var check = "Check the food names against what you recognize.";
        fake.Qualification = (capability, _) =>
        {
            Assert.Equal(InferenceCapability.Vision, capability);
            return Task.CompletedTask;
        };
        fake.Review = (image, candidates, _) =>
        {
            Assert.True(image.Span.SequenceEqual(sanitized.Span));
            Assert.True(image.Span.IndexOf("PRIVATE"u8) < 0);
            var user = JsonNode.Parse(ComparisonReview.User(candidates))!;
            var options = user["candidates"]!;
            Assert.Equal(new[] { "A", "B" }, options.AsObject().Select(pair => pair.Key));
            foreach (var (label, name) in new[] { ("A", "Red pepper"), ("B", "Green pepper") })
            {
                var row = Assert.Single(options[label]!.AsArray())!;
                Assert.Equal(new[] { "included", "name", "portion" }, row.AsObject().Select(pair => pair.Key).Order());
                Assert.Equal(name, (string?)row["name"]);
                Assert.Equal(1, (int)row["portion"]!["quantity"]!);
                Assert.Equal("piece", (string?)row["portion"]!["unit"]);
                Assert.True((bool)row["included"]!);
            }
            return Task.FromResult(JsonSerializer.Serialize(new ComparisonReviewV1("a", ComparisonReview.Names, [check]),
                ProposalContracts.StrictJson));
        };
        var result = await JsonAsync(Compare(browser, path, jpeg, Source(a), Source(b)));
        Assert.Equal(new[] { "checks", "reason", "recommendation" }, result.EnumerateObject().Select(p => p.Name).Order());
        Assert.Equal("a", Text(result, "recommendation"));
        Assert.Equal(ComparisonReview.Names, Text(result, "reason"));
        Assert.Equal(check, Assert.Single(result.GetProperty("checks").EnumerateArray()).GetString());
        Assert.Equal(3, fake.Generations);
        var logged = Assert.Single(log.Rows, row => Equals(row.Fields["SchemaVersion"], "comparison-review.v1"));
        Assert.Null(logged.Error);
        Assert.Equal(new[] { "ElapsedMs", "Outcome", "OutputStage", "RequestId", "SchemaVersion", "{OriginalFormat}" },
            logged.Fields.Keys.Order(StringComparer.Ordinal));
        foreach (var marker in new[] { Alice, "PRIVATE", "Red pepper", "Green pepper", "Synthetic lunch", "Private saved description",
            "Keep this note.", Text(draft, "draftId"), Text(a, "proposalToken"), Text(b, "proposalToken"), Convert.ToBase64String(sanitized.Span) })
            Assert.DoesNotContain(marker, logged.Message, StringComparison.Ordinal);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        await ProblemAsync(Compare(browser, path, jpeg, Source(a), Source(b)), HttpStatusCode.TooManyRequests, "ai_quota");
        Assert.Equal(3, fake.Qualifications);

        var selected = chooseA ? a : b;
        var saved = await Apply(browser, path, selected);
        Assert.Equal(selected.GetProperty("preview").GetRawText(), saved.GetProperty("document").GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task ComparisonRejectsWrongProofPhotoOwnerDraftRevisionExpiryAndReplaysBeforeModel()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var guest = IdentityTestSite.Browser(app);
        await guest.BootstrapAsync();
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var draft = await CreateDraftAsync(alice, Lunch);
        var path = PathFor(draft);
        var other = PathFor(await CreateDraftAsync(alice, Lunch));
        var bobsPath = PathFor(await CreateDraftAsync(bob, Lunch));
        var image = Encode(24, 24, SKEncodedImageFormat.Jpeg);
        var different = Encode(16, 16, SKEncodedImageFormat.Jpeg);
        var (first, second) = await CandidatePair(fake, alice, path, image);
        var (a, b) = (Source(first), Source(second));
        var legacyProtector = app.Services.GetRequiredService<IDataProtectionProvider>().CreateProtector("NomNomCam.DiaryProposalAcceptance.v1");
        var evidence = JsonNode.Parse(legacyProtector.Unprotect(a.ProposalToken))!.AsObject();
        Assert.True(evidence.Remove("photoBasis"));
        var legacy = a with { ProposalToken = legacyProtector.Protect(evidence.ToJsonString()) };
        var edit = Source(await JsonAsync(Chat(alice, path, Message(draft))));

        await ProblemAsync(Compare(guest, path, image, a, b), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(Compare(bob, path, image, a, b), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(Compare(alice, path, image, a, b, change: r => r.Headers.Remove("X-CSRF-Token")),
            HttpStatusCode.Forbidden, "invalid_csrf");
        await ProblemAsync(Compare(alice, path, image, a, b, change: r => r.Headers.Remove("Origin")),
            HttpStatusCode.Forbidden, "invalid_origin");
        await ProblemAsync(Compare(alice, path, image, a, b, change: r => r.Headers.Add("X-NomNomCam-Inference-Provider", "github-copilot")),
            HttpStatusCode.BadRequest, "invalid_inference_selection");
        await ProblemAsync(Compare(alice, path, image, a, b, change: Select("photo-one")), HttpStatusCode.ServiceUnavailable,
            "copilot_unavailable");
        await ProblemAsync(Compare(alice, path, image, a, a), HttpStatusCode.UnprocessableEntity, "duplicate_comparison_candidate");
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await InvalidProof(Compare(alice, path, image, a, b with { Document = b.Document with { Title = "Tampered" } }));
        await InvalidProof(Compare(alice, path, different, a, b));
        var foreignImage = Source(await JsonAsync(Photo(alice, path, different)));
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await InvalidProof(Compare(alice, path, image, a, foreignImage));
        await InvalidProof(Compare(alice, other, image, a, b));
        await InvalidProof(Compare(bob, bobsPath, image, a, b));
        await InvalidProof(Compare(alice, path, image, edit, b));
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await InvalidProof(Compare(alice, path, image, legacy, b));
        await InvalidProof(Compare(alice, path, image, a, b with { ProposalToken = new string('x', 8193) }));
        await ProblemAsync(Compare(alice, path, image, a, b, revision: 2), HttpStatusCode.Conflict, "draft_revision_conflict");
        Assert.Equal(4, fake.Qualifications); // Only three photo estimates and the edit.
        Assert.Equal(draft.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(alice);
        site.Clock.Advance(TimeSpan.FromMinutes(1));

        var saved = await JsonAsync(alice.SendAsync(HttpMethod.Patch, path, new
        {
            expectedRevision = 1, legacy.Document, legacy.ProposalToken
        }));
        Assert.Equal(first.GetProperty("preview").GetRawText(), saved.GetProperty("document").GetRawText());
        await ProblemAsync(Compare(alice, path, image, a, b), HttpStatusCode.Conflict, "draft_revision_conflict");
        await InvalidProof(Compare(alice, path, image, a, b, revision: 2));
        var (still, later) = await CandidatePair(fake, bob, bobsPath, image);
        site.Clock.Advance(TimeSpan.FromMinutes(15));
        await InvalidProof(Compare(bob, bobsPath, image, Source(still), Source(later)));
        Assert.Equal(6, fake.Qualifications);
        static Task InvalidProof(Task<HttpResponseMessage> request) =>
            ProblemAsync(request, HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
    }

    [Fact]
    public async Task HostedComparisonUsesOnlyTheSelectedVisionModelOnceAndNeverFallsBack()
    {
        using var site = new IdentityTestSite();
        var local = new FakeProvider { Photo = (_, _, _) => Task.FromResult(PepperEstimate("Red pepper")) };
        var sdk = new CopilotSpy { Generate = (_, _, _) => Task.FromResult(PepperEstimate("Green pepper")) };
        var credentials = new CredentialsSpy();
        using var app = site.StartWith(HostedServices(local, sdk, credentials), CopilotConfig);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Metadata = new(Description: "Private notebook description.") });
        var path = PathFor(draft);
        var jpeg = Encode(24, 24, SKEncodedImageFormat.Jpeg);
        var a = Source(await JsonAsync(Photo(browser, path, jpeg)));
        var b = Source(await JsonAsync(Photo(browser, path, jpeg, change: Select("photo-two"))));
        sdk.Generate = (_, _, _) => Task.FromResult(JsonSerializer.Serialize(new ComparisonReviewV1("b", ComparisonReview.Names, []),
            ProposalContracts.StrictJson));
        var result = await JsonAsync(Compare(browser, path, jpeg, a, b, change: Select("photo-one", "max")));
        Assert.Equal("b", Text(result, "recommendation"));
        Assert.Equal(ComparisonReview.Names, Text(result, "reason"));
        Assert.Equal(new[] { "photo-two", "photo-one" }, sdk.Turns.Select(turn => turn.Selection.Model));
        var (selection, prompt) = sdk.Turns[1];
        Assert.Equal("max", selection.Effort);
        Assert.Equal(sdk.Turns[0].Prompt.Image.ToArray(), prompt.Image.ToArray());
        var expected = new ComparisonCandidates([new("Red pepper", new(1, "piece"), true)], [new("Green pepper", new(1, "piece"), true)]);
        Assert.Equal(ComparisonReview.User(expected), prompt.User);
        Assert.Equal(ComparisonReview.System(new ProposalContracts()), prompt.System);
        foreach (var excluded in new[] { "Common tea", Alice, Text(draft, "draftId"), a.ProposalToken, b.ProposalToken,
            "Synthetic lunch", "Private notebook description.", "Vegetable curry", "Keep this note.", HostedToken, "photo-two", "photo-one" })
            Assert.DoesNotContain(excluded, prompt.System + prompt.User, StringComparison.Ordinal);
        Assert.Equal(2, sdk.Closed);

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await ProblemAsync(Compare(browser, path, jpeg, b, b, change: Select("photo-one")), HttpStatusCode.UnprocessableEntity,
            "duplicate_comparison_candidate");
        Assert.Equal(2, credentials.Owners.Count);
        await ProblemAsync(Compare(browser, path, jpeg, a, b, change: Select("chat-text")), HttpStatusCode.UnprocessableEntity,
            "copilot_vision_required");
        Assert.Equal(2, sdk.Turns.Count);
        sdk.Generate = (_, _, _) => throw CopilotInference.Unavailable();
        await ProblemAsync(Compare(browser, path, jpeg, a, b, change: Select("photo-two")), HttpStatusCode.ServiceUnavailable,
            "copilot_unavailable");
        Assert.Equal(3, sdk.Turns.Count);
        Assert.Equal("photo-two", sdk.Turns[2].Selection.Model);
        Assert.Equal(4, sdk.Closed);
        Assert.Equal(1, local.Qualifications);
        Assert.Equal(1, local.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    [Fact]
    public async Task ComparisonOnlyAcceptsTwoBoundedStrictJsonFieldsAndOneFile()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var path = PathFor(await CreateDraftAsync(browser, Lunch));
        var jpeg = Encode(24, 24, SKEncodedImageFormat.Jpeg);
        var (a, b) = await CandidatePair(fake, browser, path, jpeg);
        var pair = Source(a);
        string raw = JsonSerializer.Serialize(pair, ProposalContracts.StrictJson);
        foreach (var input in new (object? Source, Action<MultipartFormDataContent>? Extra)[]
        {
            (null, null),
            (new { pair.Document }, null),
            (new { pair.Document, pair.ProposalToken, history = "private" }, null),
            (raw.Insert(1, "\"proposalToken\":\"duplicate\","), null),
            (pair, body => body.Add(new StringContent(raw), "candidateB")),
            (pair, body => body.Add(new StringContent(raw), "candidateC")),
            (null, body => body.Add(new StringContent(raw), "candidateA", "file"))
        })
        {
            site.Clock.Advance(TimeSpan.FromMinutes(1));
            await ProblemAsync(Compare(browser, path, jpeg, input.Source, Source(b), extra: input.Extra),
                HttpStatusCode.BadRequest, "invalid_multipart");
        }
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await ProblemAsync(Compare(browser, path, jpeg, raw + new string(' ', 256 * 1024), Source(b)),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        await ProblemAsync(Compare(browser, path, new byte[PhotoUpload.MaxImageBytes + 1], pair, Source(b)),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        await ProblemAsync(Compare(browser, path, jpeg, pair, Source(b), change: r => r.Content!.Headers.ContentLength = PhotoUpload.MaxComparisonBytes + 1),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        Assert.Equal(2, fake.Qualifications);
    }

    [Fact]
    public async Task ComparisonBoundsTotalChunkedFramingEvenWithoutAServerBodyLimitFeature()
    {
        using var form = new MultipartFormDataContent("synthetic-boundary");
        var image = new ByteArrayContent(new byte[PhotoUpload.MaxImageBytes]);
        image.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
        form.Add(image, "image", "synthetic");
        form.Add(new StringContent("1"), "baseRevision");
        string pair = JsonSerializer.Serialize(new ChatSourceProposal(Lunch, "synthetic"), ProposalContracts.StrictJson);
        foreach (var name in new[] { "candidateA", "candidateB" })
            form.Add(new StringContent(pair.PadRight(DiaryEndpoints.MaxBodyBytes), Encoding.UTF8, "application/json"), name);
        foreach (var part in form)
            part.Headers.ContentDisposition!.Parameters.Add(new NameValueHeaderValue("padding", new string('p', 1750)));
        using var bytes = new MemoryStream();
        await bytes.WriteAsync(Encoding.ASCII.GetBytes(new string('p', 1500) + "\r\n"));
        await form.CopyToAsync(bytes);
        Assert.True(bytes.Length > PhotoUpload.MaxComparisonBytes);
        bytes.Position = 0;
        var request = new DefaultHttpContext().Request;
        request.Body = bytes;
        request.ContentType = form.Headers.ContentType!.ToString();
        var failure = await Assert.ThrowsAsync<DiaryFailure>(() => PhotoUpload.ReadComparison(request, CancellationToken.None));
        Assert.Equal(413, failure.Status);
    }

    [Fact]
    public void ComparisonRejectsUnboundedClaimsExtraFieldsAndUnsupportedDifferences()
    {
        var contracts = new ProposalContracts();
        var pair = new ComparisonCandidates(
            [new("Pepper", new(1, "piece"), false), new("Pepper", new(2, "piece"), false)],
            [new("Pepper", new(1, "piece"), true), new("Pepper", new(2, "piece"), true)]);
        var valid = JsonSerializer.Serialize(new ComparisonReviewV1("b", ComparisonReview.Inclusion, []), ProposalContracts.StrictJson);
        Assert.Equal("b", ComparisonReview.Read(contracts, pair, valid).Recommendation);
        foreach (var invalid in new[]
        {
            valid.Replace(ComparisonReview.Inclusion, ComparisonReview.Amounts), // same portions, different inclusion
            valid.Replace("\"b\"", "\"uncertain\""),
            valid.Replace("\"b\"", "\"tie\""),
            valid.Insert(1, "\"score\":100,"),
            valid.Insert(1, "\"hosted\":{\"source\":\"notebook\",\"model\":\"claimed\"},"),
            valid.Insert(1, "\"recommendation\":\"a\","),
            valid.Replace("[]", "[\"Verified 100 calories.\"]"),
            valid.Replace("[]", "[\"Check the food names against what you recognize.\",\"Check the food names against what you recognize.\"]"),
            valid + new string(' ', 2 * 1024)
        })
            Assert.Equal(InferenceReason.InvalidOutput, Assert.Throws<InferenceFailure>(() => ComparisonReview.Read(contracts, pair, invalid)).Reason);
        using var schema = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "contracts", "openapi.v1.json")));
        var published = schema.RootElement.GetProperty("components").GetProperty("schemas").GetProperty("ComparisonReviewV1");
        var properties = published.GetProperty("properties").EnumerateObject().ToDictionary(p => p.Name, p => p.Value);
        Assert.True(properties.Remove("hosted", out var provenance));
        Assert.Equal("#/components/schemas/CopilotProvenanceV1", provenance.GetProperty("$ref").GetString());
        Assert.True(JsonElement.DeepEquals(JsonSerializer.SerializeToElement(properties),
            contracts.Format(InferenceRoute.ReviewComparison).GetProperty("properties")));
    }

    [Fact]
    public async Task ComparisonCanBeInconclusiveButNeverInventsAReasonForIdenticalOrDifferentOptions()
    {
        using var site = new IdentityTestSite();
        var log = new InferenceLog();
        var fake = new FakeProvider();
        using var app = site.StartWith(Services(fake, log: log), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var path = PathFor(await CreateDraftAsync(browser, Lunch));
        var jpeg = Encode(24, 24, SKEncodedImageFormat.Jpeg);
        var (a, b) = await CandidatePair(fake, browser, path, jpeg);
        var uncertain = await JsonAsync(Compare(browser, path, jpeg, Source(a), Source(b)));
        Assert.Equal("uncertain", Text(uncertain, "recommendation"));
        Assert.Equal(ComparisonReview.Unclear, Text(uncertain, "reason"));
        Assert.Equal(3, fake.Generations);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var identical = Source(await JsonAsync(Photo(browser, path, jpeg))); // independently issued B again
        var equivalent = await JsonAsync(Compare(browser, path, jpeg, identical, Source(b)));
        Assert.Equal("uncertain", Text(equivalent, "recommendation"));
        Assert.Equal(ComparisonReview.Equivalent, Text(equivalent, "reason"));
        Assert.Equal(4, fake.Qualifications);
        const string privateMarker = "https://private.invalid/comparison";
        fake.Review = (_, _, _) => Task.FromResult($$"""{"recommendation":"a","reason":"{{privateMarker}}","checks":[]}""");
        var issue = await LoggedProblem(Compare(browser, path, jpeg, Source(a), Source(b)),
            HttpStatusCode.BadGateway, "ai_invalid_output", log, InferenceOutputStage.Schema);
        Assert.DoesNotContain(privateMarker, issue.GetRawText(), StringComparison.Ordinal);
        Assert.DoesNotContain(log.Rows, line => line.Message.Contains(privateMarker, StringComparison.Ordinal));
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        fake.Review = (_, _, _) => Task.FromResult(JsonSerializer.Serialize(new ComparisonReviewV1("b", ComparisonReview.Amounts, []), ProposalContracts.StrictJson));
        await LoggedProblem(Compare(browser, path, jpeg, Source(a), Source(b)), HttpStatusCode.BadGateway,
            "ai_invalid_output", log, InferenceOutputStage.Semantic);
        Assert.Equal(6, fake.Generations);
        await AssertNoMeal(browser);
    }

    [Theory]
    [InlineData("disconnect")]
    [InlineData("revision")]
    [InlineData("expiry")]
    public async Task ComparisonDropsCancelledOrObsoleteAnswersAndReleasesLease(string cause)
    {
        using var site = new IdentityTestSite();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var fake = new FakeProvider { Review = async (_, _, ct) =>
        {
            entered.TrySetResult();
            await release.Task.WaitAsync(ct);
            return JsonSerializer.Serialize(new ComparisonReviewV1("uncertain", ComparisonReview.Unclear, []), ProposalContracts.StrictJson);
        } };
        using var app = site.StartWith(services =>
        {
            Services(fake)(services);
            services.AddSingleton<IStartupFilter>(new ObserveDisconnect(finished));
        }, Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch);
        var path = PathFor(draft);
        var jpeg = Encode(24, 24, SKEncodedImageFormat.Jpeg);
        var (a, b) = await CandidatePair(fake, browser, path, jpeg);
        using var abort = new CancellationTokenSource();
        var pending = Compare(browser, path, jpeg, Source(a), Source(b), cancellation: abort.Token);
        await entered.Task.WaitAsync(Wait);
        await ProblemAsync(Photo(browser, path, jpeg), HttpStatusCode.ServiceUnavailable, "ai_busy");
        if (cause == "disconnect")
        {
            await abort.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
            await finished.Task.WaitAsync(Wait);
        }
        else
        {
            if (cause == "expiry") site.Clock.Advance(TimeSpan.FromMinutes(15));
            else draft = await Apply(browser, path, a);
            release.TrySetResult();
            await ProblemAsync(pending, cause == "expiry" ? HttpStatusCode.UnprocessableEntity : HttpStatusCode.Conflict,
                cause == "expiry" ? "invalid_proposal_token" : "draft_revision_conflict");
        }
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        Assert.Equal(3, fake.Generations);
        await AssertNoMeal(browser);
        await JsonAsync(browser.SendAsync(HttpMethod.Get, "/inference/availability"));
    }

    private static async Task<(JsonElement A, JsonElement B)> CandidatePair(FakeProvider fake, BrowserClient browser,
        string path, byte[] image, Action<ReadOnlyMemory<byte>>? captured = null)
    {
        var name = "Red pepper";
        fake.Photo = (bytes, _, _) =>
        {
            captured?.Invoke(bytes);
            return Task.FromResult(PepperEstimate(name));
        };
        var a = await JsonAsync(Photo(browser, path, image));
        name = "Green pepper";
        return (a, await JsonAsync(Photo(browser, path, image)));
    }

    private static string PepperEstimate(string name) => JsonSerializer.Serialize(new PhotoProposalV1(
        [new("Serving", [new(name, "unknown", "plate", "component", new(1, "piece")),
            new("Common tea", "unknown", "background", "component", new(1, "cup"))])], [], []), ProposalContracts.StrictJson);

    private static Task<HttpResponseMessage> Compare(BrowserClient browser, string path, byte[] bytes, object? a, object? b,
        int revision = 1, Action<MultipartFormDataContent>? extra = null, Action<HttpRequestMessage>? change = null,
        CancellationToken cancellation = default) =>
        browser.SendAsync(HttpMethod.Post, path + "/review-comparison", change: request =>
        {
            var form = new MultipartFormDataContent();
            var image = new ByteArrayContent(bytes);
            image.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
            form.Add(image, "image", "synthetic");
            form.Add(new StringContent(revision.ToString(), Encoding.ASCII), "baseRevision");
            foreach (var (name, value) in new[] { ("candidateA", a), ("candidateB", b) })
                if (value is not null)
                    form.Add(new StringContent(value as string ?? JsonSerializer.Serialize(value, ProposalContracts.StrictJson), Encoding.UTF8), name);
            extra?.Invoke(form);
            request.Content = form;
            change?.Invoke(request);
        }, cancellation: cancellation);
}
