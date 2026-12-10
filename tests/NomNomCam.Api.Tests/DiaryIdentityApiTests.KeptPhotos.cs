using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.IdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class DiaryIdentityApiTests
{
    private const string PhotoMigration = "20261208044500_KeptMealPhotos";

    [Fact]
    public async Task OptInConfirmKeepsOneSanitizedPhotoForCrossDeviceHistoryWithoutReplayWrites()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start(("NomNomCam:AI:Enabled", "false"));
        using var alice = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        var metadata = new MealMetadata("House beans", "Synthetic café", "Lemon and herbs");
        var draft = await CreateDraftAsync(alice, Lunch with
        {
            Metadata = metadata,
            Items = [Lunch.Items[0], new(true, new(1, "unspecified"), Name: "House sauce")]
        });
        var id = Text(draft, "draftId");
        var photo = FixturePhotoWithMetadata();
        await using var db = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photos"));

        var receipt = await JsonAsync(RequestKeptConfirm(alice, id, "keep-one", photo));
        Assert.Equal(new[] { "mealId", "version" }, receipt.EnumerateObject().Select(field => field.Name).Order());
        var mealId = Text(receipt, "mealId");
        var stored = await FetchPhotoAsync(alice, mealId);
        Assert.Equal(stored, Assert.IsType<byte[]>(await ScalarAsync(db, "SELECT jpeg_data FROM diary_meal_photos")));
        Assert.True(photo.AsSpan().IndexOf("Exif\0\0"u8) >= 0);
        Assert.True(photo.AsSpan().IndexOf("fixture-notes"u8) >= 0);
        Assert.Equal(-1, stored.AsSpan().IndexOf("Exif\0\0"u8));
        Assert.Equal(-1, stored.AsSpan().IndexOf("fixture-notes"u8));
        using var decoded = SKBitmap.Decode(stored);
        Assert.Equal((640, 1600), (decoded.Width, decoded.Height));

        await ScalarAsync(db, """
            CREATE TRIGGER reject_photo_replay BEFORE UPDATE ON diary_meal_photos
            BEGIN SELECT RAISE(ABORT, 'fixture replay must not write a photo'); END;
            """);
        var different = InferenceApiTests.Encode(24, 16, SKEncodedImageFormat.Jpeg);
        foreach (var replay in new[]
        {
            await JsonAsync(RequestKeptConfirm(alice, id, "keep-one", photo)),
            await JsonAsync(RequestKeptConfirm(alice, id, "keep-one", different)),
            await JsonAsync(RequestKeptConfirm(alice, id, "second-key", different)),
            await JsonAsync(RequestConfirm(alice, id, "keep-one"))
        })
            Assert.Equal(receipt.GetRawText(), replay.GetRawText());
        Assert.Equal(1L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photos"));
        Assert.Equal(stored.Length, Assert.IsType<long>(await ScalarAsync(db, "SELECT sum(length(jpeg_data)) FROM diary_meal_photos")));

        var repeatedId = Text(await CreateDraftAsync(alice, Lunch with { EatenAtUtc = "2026-12-05T00:02:00Z" }), "draftId");
        var repeated = await ConfirmAsync(alice, repeatedId, "repeat-without-photo");
        Assert.Equal(repeated.GetRawText(),
            (await JsonAsync(RequestKeptConfirm(alice, repeatedId, "repeat-without-photo", photo))).GetRawText());
        var repeatedMealId = Text(repeated, "mealId");
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        using var nextDevice = IdentityTestSite.Browser(app);
        await SignInAsync(nextDevice, site.Mail, Alice);
        const string search = "/meals?query=synthetic%20beans&limit=1";
        var firstPage = await JsonAsync(nextDevice.SendAsync(HttpMethod.Get, search));
        var plainSummary = Assert.Single(firstPage.GetProperty("meals").EnumerateArray());
        Assert.Equal(repeatedMealId, Text(plainSummary, "mealId"));
        Assert.False(plainSummary.GetProperty("hasPhoto").GetBoolean());
        var secondPage = await JsonAsync(nextDevice.SendAsync(HttpMethod.Get,
            $"{search}&cursor={Uri.EscapeDataString(Text(firstPage, "nextCursor"))}"));
        var keptSummary = Assert.Single(secondPage.GetProperty("meals").EnumerateArray());
        Assert.Equal(mealId, Text(keptSummary, "mealId"));
        Assert.True(keptSummary.GetProperty("hasPhoto").GetBoolean());
        Assert.Equal(metadata.Description, Text(keptSummary, "description"));
        var logged = await JsonAsync(nextDevice.SendAsync(HttpMethod.Get, $"/meals/{mealId}"));
        Assert.True(logged.GetProperty("hasPhoto").GetBoolean());
        Assert.Equal(draft.GetProperty("document").GetRawText(), logged.GetProperty("document").GetRawText());
        Assert.Equal(JsonValueKind.Null, keptSummary.GetProperty("totals").GetProperty("kcalMilli").ValueKind);
        Assert.Equal(100000, keptSummary.GetProperty("knownSubtotal").GetProperty("kcalMilli").GetInt64());
        var day = await JsonAsync(nextDevice.SendAsync(HttpMethod.Get, "/diary"));
        Assert.True(Assert.Single(day.GetProperty("meals").EnumerateArray(), meal => Text(meal, "mealId") == mealId)
            .GetProperty("hasPhoto").GetBoolean());
        Assert.Equal(stored, await FetchPhotoAsync(nextDevice, mealId));
        await ProblemAsync(nextDevice.SendAsync(HttpMethod.Get, PhotoPath(repeatedMealId)),
            HttpStatusCode.NotFound, "not_found");
        using var repeat = await nextDevice.SendAsync(HttpMethod.Post, $"/meals/{mealId}/repeat-draft", new { expectedVersion = 1 });
        Assert.Equal(HttpStatusCode.Created, repeat.StatusCode);
        var copyDraft = await repeat.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(metadata, copyDraft.GetProperty("document").GetProperty("metadata")
            .Deserialize<MealMetadata>(new JsonSerializerOptions(JsonSerializerDefaults.Web)));
        var copiedMealId = Text(await ConfirmAsync(nextDevice, Text(copyDraft, "draftId"), "use-again"), "mealId");
        Assert.False((await JsonAsync(nextDevice.SendAsync(HttpMethod.Get, $"/meals/{copiedMealId}")))
            .GetProperty("hasPhoto").GetBoolean());
        await ProblemAsync(nextDevice.SendAsync(HttpMethod.Get, PhotoPath(copiedMealId)), HttpStatusCode.NotFound, "not_found");
        Assert.Equal(stored, await FetchPhotoAsync(nextDevice, mealId));

        using var removed = await nextDevice.SendAsync(HttpMethod.Delete, PhotoPath(mealId));
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        Assert.Equal(receipt.GetRawText(),
            (await JsonAsync(RequestKeptConfirm(alice, id, "keep-one", photo))).GetRawText());
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photos"));
    }

    [Fact]
    public async Task InvalidUploadAndFailedPhotoInsertLeaveDraftAndReceiptUnchanged()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var alice = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        var draft = await CreateDraftAsync(alice, Lunch);
        var id = Text(draft, "draftId");
        const string key = "do-not-consume-on-failure";
        var photo = InferenceApiTests.Encode(16, 16, SKEncodedImageFormat.Jpeg);

        await ProblemAsync(RequestKeptConfirm(alice, id, key, null), HttpStatusCode.BadRequest, "invalid_multipart");
        await ProblemAsync(RequestKeptConfirm(alice, id, key, photo[..^2]),
            HttpStatusCode.UnprocessableEntity, "invalid_image");
        await ProblemAsync(RequestKeptConfirm(alice, id, key, new byte[PhotoUpload.MaxImageBytes + 1]),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        await ProblemAsync(RequestKeptConfirm(alice, id, key, photo, revision: 2),
            HttpStatusCode.Conflict, "draft_revision_conflict");

        await using var db = IdentityTestSite.OpenDatabase(app);
        await ScalarAsync(db, """
            CREATE TRIGGER reject_photo_insert BEFORE INSERT ON diary_meal_photos
            BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END;
            """);
        await ProblemAsync(RequestKeptConfirm(alice, id, key, photo),
            HttpStatusCode.InternalServerError, "internal_error");
        Assert.Equal(draft.GetRawText(), (await JsonAsync(alice.SendAsync(HttpMethod.Get, $"/drafts/{id}"))).GetRawText());
        foreach (var table in new[] { "diary_meals", "diary_meal_photos", "diary_confirmations", "diary_confirmation_receipts" })
            Assert.Equal(0L, await ScalarAsync(db, $"SELECT count(*) FROM {table}"));

        await ScalarAsync(db, "DROP TRIGGER reject_photo_insert");
        var receipt = await JsonAsync(RequestKeptConfirm(alice, id, key, photo));
        Assert.Equal(1L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photos WHERE meal_id = $id", Text(receipt, "mealId")));
    }

    [Fact]
    public async Task OwnerMayAttachReplaceAndRemoveWithoutMutatingMealVersionOrOtherPhotos()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var guest = IdentityTestSite.Browser(app);
        await guest.BootstrapAsync();
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var draft = Text(await CreateDraftAsync(alice, Lunch), "draftId");
        var mealId = Text(await ConfirmAsync(alice, draft, "no-photo"), "mealId");
        var path = PhotoPath(mealId);
        var photo = InferenceApiTests.Encode(16, 16, SKEncodedImageFormat.Jpeg);
        var replacement = InferenceApiTests.Encode(24, 18, SKEncodedImageFormat.Png);

        await ProblemAsync(guest.SendAsync(HttpMethod.Get, path), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(PutPhoto(guest, mealId, photo), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(guest.SendAsync(HttpMethod.Delete, path), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(RequestKeptConfirm(bob, draft, "not-mine", photo), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(PutPhoto(alice, mealId, photo, change: request => request.Headers.Remove("X-CSRF-Token")),
            HttpStatusCode.Forbidden, "invalid_csrf");
        await ProblemAsync(PutPhoto(alice, mealId, photo, change: request =>
            ((MultipartFormDataContent)request.Content!).Add(new StringContent("1"), "baseRevision")),
            HttpStatusCode.BadRequest, "invalid_multipart");
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, path), HttpStatusCode.NotFound, "not_found");

        await AttachPhotoAsync(alice, mealId, photo);
        var initial = await FetchPhotoAsync(alice, mealId);
        await ProblemAsync(bob.SendAsync(HttpMethod.Get, path), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(PutPhoto(bob, mealId, replacement, "image/png"), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(bob.SendAsync(HttpMethod.Delete, path), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(alice.SendAsync(HttpMethod.Delete, path, change: request =>
        {
            request.Headers.Remove("Origin");
            request.Headers.Add("Origin", "https://unrelated.test");
        }), HttpStatusCode.Forbidden, "invalid_origin");
        Assert.Equal(initial, await FetchPhotoAsync(alice, mealId));

        await AttachPhotoAsync(alice, mealId, replacement, "image/png");
        var changed = await FetchPhotoAsync(alice, mealId);
        using var decoded = SKBitmap.Decode(changed);
        Assert.Equal((24, 18), (decoded.Width, decoded.Height));
        var current = await JsonAsync(alice.SendAsync(HttpMethod.Get, $"/meals/{mealId}"));
        Assert.Equal(1, current.GetProperty("version").GetInt32());
        Assert.Equal(Lunch.Title, Text(current.GetProperty("document"), "title"));

        Task<JsonElement> OpenCorrection(int version) =>
            JsonAsync(alice.SendAsync(HttpMethod.Post, $"/meals/{mealId}/edit-draft", new { expectedVersion = version }),
                HttpStatusCode.Created);
        var correction = await OpenCorrection(1);
        Assert.False(correction.TryGetProperty("hasPhoto", out _));
        var withoutReplacement = await JsonAsync(RequestConfirm(alice, Text(correction, "draftId"), "plain-correction"));
        Assert.Equal(2, withoutReplacement.GetProperty("version").GetInt32());
        Assert.Equal(changed, await FetchPhotoAsync(alice, mealId));
        var withReplacement = await JsonAsync(RequestKeptConfirm(alice, Text(await OpenCorrection(2), "draftId"),
            "photo-correction", photo));
        Assert.Equal(mealId, Text(withReplacement, "mealId"));
        Assert.Equal(3, withReplacement.GetProperty("version").GetInt32());
        Assert.Equal(initial, await FetchPhotoAsync(alice, mealId));

        var otherDraft = Text(await CreateDraftAsync(alice, Lunch), "draftId");
        var otherMeal = Text(await JsonAsync(RequestKeptConfirm(alice, otherDraft, "keep-other", photo)), "mealId");
        await using var db = IdentityTestSite.OpenDatabase(app);
        var invalidOwner = await Assert.ThrowsAsync<SqliteException>(() => ScalarAsync(db, """
            INSERT INTO diary_meal_photos (owner_id, meal_id, jpeg_data)
            SELECT accounts.id, photo.meal_id, photo.jpeg_data
            FROM diary_meal_photos AS photo JOIN accounts ON accounts.id <> photo.owner_id
            WHERE photo.meal_id = $id
            """, mealId));
        Assert.Equal(787, invalidOwner.SqliteExtendedErrorCode); // SQLITE_CONSTRAINT_FOREIGNKEY
        using var removed = await alice.SendAsync(HttpMethod.Delete, path);
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        AssertPrivate(removed);
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, path), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(alice.SendAsync(HttpMethod.Delete, path), HttpStatusCode.NotFound, "not_found");
        Assert.Equal(initial, await FetchPhotoAsync(alice, otherMeal));
        var afterRemoval = await JsonAsync(alice.SendAsync(HttpMethod.Get, $"/meals/{mealId}"));
        Assert.False(afterRemoval.GetProperty("hasPhoto").GetBoolean());
        Assert.Equal(3, afterRemoval.GetProperty("version").GetInt32());
        Assert.Equal(current.GetProperty("document").GetRawText(), afterRemoval.GetProperty("document").GetRawText());

        using var deletedMeal = await alice.SendAsync(HttpMethod.Delete, $"/meals/{otherMeal}?expectedVersion=1");
        Assert.Equal(HttpStatusCode.NoContent, deletedMeal.StatusCode);
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, PhotoPath(otherMeal)), HttpStatusCode.NotFound, "not_found");
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photos"));
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM pragma_foreign_key_check"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AttachmentDoesNotOutliveConcurrentMealOrAccountDeletion(bool deleteAccount)
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var alice = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        var id = Text(await CreateDraftAsync(alice, Lunch), "draftId");
        var mealId = Text(await ConfirmAsync(alice, id, "concurrent-delete"), "mealId");
        var photo = InferenceApiTests.Encode(16, 16, SKEncodedImageFormat.Jpeg);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var challenge = deleteAccount ? await RequestCodeAsync(alice, site.Mail, Alice, ChallengePurpose.DeleteAccount) : null;
        using var content = PhotoBody(photo);
        using var body = new PausedBody(await content.ReadAsByteArrayAsync());
        var uri = new Uri($"https://nomnomcam.test{IdentityTestSite.Mount}/api/v1{PhotoPath(mealId)}");
        var upload = app.Server.SendAsync(context =>
        {
            var request = context.Request;
            request.Method = "PUT";
            request.Scheme = uri.Scheme;
            request.Host = new HostString(uri.Authority);
            request.Path = uri.AbsolutePath;
            request.Headers.Origin = uri.GetLeftPart(UriPartial.Authority);
            request.Headers.Cookie = alice.Cookies.GetCookieHeader(uri);
            request.Headers[IdentitySecurity.CsrfHeader] = alice.Csrf;
            request.ContentType = content.Headers.ContentType!.ToString();
            request.ContentLength = body.Length;
            request.Body = body;
        });
        try
        {
            await body.Reading.Task.WaitAsync(TimeSpan.FromSeconds(10));
            using var deleted = deleteAccount
                ? await alice.SendAsync(HttpMethod.Delete, "/account", challenge)
                : await alice.SendAsync(HttpMethod.Delete, $"/meals/{mealId}?expectedVersion=1");
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        }
        finally
        {
            body.Resume.TrySetResult();
        }
        Assert.Equal(StatusCodes.Status404NotFound, (await upload.WaitAsync(TimeSpan.FromSeconds(10))).Response.StatusCode);
        await using var db = IdentityTestSite.OpenDatabase(app);
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM diary_meal_photos"));
        Assert.Equal(0L, await ScalarAsync(db, "SELECT count(*) FROM pragma_foreign_key_check"));
    }

    [Fact]
    public async Task OfflineAccountDeletionReplayRemovesOnlyDeletedAccountPhotosAndEmbeddingsFromAStagedBackup()
    {
        using var site = new IdentityTestSite(DateTimeOffset.UtcNow - TimeSpan.FromMinutes(3));
        using var app = site.StartWith(services => ConfigureMatching(services, new FixturePhotoEncoder()));
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var aliceId = Text(await CreateDraftAsync(alice, Lunch), "draftId");
        var partial = await CreateDraftAsync(bob, Lunch with
        {
            Items = [Lunch.Items[0] with { ManualPerUnit = new(0, null, 7000, null) }]
        });
        var bobId = Text(partial, "draftId");
        var aliceMeal = Text(await JsonAsync(RequestKeptConfirm(alice, aliceId, "keep-alice",
            MatchImage(17))), "mealId");
        var bobMeal = Text(await JsonAsync(RequestKeptConfirm(bob, bobId, "keep-bob",
            MatchImage(29))), "mealId");
        var alicePhoto = await FetchPhotoAsync(alice, aliceMeal);
        var bobPhoto = await FetchPhotoAsync(bob, bobMeal);
        var staged = site.CreatePrivateDirectory("kept-photo-restore");
        var connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(staged, "nomnomcam.db"), ForeignKeys = true, Pooling = false
        }.ToString();
        await using (var source = IdentityTestSite.OpenDatabase(app))
        await using (var backup = new SqliteConnection(connectionString))
        {
            await backup.OpenAsync();
            source.BackupDatabase(backup);
        }

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var deletion = await RequestCodeAsync(alice, site.Mail, Alice, ChallengePurpose.DeleteAccount);
        using (var response = await alice.SendAsync(HttpMethod.Delete, "/account", deletion))
            Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        await app.DisposeAsync();
        string bobVector;
        await using (var backup = new SqliteConnection(connectionString))
        {
            await backup.OpenAsync();
            Assert.Equal(alicePhoto, Assert.IsType<byte[]>(await ScalarAsync(backup,
                "SELECT jpeg_data FROM diary_meal_photos WHERE meal_id = $id", aliceMeal)));
            Assert.Equal(1536L, await ScalarAsync(backup,
                "SELECT length(vector) FROM diary_meal_photo_embeddings WHERE meal_id = $id", aliceMeal));
            bobVector = Assert.IsType<string>(await ScalarAsync(backup,
                "SELECT hex(vector) FROM diary_meal_photo_embeddings WHERE meal_id = $id", bobMeal));
        }

        var ledger = await DeletionCliTest.RunAsync("--export-deletions", site.DataDirectory);
        Assert.Equal(0, ledger.ExitCode);
        var applied = await DeletionCliTest.RunAsync("--reapply-deletions", staged, ledger.Output);
        Assert.Equal(new DeletionCliTest.Result(0, "", ""), applied);
        await using var restored = new SqliteConnection(connectionString);
        await restored.OpenAsync();
        Assert.Equal(0L, await ScalarAsync(restored, "SELECT count(*) FROM diary_meal_photos WHERE meal_id = $id", aliceMeal));
        Assert.Equal(bobPhoto, Assert.IsType<byte[]>(await ScalarAsync(restored,
            "SELECT jpeg_data FROM diary_meal_photos WHERE meal_id = $id", bobMeal)));
        Assert.Equal(0L, await ScalarAsync(restored, "SELECT count(*) FROM diary_meal_photo_embeddings WHERE meal_id = $id", aliceMeal));
        Assert.Equal(bobVector,
            await ScalarAsync(restored, "SELECT hex(vector) FROM diary_meal_photo_embeddings WHERE meal_id = $id", bobMeal));
        Assert.Equal(1L, await ScalarAsync(restored, """
            SELECT COUNT(*) FROM diary_meals WHERE id = $id AND kcal_milli = 0 AND carbs_mg IS NULL
                AND protein_mg = 7000 AND fat_mg IS NULL
            """, bobMeal));
        var snapshot = Assert.IsType<string>(await ScalarAsync(restored, "SELECT document_json FROM diary_meals WHERE id = $id", bobMeal));
        Assert.True(JsonElement.DeepEquals(partial.GetProperty("document"), JsonSerializer.Deserialize<JsonElement>(snapshot)));
        Assert.Equal(0L, await ScalarAsync(restored, "SELECT count(*) FROM pragma_foreign_key_check"));
    }

    [Fact]
    public async Task MigratingAnExistingDiaryPreservesConfirmedMealsAndAddsBoundedPhotoStorage()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var alice = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        var id = Text(await CreateDraftAsync(alice, Lunch), "draftId");
        var receipt = await ConfirmAsync(alice, id, "old-diary");
        var mealId = Text(receipt, "mealId");
        var original = await JsonAsync(alice.SendAsync(HttpMethod.Get, $"/meals/{mealId}"));
        var options = new DbContextOptionsBuilder<DiaryDbContext>();
        await using (var db = IdentityTestSite.OpenDatabase(app))
            options.UseSqlite(db.ConnectionString, configuration => configuration.MigrationsHistoryTable("__diary_migrations"));
        await app.DisposeAsync();

        await using (var previous = new DiaryDbContext(options.Options))
        {
            const string baseline = "20261206054857_InitialDiary";
            await previous.GetService<IMigrator>().MigrateAsync(baseline);
            Assert.Equal(baseline, Assert.Single(await previous.Database.GetAppliedMigrationsAsync()));
        }
        using var upgraded = site.Start();
        using var existing = IdentityTestSite.Browser(upgraded, cookies: alice.Cookies);
        Assert.True((await existing.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        Assert.Equal(original.GetRawText(), (await JsonAsync(existing.SendAsync(HttpMethod.Get, $"/meals/{mealId}"))).GetRawText());
        Assert.Equal(receipt.GetRawText(), (await JsonAsync(RequestConfirm(existing, id, "old-diary"))).GetRawText());
        await AttachPhotoAsync(existing, mealId, InferenceApiTests.Encode(16, 16, SKEncodedImageFormat.Jpeg));
        var kept = await FetchPhotoAsync(existing, mealId);
        await using var dbAfter = IdentityTestSite.OpenDatabase(upgraded);
        Assert.Equal(1L, await ScalarAsync(dbAfter, "SELECT count(*) FROM __diary_migrations WHERE MigrationId = $id", PhotoMigration));
        Assert.Equal(1L, await ScalarAsync(dbAfter, "SELECT count(*) FROM __diary_migrations WHERE MigrationId = $id", PhotoEmbeddingsMigration));
        Assert.Equal(PartialNutritionMigration, await ScalarAsync(dbAfter, "SELECT max(MigrationId) FROM __diary_migrations"));
        var oversize = await Assert.ThrowsAsync<SqliteException>(() => ScalarAsync(dbAfter,
            "UPDATE diary_meal_photos SET jpeg_data = zeroblob(2097153) WHERE meal_id = $id", mealId));
        Assert.Equal(275, oversize.SqliteExtendedErrorCode); // SQLITE_CONSTRAINT_CHECK
        Assert.Equal(kept, await FetchPhotoAsync(existing, mealId));
    }

    private static string PhotoPath(string mealId) => $"/meals/{mealId}/photo";

    internal static Task<HttpResponseMessage> RequestKeptConfirm(BrowserClient browser, string id, string key,
        byte[]? photo, int revision = 1) => browser.SendAsync(HttpMethod.Post, $"/drafts/{id}/confirm", change: request =>
    {
        request.Headers.Add("Idempotency-Key", key);
        var body = PhotoBody(photo);
        body.Add(new StringContent(revision.ToString(CultureInfo.InvariantCulture)), "baseRevision");
        request.Content = body;
    });

    private static Task<HttpResponseMessage> PutPhoto(BrowserClient browser, string mealId, byte[] photo,
        string mediaType = "image/jpeg", Action<HttpRequestMessage>? change = null) =>
        browser.SendAsync(HttpMethod.Put, PhotoPath(mealId), change: request =>
        {
            request.Content = PhotoBody(photo, mediaType);
            change?.Invoke(request);
        });

    private static MultipartFormDataContent PhotoBody(byte[]? photo, string mediaType = "image/jpeg")
    {
        var body = new MultipartFormDataContent();
        if (photo is not null)
        {
            var image = new ByteArrayContent(photo);
            image.Headers.ContentType = new MediaTypeHeaderValue(mediaType);
            body.Add(image, "image", "fixture-original");
        }
        return body;
    }

    internal static async Task AttachPhotoAsync(BrowserClient browser, string mealId, byte[] photo, string mediaType = "image/jpeg")
    {
        using var response = await PutPhoto(browser, mealId, photo, mediaType);
        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        AssertPrivate(response);
    }

    private static async Task<byte[]> FetchPhotoAsync(BrowserClient browser, string mealId)
    {
        using var response = await browser.SendAsync(HttpMethod.Get, PhotoPath(mealId));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        AssertPrivate(response);
        Assert.Equal("image/jpeg", response.Content.Headers.ContentType?.ToString());
        Assert.Equal("nosniff", Assert.Single(response.Headers.GetValues("X-Content-Type-Options")));
        Assert.Null(response.Content.Headers.ContentDisposition);
        var jpeg = await response.Content.ReadAsByteArrayAsync();
        Assert.InRange(jpeg.Length, 1, 2 * 1024 * 1024);
        Assert.True(jpeg.AsSpan().StartsWith(new byte[] { 0xFF, 0xD8, 0xFF }));
        return jpeg;
    }

    internal static byte[] FixturePhotoWithMetadata()
    {
        var jpeg = InferenceApiTests.Encode(2000, 800, SKEncodedImageFormat.Jpeg);
        byte[] rotatedExif =
        [
            0xFF, 0xE1, 0, 34, 69, 120, 105, 102, 0, 0,
            73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0
        ];
        return [.. jpeg.AsSpan(0, 2), .. rotatedExif, 0xFF, 0xFE, 0, 15, .. "fixture-notes"u8, .. jpeg.AsSpan(2)];
    }

    private sealed class PausedBody(byte[] bytes) : MemoryStream(bytes)
    {
        internal TaskCompletionSource Reading { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal TaskCompletionSource Resume { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            Reading.TrySetResult();
            await Resume.Task.WaitAsync(cancellationToken);
            return await base.ReadAsync(buffer, cancellationToken);
        }
    }
}
