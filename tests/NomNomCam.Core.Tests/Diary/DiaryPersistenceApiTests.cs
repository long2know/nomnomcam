using System.Net;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using NomNomCam.Api.Diary;
using Xunit;
using static NomNomCam.Core.Tests.Diary.DiaryTestHost;

namespace NomNomCam.Core.Tests.Diary;

public sealed class DiaryPersistenceApiTests
{
    [Fact]
    public async Task PartialNutritionMigrationPreservesLinkedDataAndRefusesALossyDowngrade()
    {
        await using var host = await StartAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DiaryDbContext>();
        const string previous = "20261208050144_MealPhotoEmbeddings";
        await db.Database.MigrateAsync(previous);
        var draft = await host.CreateAsync();
        var id = Id(draft, "draftId");
        var receipt = await host.ConfirmAsync(id, 1, "before-upgrade");
        var mealId = Id(receipt, "mealId");
        var edit = await JsonAsync(host.SendAsync(HttpMethod.Post, $"meals/{mealId}/edit-draft", new { expectedVersion = 1 }),
            HttpStatusCode.Created);
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"INSERT INTO diary_meal_photos (owner_id, meal_id, jpeg_data) VALUES ({Alice}, {mealId}, X'0102')");
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"INSERT INTO diary_meal_photo_embeddings (owner_id, meal_id, model_version, vector) VALUES ({Alice}, {mealId}, 'fixture', X'01020304')");
        var gap = await host.CreateAsync(Lunch with
        {
            Items = [Lunch.Items[0] with { ManualPerUnit = new(4500, 0, null, null) },
                new(true, new(1, "unspecified"), Name: "Unmeasured side")]
        });
        var gapId = Id(gap, "draftId");
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"UPDATE diary_drafts SET document_json = json_remove(document_json, '$.knownSubtotal') WHERE owner_id = {Alice} AND id = {gapId}");
        var old = await host.MealAsync(mealId);
        await db.Database.MigrateAsync();
        Assert.Equal(old.GetRawText(), (await host.MealAsync(mealId)).GetRawText());
        Assert.Equal(receipt.GetRawText(), (await host.ConfirmAsync(id, 1, "before-upgrade")).GetRawText());
        Assert.Equal(edit.GetRawText(), (await JsonAsync(host.SendAsync(HttpMethod.Get, $"drafts/{Id(edit, "draftId")}"))).GetRawText());
        Assert.Equal("0102", await host.ScalarAsync("SELECT hex(jpeg_data) FROM diary_meal_photos"));
        Assert.Equal("01020304", await host.ScalarAsync("SELECT hex(vector) FROM diary_meal_photo_embeddings"));
        Assert.Equal(0L, await host.ScalarAsync("SELECT COUNT(*) FROM pragma_foreign_key_check"));

        await host.ConfirmAsync(gapId, 1, "after-upgrade");
        Assert.Equal(104500, (await host.DayAsync()).GetProperty("knownSubtotal").GetProperty("kcalMilli").GetInt64());
        var failure = await Assert.ThrowsAsync<SqliteException>(() => db.Database.MigrateAsync(previous));
        Assert.Equal(275, failure.SqliteExtendedErrorCode); // SQLITE_CONSTRAINT_CHECK
        Assert.Equal(1L, await host.ScalarAsync("SELECT COUNT(*) FROM diary_meals WHERE kcal_milli IS NULL"));
        Assert.Equal(2L, (await host.DayAsync()).GetProperty("mealCount").GetInt64());
    }

    [Fact]
    public async Task PrivateRoutesChallengeAndUnknownAndUnownedResourcesReturnTheSameProblems()
    {
        await using var host = await StartAsync();
        var draftId = Id(await host.CreateAsync(), "draftId");
        var nonexistent = Guid.NewGuid().ToString("D");
        var draftRoutes = new (HttpMethod Method, string Suffix, object? Body, string? Key)[]
        {
            (HttpMethod.Get, "", null, null),
            (HttpMethod.Patch, "", new { expectedRevision = 1, document = Lunch }, null),
            (HttpMethod.Delete, "?expectedRevision=1", null, null),
            (HttpMethod.Post, "/confirm", new { expectedRevision = 1 }, "private")
        };
        foreach (var route in draftRoutes)
        {
            await ProblemAsync(host.SendAsync(route.Method, $"drafts/{draftId}{route.Suffix}",
                route.Body, route.Key, Bob), 404, "not_found");
            await ProblemAsync(host.SendAsync(route.Method, $"drafts/{nonexistent}{route.Suffix}",
                route.Body, route.Key, Bob), 404, "not_found");
            using var anonymous = await host.SendAsync(route.Method, $"drafts/{draftId}{route.Suffix}",
                route.Body, route.Key, owner: null);
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        }

        var meal = await host.ConfirmAsync(draftId, 1, "private");
        var mealId = Id(meal, "mealId");
        var mealRoutes = new (HttpMethod Method, string Suffix, object? Body)[]
        {
            (HttpMethod.Get, "", null),
            (HttpMethod.Delete, "?expectedVersion=1", null),
            (HttpMethod.Post, "/edit-draft", new { expectedVersion = 1 })
        };
        foreach (var route in mealRoutes)
        {
            await ProblemAsync(host.SendAsync(route.Method, $"meals/{mealId}{route.Suffix}",
                route.Body, owner: Bob), 404, "not_found");
            await ProblemAsync(host.SendAsync(route.Method, $"meals/{nonexistent}{route.Suffix}",
                route.Body, owner: Bob), 404, "not_found");
            using var anonymous = await host.SendAsync(route.Method, $"meals/{mealId}{route.Suffix}", route.Body, owner: null);
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        }

        foreach (var path in new[] { "foods", "diary", "drafts", "meals" })
        {
            using var anonymous = await host.SendAsync(HttpMethod.Get, path, owner: null);
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        }

        using var anonymousCreate = await host.SendAsync(HttpMethod.Post, "drafts", Lunch, owner: null);
        Assert.Equal(HttpStatusCode.Unauthorized, anonymousCreate.StatusCode);
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{draftId}/confirm",
            new { expectedRevision = 1 }, "private", Bob), 404, "not_found");
        Assert.Empty((await JsonAsync(host.SendAsync(HttpMethod.Get, "meals", owner: Bob)))
            .GetProperty("meals").EnumerateArray());
        Assert.Equal(0L, (await host.DayAsync(Bob)).GetProperty("mealCount").GetInt64());

        using var retiredToday = await host.SendAsync(HttpMethod.Get, "diary/today");
        Assert.Equal(HttpStatusCode.NotFound, retiredToday.StatusCode);
        using var retiredCorrection = await host.SendAsync(HttpMethod.Post, $"meals/{mealId}/corrections",
            new { expectedVersion = 1 });
        Assert.Equal(HttpStatusCode.NotFound, retiredCorrection.StatusCode);
        using var retiredUpdate = await host.SendAsync(HttpMethod.Put, $"drafts/{draftId}",
            new { expectedRevision = 1, document = Lunch });
        Assert.Equal(HttpStatusCode.MethodNotAllowed, retiredUpdate.StatusCode);

        var bobsDraft = await host.CreateAsync(owner: Bob);
        var bobsMeal = await host.ConfirmAsync(Id(bobsDraft, "draftId"), 1, "private", Bob);
        Assert.NotEqual(mealId, Id(bobsMeal, "mealId"));
        Assert.Equal(meal.GetRawText(), (await host.ConfirmAsync(draftId, 1, "private")).GetRawText());
    }

    [Fact]
    public async Task ParallelKeysShareOneImmutableOutcomeAndAnExistingKeyRejectsOtherIntent()
    {
        await using var host = await StartAsync();
        var draftId = Id(await host.CreateAsync(), "draftId");
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var attempts = Enumerable.Range(0, 6).Select(async index =>
        {
            await release.Task;
            return await host.ConfirmAsync(draftId, 1, $"parallel-{index % 3}");
        }).ToArray();
        release.SetResult();
        var receipts = await Task.WhenAll(attempts);
        var snapshot = receipts[0];
        Assert.All(receipts, result => Assert.Equal(snapshot.GetRawText(), result.GetRawText()));
        Assert.Equal(1L, await host.ScalarAsync("SELECT count(*) FROM diary_meals"));
        Assert.Equal(1L, await host.ScalarAsync("SELECT count(*) FROM diary_confirmations"));
        Assert.Equal(3L, await host.ScalarAsync("SELECT count(*) FROM diary_confirmation_receipts"));
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM diary_drafts"));

        var otherDraftId = Id(await host.CreateAsync(), "draftId");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{otherDraftId}/confirm",
            new { expectedRevision = 1 }, "parallel-0"), 409, "idempotency_conflict");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{draftId}/confirm",
            new { expectedRevision = 2 }, "parallel-0"), 409, "idempotency_conflict");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{draftId}/confirm",
            new { expectedRevision = 2 }, "not-receipted"), 409, "draft_revision_conflict");
        Assert.Equal(3L, await host.ScalarAsync("SELECT count(*) FROM diary_confirmation_receipts"));
        Assert.Equal(1, (await JsonAsync(host.SendAsync(HttpMethod.Get, $"drafts/{otherDraftId}")))
            .GetProperty("revision").GetInt32());
    }

    [Fact]
    public async Task CancellationAfterTheDatabaseSaveRollsBackTheDraftMealAndReceiptTogether()
    {
        var interceptor = new CancelAfterSave();
        await using var host = await StartAsync(interceptor);
        var draftId = Id(await host.CreateAsync(), "draftId");
        var route = $"drafts/{draftId}/confirm";
        using var abort = new CancellationTokenSource();
        interceptor.Arm(abort);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            host.SendAsync(HttpMethod.Post, route, new { expectedRevision = 1 }, "aborted", ct: abort.Token));
        Assert.True(interceptor.Cancelled);
        Assert.Equal(1, (await JsonAsync(host.SendAsync(HttpMethod.Get, $"drafts/{draftId}")))
            .GetProperty("revision").GetInt32());
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM diary_meals"));
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM diary_confirmations"));
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM diary_confirmation_receipts"));

        var confirmed = await host.ConfirmAsync(draftId, 1, "aborted");
        Assert.Equal(1, confirmed.GetProperty("version").GetInt32());
        Assert.Equal(1L, (await host.DayAsync()).GetProperty("mealCount").GetInt64());
    }

    [Fact]
    public async Task ResumableDraftsPageByLastSaveThenIdAndSkipEmptyDiscardedAndOtherAccounts()
    {
        await using var host = await StartAsync();
        var saved = Id(await host.CreateAsync(), "draftId");
        host.Clock.Advance(TimeSpan.FromMinutes(1));
        var tied = new[]
        {
            Id(await host.CreateAsync(), "draftId"),
            Id(await host.CreateAsync(Lunch with { Items = [Lunch.Items[0] with { Included = false }] }), "draftId")
        }.OrderDescending(StringComparer.Ordinal).ToArray();
        host.Clock.Advance(TimeSpan.FromMinutes(1));
        await JsonAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{saved}",
            new { expectedRevision = 1, document = Lunch with { Title = "Revised lunch" } }));
        await host.CreateAsync(Lunch with { Items = [] });
        await host.CreateAsync(owner: Bob);
        var discarded = Id(await host.CreateAsync(), "draftId");
        using var deleted = await host.SendAsync(HttpMethod.Delete, $"drafts/{discarded}?expectedRevision=1");
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);

        var first = await JsonAsync(host.SendAsync(HttpMethod.Get, "drafts?limit=2"));
        var rows = first.GetProperty("drafts").EnumerateArray().ToArray();
        Assert.Equal(new[] { saved, tied[0] }, rows.Select(row => Id(row, "draftId")));
        Assert.Equal("Revised lunch", Id(rows[0], "title"));
        var cursor = Id(first, "nextCursor");
        var second = await JsonAsync(host.SendAsync(HttpMethod.Get, $"drafts?cursor={cursor}"));
        Assert.Equal(tied[1], Id(Assert.Single(second.GetProperty("drafts").EnumerateArray()), "draftId"));
        Assert.Null(second.GetProperty("nextCursor").GetString());
        Assert.Equal(0L, (await host.DayAsync()).GetProperty("mealCount").GetInt64());

        foreach (var query in new[] { "limit=0", "limit=51", "limit=2&limit=2", "cursor=a&cursor=b", $"owner={Bob}" })
            await ProblemAsync(host.SendAsync(HttpMethod.Get, $"drafts?{query}"), 400, "invalid_request");
        foreach (var value in new[] { "", "not-a-cursor", cursor + "!", new string('a', 193) })
            await ProblemAsync(host.SendAsync(HttpMethod.Get, $"drafts?cursor={value}"), 400, "invalid_cursor");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"drafts?cursor={cursor}", owner: Bob), 400, "invalid_cursor");
    }

    [Fact]
    public async Task ResumableCorrectionsRequireTheCurrentVersionOfALiveMeal()
    {
        await using var host = await StartAsync();
        var draft = Id(await host.CreateAsync(), "draftId");
        var mealId = Id(await host.ConfirmAsync(draft, 1, "first"), "mealId");
        async Task<string> Open(int version) => Id(await JsonAsync(host.SendAsync(HttpMethod.Post,
            $"meals/{mealId}/edit-draft", new { expectedVersion = version }), HttpStatusCode.Created), "draftId");
        var current = await Open(1);
        var stale = await Open(1);
        var drafts = (await JsonAsync(host.SendAsync(HttpMethod.Get, "drafts"))).GetProperty("drafts");
        Assert.Equal(2, drafts.GetArrayLength());
        Assert.All(drafts.EnumerateArray(), row => Assert.True(row.GetProperty("isCorrection").GetBoolean()));
        await host.ConfirmAsync(current, 1, "updated");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{stale}/confirm",
            new { expectedRevision = 1 }, "outdated"), 409, "meal_version_conflict");
        Assert.Empty((await JsonAsync(host.SendAsync(HttpMethod.Get, "drafts"))).GetProperty("drafts").EnumerateArray());
        await Open(2);
        using var removed = await host.SendAsync(HttpMethod.Delete, $"meals/{mealId}?expectedVersion=2");
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        Assert.Empty((await JsonAsync(host.SendAsync(HttpMethod.Get, "drafts"))).GetProperty("drafts").EnumerateArray());
    }

    [Fact]
    public async Task SevenDaysAtTheExactCutoffExpiresOnlyUntouchedDraftsAndPrunesTheirRows()
    {
        await using var host = await StartAsync();
        var old = await host.CreateAsync();
        var oldId = Id(old, "draftId");
        var keptId = Id(await host.CreateAsync(owner: Bob), "draftId");
        var createdAt = host.Clock.GetUtcNow();
        Assert.Equal(createdAt.AddDays(7), old.GetProperty("expiresAtUtc").GetDateTimeOffset());
        host.Clock.Advance(TimeSpan.FromDays(6));
        await ProblemAsync(host.SendAsync(HttpMethod.Delete, $"drafts/{keptId}?expectedRevision=2", owner: Bob),
            409, "draft_revision_conflict");
        var renewed = await JsonAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{keptId}",
            new { expectedRevision = 1, document = Lunch }, owner: Bob));
        Assert.Equal(createdAt.AddDays(13), renewed.GetProperty("expiresAtUtc").GetDateTimeOffset());
        host.Clock.Advance(TimeSpan.FromDays(1));
        Assert.Empty((await JsonAsync(host.SendAsync(HttpMethod.Get, "drafts"))).GetProperty("drafts").EnumerateArray());
        Assert.Equal(keptId, Id(Assert.Single((await JsonAsync(host.SendAsync(HttpMethod.Get, "drafts", owner: Bob)))
            .GetProperty("drafts").EnumerateArray()), "draftId"));
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"drafts/{oldId}"), 404, "not_found");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{oldId}/confirm", new { expectedRevision = 1 }, "old"),
            404, "not_found");
        Assert.Equal(2L, await host.ScalarAsync("SELECT count(*) FROM diary_drafts"));
        Assert.Equal(1, await host.Services.PruneExpiredDiaryDraftsAsync());
        Assert.Equal(1L, await host.ScalarAsync("SELECT count(*) FROM diary_drafts"));
        Assert.Equal(2, (await JsonAsync(host.SendAsync(HttpMethod.Get, $"drafts/{keptId}", owner: Bob)))
            .GetProperty("revision").GetInt32());
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM diary_meals"));
    }

    [Fact]
    public async Task SeparateMigrationsPreserveIdentityAndPhysicalAccountDeletionCascadesEveryDiaryTable()
    {
        await using var host = await StartAsync();
        var aliceDraft = Id(await host.CreateAsync(), "draftId");
        var bobDraft = Id(await host.CreateAsync(owner: Bob), "draftId");
        var aliceMeal = await host.ConfirmAsync(aliceDraft, 1, "same");
        await host.ConfirmAsync(bobDraft, 1, "same", Bob);
        await JsonAsync(host.SendAsync(HttpMethod.Post, $"meals/{Id(aliceMeal, "mealId")}/edit-draft",
            new { expectedVersion = 1 }), HttpStatusCode.Created);
        await host.CreateAsync(owner: Bob);
        await host.Services.MigrateDiaryAsync();
        Assert.Equal("wal", await host.ScalarAsync("PRAGMA journal_mode"));
        Assert.Equal("TestIdentitySeam", await host.ScalarAsync("SELECT MigrationId FROM __identity_migrations"));
        Assert.Equal("20261210000616_PartialMealNutrition", await host.ScalarAsync("SELECT max(MigrationId) FROM __diary_migrations"));
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM pragma_foreign_key_check"));

        await host.ScalarAsync("DELETE FROM accounts WHERE id = $owner", Alice);
        foreach (var table in new[] { "diary_drafts", "diary_meals", "diary_confirmations", "diary_confirmation_receipts" })
        {
            Assert.Equal(0L, await host.ScalarAsync($"SELECT count(*) FROM {table} WHERE owner_id = $owner", Alice));
            Assert.Equal(1L, await host.ScalarAsync($"SELECT count(*) FROM {table} WHERE owner_id = $owner", Bob));
        }

        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{aliceDraft}/confirm",
            new { expectedRevision = 1 }, "same"), 404, "not_found");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts", Lunch), 404, "not_found");
    }

    private sealed class CancelAfterSave : SaveChangesInterceptor
    {
        private CancellationTokenSource? next;
        public bool Cancelled { get; private set; }
        public void Arm(CancellationTokenSource abort) => Interlocked.Exchange(ref next, abort);
        public override ValueTask<int> SavedChangesAsync(SaveChangesCompletedEventData eventData, int result,
            CancellationToken cancellationToken = default)
        {
            if (Interlocked.Exchange(ref next, null) is { } abort)
            {
                Cancelled = true;
                abort.Cancel();
                throw new OperationCanceledException(abort.Token);
            }

            return ValueTask.FromResult(result);
        }
    }
}
