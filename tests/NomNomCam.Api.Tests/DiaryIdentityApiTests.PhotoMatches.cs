using System.Net;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.IdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class DiaryIdentityApiTests
{
    private const string MatchPath = "/meals/photo-matches";
    private const string PhotoEmbeddingsMigration = "20261208050144_MealPhotoEmbeddings";

    [Fact]
    public async Task PhotoMatchesRankOnlyOwnedKeptCurrentFeaturesWithoutLoggingOrCallingOllama()
    {
        using var site = new IdentityTestSite();
        var encoder = new FixturePhotoEncoder();
        using var app = site.StartWith(services => ConfigureMatching(services, encoder));
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var guest = IdentityTestSite.Browser(app);
        await guest.BootstrapAsync();
        await ProblemAsync(FindMatches(guest, MatchImage(17)), HttpStatusCode.Unauthorized, "authentication_required");
        Assert.Equal(0, encoder.Calls);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        await ProblemAsync(FindMatches(alice, MatchImage(17), request => request.Headers.Remove("X-CSRF-Token")),
            HttpStatusCode.Forbidden, "invalid_csrf");

        var strong = await KeepMealAsync(alice, "Previous lunch", 19);
        var similar = await KeepMealAsync(alice, "Other previous lunch", 21);
        var third = await KeepMealAsync(alice, "Third similar lunch", 25);
        await KeepMealAsync(alice, "Fourth similar lunch", 27);
        var weak = await KeepMealAsync(alice, "Visually different", 23);
        var obsolete = await KeepMealAsync(alice, "Unindexed version", 17);
        var otherOwner = await KeepMealAsync(bob, "Private title", 17);
        var scratch = await CreateDraftAsync(alice, Lunch);
        var plain = Text(await ConfirmAsync(alice, Text(await CreateDraftAsync(alice, Lunch), "draftId"), "no-keep"), "mealId");
        var calls = encoder.Calls;
        Assert.Equal(7, calls);
        await using var db = IdentityTestSite.OpenDatabase(app);
        await ScalarAsync(db, "UPDATE diary_meal_photo_embeddings SET model_version = 'old-model' WHERE meal_id = $id", obsolete);
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photo_embeddings WHERE meal_id = $id", plain));
        var keptVectorBefore = await ScalarAsync(db, "SELECT hex(vector) FROM diary_meal_photo_embeddings WHERE meal_id = $id", strong);

        var ranked = await MatchResultsAsync(alice, 17);
        Assert.Equal(new[] { strong, similar, third }, ranked.Select(row => Text(row, "mealId")));
        Assert.Equal(new[] { "diaryDate", "mealId", "title" }, ranked[0].EnumerateObject().Select(field => field.Name).Order());
        Assert.Equal("Previous lunch", Text(ranked[0], "title"));
        Assert.Equal("2026-12-05", Text(ranked[0], "diaryDate"));
        Assert.Equal(otherOwner, Text(Assert.Single(await MatchResultsAsync(bob, 17)), "mealId"));
        Assert.Empty(await MatchResultsAsync(alice, 29));
        Assert.Equal(calls + 3, encoder.Calls);
        Assert.Equal(keptVectorBefore,
            await ScalarAsync(db, "SELECT hex(vector) FROM diary_meal_photo_embeddings WHERE meal_id = $id", strong));
        Assert.Equal(1L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photo_embeddings WHERE meal_id = $id", weak));
        Assert.Equal(7L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photo_embeddings"));
        Assert.Equal(7L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photos"));
        Assert.Equal(8L, await ScalarAsync(db, "SELECT count(*) FROM diary_meals"));
        Assert.Equal(8L, await ScalarAsync(db, "SELECT count(*) FROM diary_confirmations"));
        Assert.Equal(scratch.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get,
            $"/drafts/{Text(scratch, "draftId")}"))).GetRawText());
    }

    [Fact]
    public async Task ReattachingAndCorrectionsReplaceFeaturesAndDeletionCascadesThroughPhotos()
    {
        using var site = new IdentityTestSite();
        using var app = site.StartWith(services => ConfigureMatching(services, new FixturePhotoEncoder()));
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var meal = await KeepMealAsync(alice, "Replace this", 17);
        var foreign = await KeepMealAsync(bob, "Never change", 17);
        await using var db = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(meal, Text(Assert.Single(await MatchResultsAsync(alice, 17)), "mealId"));

        await AttachPhotoAsync(alice, meal, MatchImage(29));
        Assert.Empty(await MatchResultsAsync(alice, 17));
        Assert.Equal(meal, Text(Assert.Single(await MatchResultsAsync(alice, 29)), "mealId"));
        var correction = await JsonAsync(alice.SendAsync(HttpMethod.Post, $"/meals/{meal}/edit-draft",
            new { expectedVersion = 1 }), HttpStatusCode.Created);
        await JsonAsync(RequestKeptConfirm(alice, Text(correction, "draftId"), "reindex-correction", MatchImage(17)));
        Assert.Empty(await MatchResultsAsync(alice, 29));
        Assert.Equal(meal, Text(Assert.Single(await MatchResultsAsync(alice, 17)), "mealId"));
        using var remove = await alice.SendAsync(HttpMethod.Delete, PhotoPath(meal));
        Assert.Equal(HttpStatusCode.NoContent, remove.StatusCode);
        Assert.Empty(await MatchResultsAsync(alice, 17));
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photo_embeddings WHERE meal_id = $id", meal));

        await AttachPhotoAsync(alice, meal, MatchImage(17));
        using var deleteMeal = await alice.SendAsync(HttpMethod.Delete, $"/meals/{meal}?expectedVersion=2");
        Assert.Equal(HttpStatusCode.NoContent, deleteMeal.StatusCode);
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photo_embeddings WHERE meal_id = $id", meal));
        var deletedWithAccount = await KeepMealAsync(alice, "Removed with account", 17);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var deletion = await RequestCodeAsync(alice, site.Mail, Alice, ChallengePurpose.DeleteAccount);
        using var deleted = await alice.SendAsync(HttpMethod.Delete, "/account", deletion);
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photo_embeddings WHERE meal_id = $id", deletedWithAccount));
        Assert.Equal(foreign, Text(Assert.Single(await MatchResultsAsync(bob, 17)), "mealId"));
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM pragma_foreign_key_check"));
    }

    [Fact]
    public async Task InvalidUploadsNeverReachEncoderAndUnavailableMatchingDoesNotBreakKeeping()
    {
        using var site = new IdentityTestSite();
        var encoder = new FixturePhotoEncoder();
        using var app = site.StartWith(services => ConfigureMatching(services, encoder));
        using var alice = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await ProblemAsync(FindMatches(alice, null), HttpStatusCode.BadRequest, "invalid_multipart");
        await ProblemAsync(FindMatches(alice, MatchImage(17)[..^2]), HttpStatusCode.UnprocessableEntity, "invalid_image");
        await ProblemAsync(FindMatches(alice, new byte[PhotoUpload.MaxImageBytes + 1]),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        await ProblemAsync(FindMatches(alice, MatchImage(17), request =>
            ((MultipartFormDataContent)request.Content!).Add(new StringContent("1"), "score")),
            HttpStatusCode.BadRequest, "invalid_multipart");
        Assert.Equal(0, encoder.Calls);

        var meal = await KeepMealAsync(alice, "Kept through outage", 17);
        Assert.Single(await MatchResultsAsync(alice, 17));
        encoder.Unavailable = true;
        await ProblemAsync(FindMatches(alice, MatchImage(17)), HttpStatusCode.ServiceUnavailable, "photo_matches_unavailable");
        await AttachPhotoAsync(alice, meal, MatchImage(29));
        var retained = await FetchPhotoAsync(alice, meal);
        using var bitmap = SKBitmap.Decode(retained);
        Assert.Equal(29, bitmap.Width);
        await using var db = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photo_embeddings"));
        Assert.Equal(1L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photos"));
        var newMeal = await KeepMealAsync(alice, "Confirmed through outage", 17);
        Assert.NotEmpty(await FetchPhotoAsync(alice, newMeal));
        encoder.Unavailable = false;
        Assert.Empty(await MatchResultsAsync(alice, 17));
        Assert.Empty(await MatchResultsAsync(alice, 29));
        await AttachPhotoAsync(alice, meal, MatchImage(29));
        Assert.Equal(meal, Text(Assert.Single(await MatchResultsAsync(alice, 29)), "mealId"));
    }

    private static void ConfigureMatching(IServiceCollection services, IPhotoEncoder encoder)
    {
        services.RemoveAll<IPhotoEncoder>();
        services.AddSingleton(encoder);
        services.RemoveAll<ILocalInference>();
        services.AddSingleton<ILocalInference>(_ => throw new InvalidOperationException("Photo matching must not resolve Ollama."));
    }

    private static async Task<string> KeepMealAsync(BrowserClient browser, string title, int width)
    {
        var id = Text(await CreateDraftAsync(browser, Lunch with { Title = title }), "draftId");
        return Text(await JsonAsync(RequestKeptConfirm(browser, id, id, MatchImage(width))), "mealId");
    }

    private static async Task<JsonElement[]> MatchResultsAsync(BrowserClient browser, int width)
    {
        using var response = await FindMatches(browser, MatchImage(width));
        AssertPrivate(response);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.Equal("candidates", Assert.Single(body.RootElement.EnumerateObject()).Name);
        return body.RootElement.GetProperty("candidates").EnumerateArray().Select(candidate => candidate.Clone()).ToArray();
    }

    private static Task<HttpResponseMessage> FindMatches(BrowserClient browser, byte[]? image,
        Action<HttpRequestMessage>? change = null) =>
        browser.SendAsync(HttpMethod.Post, MatchPath, change: request =>
        {
            request.Content = PhotoBody(image);
            change?.Invoke(request);
        });

    private static byte[] MatchImage(int width) => InferenceApiTests.Encode(width, 24, SKEncodedImageFormat.Jpeg);

    private sealed class FixturePhotoEncoder : IPhotoEncoder
    {
        public string Version => "fixture-version-2";
        public int Calls { get; private set; }
        public bool Unavailable { get; set; }

        public ValueTask<float[]?> TryEmbedAsync(byte[] jpeg, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            Calls++;
            if (Unavailable)
                return ValueTask.FromResult<float[]?>(null);

            using var image = SKBitmap.Decode(jpeg);
            var vector = new float[DinoPhotoEncoder.Dimensions];
            vector[0] = image.Width switch
            {
                17 => 1, 19 => 0.99f, 21 => 0.97f, 23 => 0.79f, 25 => 0.94f, 27 => 0.90f, 29 => 0, _ => float.NaN
            };
            vector[1] = MathF.Sqrt(1 - vector[0] * vector[0]);
            return ValueTask.FromResult<float[]?>(vector);
        }
    }
}
