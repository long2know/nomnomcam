using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Routing;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.DependencyInjection;
using NomNomCam.Api.Identity;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.IdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class DiaryIdentityApiTests
{
    private const string PartialNutritionMigration = "20261210000616_PartialMealNutrition";
    private const string Alice = "alice-diary@example.test";
    private const string Bob = "bob-diary@example.test";
    private static readonly DiaryDocumentInput Lunch = new("Synthetic lunch", "2026-12-05T00:00:00Z",
        new(2026, 12, 5), [new(true, new Portion(1, "portion"), Name: "Beans",
            ManualPerUnit: new(100000, 18000, 7000, 1000))]);

    [Fact]
    public async Task ProductionDiaryUsesW1SessionOwnershipOriginAndAntiforgery()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var guest = IdentityTestSite.Browser(app);
        Assert.False((await guest.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        foreach (var path in new[] { "/foods?query=rice", "/diary", "/drafts", "/meals?query=beans" })
        {
            await ProblemAsync(guest.SendAsync(HttpMethod.Get, path), HttpStatusCode.Unauthorized, "authentication_required");
        }
        await ProblemAsync(guest.SendAsync(HttpMethod.Post, "/drafts", Lunch), HttpStatusCode.Unauthorized,
            "authentication_required");

        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        await JsonAsync(alice.SendAsync(HttpMethod.Patch, "/account/preferences", new { timeZone = "America/Los_Angeles" }));
        var catalog = await JsonAsync(alice.SendAsync(HttpMethod.Get, "/foods?query=cooked%20rice"));
        Assert.Equal("fdc-168878", Text(catalog.GetProperty("foods")[0], "foodId"));

        var localLunch = Lunch with { DiaryDate = new(2026, 12, 4) };
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, "/drafts", localLunch,
            request => request.Headers.Remove("X-CSRF-Token")), HttpStatusCode.Forbidden, "invalid_csrf");
        var draft = await CreateDraftAsync(alice, localLunch);
        var draftId = Text(draft, "draftId");
        var listed = await JsonAsync(alice.SendAsync(HttpMethod.Get, "/drafts"));
        var summary = Assert.Single(listed.GetProperty("drafts").EnumerateArray());
        Assert.Equal(new[] { "diaryDate", "draftId", "expiresAtUtc", "isCorrection", "title" },
            summary.EnumerateObject().Select(property => property.Name).Order());
        Assert.Equal(draftId, Text(summary, "draftId"));
        Assert.Equal("2026-12-04", Text(summary, "diaryDate"));
        Assert.Equal(localLunch.Title, Text(summary, "title"));
        Assert.Equal(Text(draft, "expiresAtUtc"), Text(summary, "expiresAtUtc"));
        Assert.False(summary.GetProperty("isCorrection").GetBoolean());
        Assert.Empty((await JsonAsync(bob.SendAsync(HttpMethod.Get, "/drafts"))).GetProperty("drafts").EnumerateArray());
        var patch = new { expectedRevision = 1, document = localLunch with { Title = "Unauthorized edit" } };
        await ProblemAsync(alice.SendAsync(HttpMethod.Patch, $"/drafts/{draftId}", patch, request =>
        {
            request.Headers.Remove("Origin");
            request.Headers.Add("Origin", "https://unrelated.test");
        }), HttpStatusCode.Forbidden, "invalid_origin");
        await ProblemAsync(bob.SendAsync(HttpMethod.Get, $"/drafts/{draftId}"), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(bob.SendAsync(HttpMethod.Patch, $"/drafts/{draftId}", patch), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(bob.SendAsync(HttpMethod.Delete, $"/drafts/{draftId}?expectedRevision=1"),
            HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(RequestConfirm(bob, draftId, "session-test"), HttpStatusCode.NotFound, "not_found");

        var empty = await JsonAsync(alice.SendAsync(HttpMethod.Get, "/diary"));
        Assert.Equal("2026-12-04", Text(empty, "diaryDate"));
        Assert.Equal(0L, empty.GetProperty("mealCount").GetInt64());
        var receipt = await ConfirmAsync(alice, draftId, "session-test");
        Assert.Empty((await JsonAsync(alice.SendAsync(HttpMethod.Get, "/drafts"))).GetProperty("drafts").EnumerateArray());
        var mealId = Text(receipt, "mealId");
        await ProblemAsync(RequestConfirm(bob, draftId, "session-test"), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(bob.SendAsync(HttpMethod.Get, $"/meals/{mealId}"), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(bob.SendAsync(HttpMethod.Post, $"/meals/{mealId}/edit-draft", new { expectedVersion = 1 }),
            HttpStatusCode.NotFound, "not_found");
        var repeatPath = $"/meals/{mealId}/repeat-draft";
        var repeatBody = new { expectedVersion = 1 };
        await ProblemAsync(bob.SendAsync(HttpMethod.Get, $"/meals/{mealId}/similar"), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(bob.SendAsync(HttpMethod.Post, repeatPath, repeatBody), HttpStatusCode.NotFound, "not_found");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, repeatPath, repeatBody,
            request => request.Headers.Remove("X-CSRF-Token")), HttpStatusCode.Forbidden, "invalid_csrf");
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, repeatPath, repeatBody, request =>
        {
            request.Headers.Remove("Origin");
            request.Headers.Add("Origin", "https://unrelated.test");
        }), HttpStatusCode.Forbidden, "invalid_origin");
        await ProblemAsync(bob.SendAsync(HttpMethod.Delete, $"/meals/{mealId}?expectedVersion=1"),
            HttpStatusCode.NotFound, "not_found");
        var bobsHistory = await JsonAsync(bob.SendAsync(HttpMethod.Get, "/meals?from=2026-12-04&to=2026-12-05&query=beans"));
        Assert.Empty(bobsHistory.GetProperty("meals").EnumerateArray());
        var owned = await JsonAsync(alice.SendAsync(HttpMethod.Get, $"/meals/{mealId}"));
        Assert.Equal("Synthetic lunch", Text(owned.GetProperty("document"), "title"));
        Assert.Equal("America/Los_Angeles", Text(owned.GetProperty("document"), "entryTimeZone"));
        Assert.False(owned.GetProperty("hasPhoto").GetBoolean());
        Assert.Equal(receipt.GetRawText(), (await ConfirmAsync(alice, draftId, "session-test")).GetRawText());

        await JsonAsync(alice.SendAsync(HttpMethod.Patch, "/account/preferences", new { timeZone = "Asia/Tokyo" }));
        Assert.Equal("2026-12-05", Text(await JsonAsync(alice.SendAsync(HttpMethod.Get, "/diary")), "diaryDate"));
        var repeat = await JsonAsync(alice.SendAsync(HttpMethod.Post, repeatPath, repeatBody), HttpStatusCode.Created);
        Assert.Equal("Asia/Tokyo", Text(repeat.GetProperty("document"), "entryTimeZone"));
        Assert.Equal("2026-12-05", Text(repeat.GetProperty("document"), "diaryDate"));
        Assert.Equal(0L, (await JsonAsync(alice.SendAsync(HttpMethod.Get, "/diary"))).GetProperty("mealCount").GetInt64());
        var selected = await JsonAsync(alice.SendAsync(HttpMethod.Get, "/diary?date=2026-12-04"));
        Assert.Equal("Asia/Tokyo", Text(selected, "timeZone"));
        Assert.Equal(1L, selected.GetProperty("mealCount").GetInt64());
        Assert.Equal(100000, selected.GetProperty("totals").GetProperty("kcalMilli").GetInt64());
        Assert.Equal(mealId, Text(Assert.Single(selected.GetProperty("meals").EnumerateArray()), "mealId"));
    }

    [Fact]
    public async Task DeletingThroughW1CascadesTheRealDiarySchemaAndRevokesTheSession()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var aliceDraft = Text(await CreateDraftAsync(alice, Lunch), "draftId");
        var bobDraft = Text(await CreateDraftAsync(bob, Lunch), "draftId");
        var aliceMeal = Text(await ConfirmAsync(alice, aliceDraft, "same-key"), "mealId");
        var bobMeal = Text(await ConfirmAsync(bob, bobDraft, "same-key"), "mealId");
        Assert.NotEqual(aliceMeal, bobMeal);
        var photo = InferenceApiTests.Encode(16, 16, SKEncodedImageFormat.Jpeg);
        await AttachPhotoAsync(alice, aliceMeal, photo);
        await AttachPhotoAsync(bob, bobMeal, photo);
        var bobPhoto = await FetchPhotoAsync(bob, bobMeal);
        await JsonAsync(alice.SendAsync(HttpMethod.Post, $"/meals/{aliceMeal}/edit-draft",
            new { expectedVersion = 1 }), HttpStatusCode.Created);
        await CreateDraftAsync(bob, Lunch);

        await using var database = IdentityTestSite.OpenDatabase(app);
        var aliceOwner = Assert.IsType<string>(await ScalarAsync(database, "SELECT owner_id FROM diary_meals WHERE id = $id", aliceMeal));
        var bobOwner = Assert.IsType<string>(await ScalarAsync(database, "SELECT owner_id FROM diary_meals WHERE id = $id", bobMeal));
        Assert.Equal("wal", await ScalarAsync(database, "PRAGMA journal_mode"));
        Assert.Equal(1L, await ScalarAsync(database, "PRAGMA foreign_keys"));
        Assert.Equal(PartialNutritionMigration, await ScalarAsync(database, "SELECT max(MigrationId) FROM __diary_migrations"));
        Assert.Equal("20261208062000_CopilotConnections",
            await ScalarAsync(database, "SELECT max(MigrationId) FROM __identity_migrations"));
        string[] tables = ["diary_drafts", "diary_meals", "diary_confirmations", "diary_confirmation_receipts", "diary_meal_photos"];
        foreach (var table in tables)
        {
            Assert.Equal(1L, await ScalarAsync(database, $"SELECT count(*) FROM {table} WHERE owner_id = $id", aliceOwner));
        }

        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var challenge = await RequestCodeAsync(alice, site.Mail, Alice, ChallengePurpose.DeleteAccount);
        await ScalarAsync(database, """
            CREATE TRIGGER reject_test_tombstone BEFORE INSERT ON account_deletions
            BEGIN SELECT RAISE(ABORT, 'fixture rejection'); END;
            """);
        await ProblemAsync(alice.SendAsync(HttpMethod.Delete, "/account", challenge), HttpStatusCode.InternalServerError, "internal_error");
        Assert.True((await alice.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        Assert.Equal(1L, await ScalarAsync(database, "SELECT count(*) FROM diary_meals WHERE owner_id = $id", aliceOwner));
        Assert.Equal(1L, await ScalarAsync(database, "SELECT count(*) FROM diary_meal_photos WHERE owner_id = $id", aliceOwner));
        Assert.Equal(0L, await ScalarAsync(database, "SELECT count(*) FROM account_deletions"));
        await ScalarAsync(database, "DROP TRIGGER reject_test_tombstone");

        using var deleted = await alice.SendAsync(HttpMethod.Delete, "/account", challenge);
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        AssertPrivate(deleted);
        Assert.Equal(0L, await ScalarAsync(database, "SELECT count(*) FROM accounts WHERE id = $id", aliceOwner));
        Assert.Equal(site.Clock.GetUtcNow().ToUnixTimeMilliseconds(), await ScalarAsync(database,
            "SELECT deleted_at_unix_ms FROM account_deletions WHERE account_id = $id", aliceOwner));
        foreach (var table in tables)
        {
            Assert.Equal(0L, await ScalarAsync(database, $"SELECT count(*) FROM {table} WHERE owner_id = $id", aliceOwner));
            Assert.Equal(1L, await ScalarAsync(database, $"SELECT count(*) FROM {table} WHERE owner_id = $id", bobOwner));
        }
        Assert.Equal(0L, await ScalarAsync(database, "SELECT count(*) FROM pragma_foreign_key_check"));
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, "/diary"), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, "/drafts"), HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, $"/meals/{aliceMeal}/photo"), HttpStatusCode.Unauthorized,
            "authentication_required");
        await ProblemAsync(alice.SendAsync(HttpMethod.Get, "/meals?query=beans"), HttpStatusCode.Unauthorized, "authentication_required");
        Assert.False((await alice.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        await ProblemAsync(alice.SendAsync(HttpMethod.Post, $"/meals/{aliceMeal}/repeat-draft", new { expectedVersion = 1 }),
            HttpStatusCode.Unauthorized, "authentication_required");
        await ProblemAsync(RequestConfirm(alice, aliceDraft, "same-key"), HttpStatusCode.Unauthorized, "authentication_required");
        Assert.Equal(bobMeal, Text(await JsonAsync(bob.SendAsync(HttpMethod.Get, $"/meals/{bobMeal}")), "mealId"));
        Assert.Equal(bobPhoto, await FetchPhotoAsync(bob, bobMeal));
    }

    [Fact]
    public async Task OfflineDeletionRestoresAnOlderSqliteSchemaWithoutResurrectingPrivateData()
    {
        using var site = new IdentityTestSite(DateTimeOffset.UtcNow - TimeSpan.FromMinutes(5));
        using var app = site.Start();
        using var alice = IdentityTestSite.Browser(app);
        using var bob = IdentityTestSite.Browser(app);
        using var pending = IdentityTestSite.Browser(app);
        await SignInAsync(alice, site.Mail, Alice);
        await SignInAsync(bob, site.Mail, Bob);
        var aliceDraft = Text(await CreateDraftAsync(alice, Lunch), "draftId");
        var bobDraft = Text(await CreateDraftAsync(bob, Lunch), "draftId");
        var aliceMeal = Text(await ConfirmAsync(alice, aliceDraft, "same-key"), "mealId");
        var bobMeal = Text(await ConfirmAsync(bob, bobDraft, "same-key"), "mealId");
        await CreateDraftAsync(alice, Lunch);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        await pending.BootstrapAsync();
        var login = await RequestCodeAsync(pending, site.Mail, Alice, ChallengePurpose.SignIn);
        site.Clock.Advance(TimeSpan.FromMinutes(1));
        var deletion = await RequestCodeAsync(alice, site.Mail, Alice, ChallengePurpose.DeleteAccount);
        var deletedAt = site.Clock.GetUtcNow().ToUnixTimeMilliseconds();

        var stagedDirectory = site.CreatePrivateDirectory("restored");
        var stagedDatabase = Path.Combine(stagedDirectory, "nomnomcam.db");
        var connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = stagedDatabase, ForeignKeys = true, Pooling = false
        }.ToString();
        string aliceId, bobId, aliceDigest, oldChallenge;
        await using (var source = IdentityTestSite.OpenDatabase(app))
        await using (var snapshot = new SqliteConnection(connectionString))
        {
            await snapshot.OpenAsync();
            aliceId = Assert.IsType<string>(await ScalarAsync(source, "SELECT owner_id FROM diary_meals WHERE id = $id", aliceMeal));
            bobId = Assert.IsType<string>(await ScalarAsync(source, "SELECT owner_id FROM diary_meals WHERE id = $id", bobMeal));
            aliceDigest = Assert.IsType<string>(await ScalarAsync(source, "SELECT email_digest FROM accounts WHERE id = $id", aliceId));
            oldChallenge = Assert.IsType<string>(await ScalarAsync(source,
                "SELECT id FROM auth_challenges WHERE email_digest = $id AND purpose = 1 AND code_digest IS NOT NULL", aliceDigest));
            source.BackupDatabase(snapshot);
        }
        var options = new DbContextOptionsBuilder<IdentityDbContext>();
        IdentityDbContext.Configure(options, connectionString);
        await using (var oldIdentity = new IdentityDbContext(options.Options))
        {
            await oldIdentity.GetService<IMigrator>().MigrateAsync("20261206053657_InitialIdentity");
            Assert.Equal("20261206053657_InitialIdentity", Assert.Single(await oldIdentity.Database.GetAppliedMigrationsAsync()));
        }

        const UnixFileMode restoredFile = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead;
        const UnixFileMode restoredDirectory = restoredFile | UnixFileMode.UserExecute | UnixFileMode.GroupWrite |
            UnixFileMode.GroupExecute | UnixFileMode.OtherRead | UnixFileMode.OtherExecute;
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(stagedDirectory, restoredDirectory);
            File.SetUnixFileMode(stagedDatabase, restoredFile);
        }

        DeletionCliTest.AssertFailed(await DeletionCliTest.RunAsync("--export-deletions", site.DataDirectory), 1, "storage_unavailable");
        using (var deleted = await alice.SendAsync(HttpMethod.Delete, "/account", deletion, keepCookies: false))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        await app.DisposeAsync();

        var export = await DeletionCliTest.RunAsync("--export-deletions", site.DataDirectory);
        Assert.Equal(0, export.ExitCode);
        Assert.Empty(export.Error);
        using (var json = JsonDocument.Parse(export.Output))
        {
            var ledger = json.RootElement;
            Assert.Equal(new[] { "deletions", "exportedAtUnixMs", "version" }, ledger.EnumerateObject().Select(field => field.Name).Order());
            Assert.Equal(1, ledger.GetProperty("version").GetInt32());
            Assert.InRange(ledger.GetProperty("exportedAtUnixMs").GetInt64(), deletedAt, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            var tombstone = Assert.Single(ledger.GetProperty("deletions").EnumerateArray());
            Assert.Equal(new[] { "accountId", "deletedAtUnixMs" }, tombstone.EnumerateObject().Select(field => field.Name).Order());
            Assert.Equal(aliceId, Text(tombstone, "accountId"));
            Assert.Equal(deletedAt, tombstone.GetProperty("deletedAtUnixMs").GetInt64());
        }

        var firstApply = await DeletionCliTest.RunAsync("--reapply-deletions", stagedDirectory, export.Output);
        Assert.Equal(new DeletionCliTest.Result(0, "", ""), firstApply);
        var conflictingLedger = JsonSerializer.Serialize(new
        {
            version = 1,
            exportedAtUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            deletions = new[]
            {
                new { accountId = bobId, deletedAtUnixMs = deletedAt },
                new { accountId = aliceId, deletedAtUnixMs = deletedAt - 1 }
            }
        });
        DeletionCliTest.AssertFailed(await DeletionCliTest.RunAsync("--reapply-deletions", stagedDirectory, conflictingLedger),
            2, "invalid_deletion_ledger");
        var secondApply = await DeletionCliTest.RunAsync("--reapply-deletions", stagedDirectory, export.Output);
        Assert.Equal(firstApply, secondApply);
        var restoredExport = await DeletionCliTest.RunAsync("--export-deletions", stagedDirectory);
        Assert.Equal(0, restoredExport.ExitCode);
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(restoredDirectory, File.GetUnixFileMode(stagedDirectory));
            Assert.Equal(restoredFile, File.GetUnixFileMode(stagedDatabase));
        }

        await using (var restored = new SqliteConnection(connectionString))
        {
            await restored.OpenAsync();
            Assert.Equal("20261208062000_CopilotConnections",
                await ScalarAsync(restored, "SELECT max(MigrationId) FROM __identity_migrations"));
            Assert.Equal(PartialNutritionMigration, await ScalarAsync(restored, "SELECT max(MigrationId) FROM __diary_migrations"));
            Assert.Equal(0L, await ScalarAsync(restored, "SELECT count(*) FROM auth_challenges WHERE email_digest = $id", aliceDigest));
            Assert.Equal(1L, await ScalarAsync(restored, """
                SELECT count(*) FROM auth_challenges WHERE id = $id AND email_digest IS NULL AND code_digest IS NULL
                """, oldChallenge));
            Assert.Equal(0L, await ScalarAsync(restored, "SELECT count(*) FROM auth_sessions WHERE account_id = $id", aliceId));
            Assert.Equal(1L, await ScalarAsync(restored, "SELECT count(*) FROM account_deletions"));
            Assert.Equal(deletedAt, await ScalarAsync(restored,
                "SELECT deleted_at_unix_ms FROM account_deletions WHERE account_id = $id", aliceId));
            foreach (var table in new[] { "diary_drafts", "diary_meals", "diary_confirmations", "diary_confirmation_receipts" })
                Assert.Equal(0L, await ScalarAsync(restored, $"SELECT count(*) FROM {table} WHERE owner_id = $id", aliceId));
            Assert.Equal(0L, await ScalarAsync(restored, "SELECT count(*) FROM pragma_foreign_key_check"));
        }
        Assert.False(Directory.Exists(Path.Combine(stagedDirectory, "keys"))); // The CLI never initializes the HTTP stack.
        Assert.False(File.Exists(Path.Combine(stagedDirectory, "identity.lookup.v1")));
        var stagedLookup = Path.Combine(stagedDirectory, "identity.lookup.v1");
        File.Copy(Path.Combine(site.DataDirectory, "identity.lookup.v1"), stagedLookup);
        var stagedKeys = site.CreatePrivateDirectory(Path.Combine("restored", "keys"));
        foreach (var key in Directory.GetFiles(Path.Combine(site.DataDirectory, "keys"), "key-*.xml"))
            File.Copy(key, Path.Combine(stagedKeys, Path.GetFileName(key)));
        const UnixFileMode copiedKeyring = restoredDirectory & ~UnixFileMode.GroupWrite;
        const UnixFileMode copiedLookup = restoredFile | UnixFileMode.OtherRead;
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(stagedKeys, copiedKeyring);
            File.SetUnixFileMode(stagedLookup, copiedLookup);
        }

        using var restoredApp = site.Start(("NomNomCam:DataDirectory", stagedDirectory));
        using var oldAlice = IdentityTestSite.Browser(restoredApp, cookies: alice.Cookies);
        using var oldBob = IdentityTestSite.Browser(restoredApp, cookies: bob.Cookies);
        using var oldPending = IdentityTestSite.Browser(restoredApp, cookies: pending.Cookies);
        Assert.False((await oldAlice.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
        await ProblemAsync(oldAlice.SendAsync(HttpMethod.Get, "/diary"), HttpStatusCode.Unauthorized, "authentication_required");
        Assert.Equal(bobMeal, Text(await JsonAsync(oldBob.SendAsync(HttpMethod.Get, $"/meals/{bobMeal}")), "mealId"));
        await oldPending.BootstrapAsync();
        await ProblemAsync(oldPending.SendAsync(HttpMethod.Post, "/auth/verify", login), HttpStatusCode.BadRequest, "invalid_challenge");
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(restoredDirectory, File.GetUnixFileMode(stagedDirectory));
            Assert.Equal(restoredFile, File.GetUnixFileMode(stagedDatabase));
            Assert.Equal(copiedKeyring, File.GetUnixFileMode(stagedKeys));
            Assert.Equal(copiedLookup, File.GetUnixFileMode(stagedLookup));
        }
    }

    [Fact]
    public async Task PublishedV1ContractMatchesTheMountedApiAndDeclaresLeanConfirmation()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var browser = IdentityTestSite.Browser(app);
        var spec = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/openapi.json"));
        string[] methods = ["get", "post", "patch", "put", "delete"];
        var paths = spec.GetProperty("paths");
        var documented = paths.EnumerateObject().SelectMany(path => path.Value.EnumerateObject()
            .Where(operation => methods.Contains(operation.Name)).Select(operation => $"{operation.Name} {path.Name}"));
        var actual = app.Services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>()
            .Where(endpoint => endpoint.RoutePattern.RawText?.StartsWith("/api/v1/", StringComparison.Ordinal) == true)
            .SelectMany(endpoint => endpoint.Metadata.GetMetadata<IHttpMethodMetadata>()!.HttpMethods
                .Select(method => $"{method.ToLowerInvariant()} {endpoint.RoutePattern.RawText!.TrimEnd('/')}"));
        Assert.Equal(actual.Order(StringComparer.Ordinal), documented.Order(StringComparer.Ordinal));

        var drafts = paths.GetProperty("/api/v1/drafts").GetProperty("get");
        Assert.Equal("listDiaryDrafts", Text(drafts, "operationId"));
        Assert.True(Assert.Single(drafts.GetProperty("security").EnumerateArray()).TryGetProperty("nomNomCamSession", out _));
        var page = drafts.GetProperty("responses").GetProperty("200");
        Assert.Equal("#/components/headers/PrivateNoStore", Text(page.GetProperty("headers").GetProperty("Cache-Control"), "$ref"));
        Assert.Equal("#/components/schemas/DiaryDraftPageV1",
            Text(page.GetProperty("content").GetProperty("application/json").GetProperty("schema"), "$ref"));

        var confirm = paths.GetProperty("/api/v1/drafts/{draftId}/confirm").GetProperty("post");
        Assert.True(Assert.Single(confirm.GetProperty("security").EnumerateArray()).TryGetProperty("nomNomCamSession", out _));
        Assert.Contains(confirm.GetProperty("parameters").EnumerateArray(),
            parameter => parameter.TryGetProperty("$ref", out var reference) &&
                reference.GetString() == "#/components/parameters/CsrfToken");
        var schema = confirm.GetProperty("responses").GetProperty("200").GetProperty("content")
            .GetProperty("application/json").GetProperty("schema");
        Assert.Equal("#/components/schemas/MealConfirmationV1", Text(schema, "$ref"));
        var schemas = spec.GetProperty("components").GetProperty("schemas");
        var receipt = schemas.GetProperty("MealConfirmationV1");
        Assert.Equal(new[] { "mealId", "version" }, receipt.GetProperty("properties").EnumerateObject().Select(p => p.Name).Order());
        Assert.False(receipt.GetProperty("additionalProperties").GetBoolean());
        var confirmBodies = confirm.GetProperty("requestBody").GetProperty("content");
        Assert.Equal("#/components/schemas/DiaryDraftRevisionV1",
            Text(confirmBodies.GetProperty("application/json").GetProperty("schema"), "$ref"));
        Assert.Equal("#/components/schemas/DiaryDraftPhotoConfirmationV1",
            Text(confirmBodies.GetProperty("multipart/form-data").GetProperty("schema"), "$ref"));
        var photoConfirmation = schemas.GetProperty("DiaryDraftPhotoConfirmationV1");
        Assert.Equal(new[] { "baseRevision", "image" }, photoConfirmation.GetProperty("required").EnumerateArray()
            .Select(property => property.GetString()));
        Assert.Equal("binary", Text(photoConfirmation.GetProperty("properties").GetProperty("image"), "format"));
        var photo = paths.GetProperty("/api/v1/meals/{mealId}/photo");
        var getPhoto = photo.GetProperty("get").GetProperty("responses").GetProperty("200");
        Assert.Equal("binary", Text(getPhoto.GetProperty("content").GetProperty("image/jpeg").GetProperty("schema"), "format"));
        Assert.Equal("nosniff", Text(getPhoto.GetProperty("headers").GetProperty("X-Content-Type-Options").GetProperty("schema"), "const"));
        var putPhoto = photo.GetProperty("put").GetProperty("requestBody").GetProperty("content")
            .GetProperty("multipart/form-data").GetProperty("schema");
        Assert.Equal("image", Assert.Single(putPhoto.GetProperty("required").EnumerateArray()).GetString());
        var matches = paths.GetProperty("/api/v1/meals/photo-matches").GetProperty("post");
        var matchUpload = matches.GetProperty("requestBody").GetProperty("content").GetProperty("multipart/form-data")
            .GetProperty("schema");
        Assert.Equal("image", Assert.Single(matchUpload.GetProperty("required").EnumerateArray()).GetString());
        Assert.Equal("binary", Text(matchUpload.GetProperty("properties").GetProperty("image"), "format"));
        Assert.Contains("photo_matches_unavailable",
            Text(matches.GetProperty("responses").GetProperty("503"), "description"));
        Assert.Equal(new[] { "diaryDate", "mealId", "title" },
            schemas.GetProperty("DiaryPhotoMatchV1").GetProperty("properties").EnumerateObject().Select(p => p.Name).Order());
        foreach (var type in new[] { "DiaryMealV1", "DiaryMealSummaryV1" })
            Assert.Equal("boolean", Text(schemas.GetProperty(type).GetProperty("properties").GetProperty("hasPhoto"), "type"));
    }

    internal static async Task SignInAsync(BrowserClient browser, TestMailbox mailbox, string address)
    {
        await browser.BootstrapAsync();
        var challenge = await RequestCodeAsync(browser, mailbox, address, ChallengePurpose.SignIn);
        await JsonAsync(browser.SendAsync(HttpMethod.Post, "/auth/verify", challenge));
        Assert.True((await browser.BootstrapAsync()).GetProperty("authenticated").GetBoolean());
    }

    private static async Task<object> RequestCodeAsync(BrowserClient browser, TestMailbox mailbox, string address,
        ChallengePurpose purpose)
    {
        var challenge = await JsonAsync(browser.SendAsync(HttpMethod.Post, "/auth/code",
            new { email = address, purpose = purpose == ChallengePurpose.SignIn ? "sign_in" : "delete_account" }),
            HttpStatusCode.Accepted);
        return new { challengeId = Text(challenge, "challengeId"), code = mailbox.Code(address, purpose) };
    }

    internal static Task<JsonElement> CreateDraftAsync(BrowserClient browser, DiaryDocumentInput input) =>
        JsonAsync(browser.SendAsync(HttpMethod.Post, "/drafts", input), HttpStatusCode.Created);

    private static Task<HttpResponseMessage> RequestConfirm(BrowserClient browser, string id, string key) =>
        browser.SendAsync(HttpMethod.Post, $"/drafts/{id}/confirm", new { expectedRevision = 1 },
            request => request.Headers.Add("Idempotency-Key", key));

    private static async Task<JsonElement> ConfirmAsync(BrowserClient browser, string id, string key)
    {
        var receipt = await JsonAsync(RequestConfirm(browser, id, key));
        Assert.Equal(new[] { "mealId", "version" }, receipt.EnumerateObject().Select(property => property.Name).Order());
        Assert.Equal(1, receipt.GetProperty("version").GetInt32());
        return receipt;
    }

    internal static async Task<JsonElement> JsonAsync(Task<HttpResponseMessage> request, HttpStatusCode status = HttpStatusCode.OK)
    {
        using var response = await request;
        var text = await response.Content.ReadAsStringAsync();
        Assert.True(status == response.StatusCode, $"Expected {status}, received {response.StatusCode}: {text}");
        AssertPrivate(response);
        using var json = JsonDocument.Parse(text);
        return json.RootElement.Clone();
    }

    internal static async Task ProblemAsync(Task<HttpResponseMessage> request, HttpStatusCode status, string code)
    {
        using var response = await request;
        Assert.Equal(status, response.StatusCode);
        AssertPrivate(response);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(code, Text(body, "code"));
        Assert.Equal(response.Headers.GetValues("X-Request-ID").Single(), Text(body, "requestId"));
    }

    private static string Text(JsonElement json, string name) => json.GetProperty(name).GetString()!;

    private static async Task<object?> ScalarAsync(SqliteConnection database, string sql, string? id = null)
    {
        await using var command = database.CreateCommand();
        command.CommandText = sql;
        if (id is not null) command.Parameters.AddWithValue("$id", id);
        return await command.ExecuteScalarAsync();
    }
}
