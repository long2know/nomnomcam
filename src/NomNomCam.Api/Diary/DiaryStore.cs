using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using NomNomCam.Core.Diary;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace NomNomCam.Api.Diary;

internal sealed record CorrectionTarget(string MealId, int ExpectedVersion);
internal sealed record Draft(string DraftId, int Revision, DateTimeOffset ExpiresAtUtc, CorrectionTarget? Correction,
    DiaryDocument Document);
internal sealed record DraftSummary(string DraftId, string Title, string DiaryDate, DateTimeOffset ExpiresAtUtc, bool IsCorrection);
internal sealed record DraftPage(IReadOnlyList<DraftSummary> Drafts, string? NextCursor);
internal sealed record ConfirmationResult(string MealId, int Version);
internal sealed record Meal(string MealId, int Version, DateTimeOffset ConfirmedAtUtc, DiaryDocument Document, bool HasPhoto);
internal sealed record MealSummary(string MealId, int Version, string Title, DateTimeOffset EatenAtUtc,
    string EntryTimeZone, DateOnly DiaryDate, NutritionFields Totals, bool HasPhoto,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Description,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] NutritionFields? KnownSubtotal);
internal sealed record HistoryPage(IReadOnlyList<MealSummary> Meals, string? NextCursor);
internal sealed record DiaryDay(DateOnly DiaryDate, string TimeZone, long MealCount, NutritionFields Totals,
    IReadOnlyList<MealSummary> Meals, string? NextCursor,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] NutritionFields? KnownSubtotal);

internal sealed class DiaryFailure(int status, string code, string? detail = null, string? problemType = null) : Exception(detail)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
    public string? Detail { get; } = detail;
    internal string? ProblemType { get; } = problemType;

    public static DiaryFailure NotFound() => new(404, "not_found");
    public static DiaryFailure RevisionConflict() => new(409, "draft_revision_conflict");
    public static DiaryFailure VersionConflict() => new(409, "meal_version_conflict");
}

internal sealed class DiaryStore(DiaryDbContext db, TimeProvider clock)
{
    private static readonly JsonSerializerOptions SnapshotJson = new(JsonSerializerDefaults.Web);

    public Task<Draft> CreateDraftAsync(string owner, DiaryDocumentInput input, string zone, CancellationToken ct) =>
        WriteAsync(async () =>
        {
            if (!await db.Accounts.AnyAsync(account => account.Id == owner, ct))
            {
                throw DiaryFailure.NotFound();
            }

            var document = DiaryEditor.Save(input, zone);
            return AddDraft(owner, document);
        }, ct);

    public async Task<Draft> GetDraftAsync(string owner, string draftId, CancellationToken ct)
    {
        var now = clock.GetUtcNow().UtcTicks;
        var row = await db.Drafts.AsNoTracking().SingleOrDefaultAsync(draft =>
            draft.OwnerId == owner && draft.Id == draftId && draft.ExpiresAtUtcTicks > now, ct)
            ?? throw DiaryFailure.NotFound();
        return DraftView(row, ReadSnapshot<DiaryDocument>(row.DocumentJson));
    }

    public async Task<DraftPage> ListDraftsAsync(string owner, DraftPosition? after, int limit, CancellationToken ct)
    {
        var now = clock.GetUtcNow().UtcTicks;
        var query = db.Drafts.AsNoTracking().Where(draft =>
            draft.OwnerId == owner && draft.ExpiresAtUtcTicks > now &&
            DiaryDbContext.JsonText(draft.DocumentJson, "$.items[0].id") != null &&
            (draft.CorrectionMealId == null || db.Meals.Any(meal => meal.OwnerId == draft.OwnerId &&
                meal.Id == draft.CorrectionMealId && meal.Version == draft.CorrectionMealVersion)));
        if (after is not null)
        {
            query = query.Where(draft => draft.ExpiresAtUtcTicks < after.ExpiresAtUtcTicks ||
                draft.ExpiresAtUtcTicks == after.ExpiresAtUtcTicks && string.Compare(draft.Id, after.DraftId) < 0);
        }

        // Each save sets expiry to seven days later, so this is also last-save order.
        var drafts = await query.OrderByDescending(draft => draft.ExpiresAtUtcTicks).ThenByDescending(draft => draft.Id)
            .Take(limit + 1).Select(draft => new DraftSummary(draft.Id,
                DiaryDbContext.JsonText(draft.DocumentJson, "$.title")!,
                DiaryDbContext.JsonText(draft.DocumentJson, "$.diaryDate")!,
                FromTicks(draft.ExpiresAtUtcTicks), draft.CorrectionMealId != null)).ToListAsync(ct);
        if (drafts.Count <= limit)
            return new DraftPage(drafts, null);

        drafts.RemoveAt(limit);
        return new DraftPage(drafts, DraftPosition.Encode(drafts[^1], owner));
    }

    public Task<Draft> UpdateDraftAsync(string owner, string draftId, int expectedRevision, DiaryDocumentInput input,
        CancellationToken ct, Func<DiaryDocument, DiaryDocument>? acceptProposal = null) => WriteAsync(async () =>
        {
            var now = clock.GetUtcNow();
            var row = await ActiveDraftAsync(owner, draftId, now, ct);
            EnsureRevision(row, expectedRevision);
            var prior = ReadSnapshot<DiaryDocument>(row.DocumentJson);
            var document = acceptProposal is null ? DiaryEditor.Save(input, prior.EntryTimeZone, prior) : acceptProposal(prior);
            row.DocumentJson = WriteSnapshot(document);
            row.Revision = checked(row.Revision + 1);
            row.ExpiresAtUtcTicks = now.AddDays(7).UtcTicks;
            return DraftView(row, document);
        }, ct);

    public Task DiscardDraftAsync(string owner, string draftId, int expectedRevision, CancellationToken ct) =>
        WriteAsync(async () =>
        {
            var row = await ActiveDraftAsync(owner, draftId, clock.GetUtcNow(), ct);
            EnsureRevision(row, expectedRevision);
            db.Drafts.Remove(row);
            return true;
        }, ct);

    public Task<Draft> OpenCorrectionAsync(string owner, string mealId, int expectedVersion, CancellationToken ct) =>
        WriteAsync(async () =>
        {
            var meal = await GetMealAsync(owner, mealId, ct);
            if (meal.Version != expectedVersion)
            {
                throw DiaryFailure.VersionConflict();
            }

            return AddDraft(owner, meal.Document, new CorrectionTarget(meal.MealId, meal.Version));
        }, ct);

    public Task<Draft> OpenRepeatAsync(string owner, string mealId, int expectedVersion, string zoneId, TimeZoneInfo zone,
        CancellationToken ct) => WriteAsync(async () =>
        {
            var meal = await GetMealAsync(owner, mealId, ct);
            if (meal.Version != expectedVersion)
                throw DiaryFailure.VersionConflict();

            var now = clock.GetUtcNow();
            var groups = meal.Document.Items.Where(item => item.GroupId is not null).Select(item => item.GroupId!)
                .Distinct(StringComparer.Ordinal).ToDictionary(id => id, _ => NewId(), StringComparer.Ordinal);
            return AddDraft(owner, meal.Document with
            {
                EatenAtUtc = now,
                EntryTimeZone = zoneId,
                DiaryDate = DiaryCalendar.DateAt(now, zone),
                Items = meal.Document.Items.Select(item => item with
                {
                    Id = NewId(),
                    GroupId = item.GroupId is { } groupId ? groups[groupId] : null
                }).ToArray(),
                Metadata = meal.Document.Metadata is { } details &&
                    (details.DishName is not null || details.RestaurantName is not null || details.Description is not null)
                    ? details with { Locality = null, Venue = null } : null,
                Assumptions = [],
                Questions = []
            });
        }, ct);

    public Task<ConfirmationResult> ConfirmAsync(string owner, string draftId, int expectedRevision, string key,
        CancellationToken ct, KeptMealPhoto? photo = null) =>
        WriteAsync(async () =>
        {
            var prior = await db.Receipts.AsNoTracking().Where(receipt => receipt.OwnerId == owner && receipt.Key == key)
                .Select(receipt => receipt.Confirmation).SingleOrDefaultAsync(ct);
            if (prior is not null)
            {
                if (prior.DraftId != draftId || prior.Revision != expectedRevision)
                {
                    throw new DiaryFailure(409, "idempotency_conflict");
                }

                return new ConfirmationResult(prior.MealId, prior.MealVersion);
            }

            var confirmed = await db.Confirmations.AsNoTracking().SingleOrDefaultAsync(
                row => row.OwnerId == owner && row.DraftId == draftId, ct);
            if (confirmed is not null)
            {
                if (confirmed.Revision != expectedRevision)
                {
                    throw DiaryFailure.RevisionConflict();
                }

                AddReceipt(owner, key, draftId);
                return new ConfirmationResult(confirmed.MealId, confirmed.MealVersion);
            }

            var now = clock.GetUtcNow();
            var draft = await ActiveDraftAsync(owner, draftId, now, ct);
            EnsureRevision(draft, expectedRevision);
            var document = ReadSnapshot<DiaryDocument>(draft.DocumentJson);
            var totals = DiaryEditor.ConfirmedTotals(document);
            MealRow meal;
            if (draft.CorrectionMealId is { } mealId)
            {
                meal = await FindMealAsync(owner, mealId, ct) ?? throw DiaryFailure.VersionConflict();
                if (meal.Version != draft.CorrectionMealVersion)
                {
                    throw DiaryFailure.VersionConflict();
                }
            }
            else
            {
                meal = new MealRow { OwnerId = owner, Id = NewId() };
                db.Meals.Add(meal);
            }

            var outcome = new ConfirmationResult(meal.Id, checked(meal.Version + 1));
            meal.Version = outcome.Version;
            meal.ConfirmedAtUtcTicks = now.UtcTicks;
            // A draft saved before partial logging has no persisted knownSubtotal. Project it at confirmation.
            meal.DocumentJson = totals.IsComplete() ? draft.DocumentJson : WriteSnapshot(document);
            meal.Title = document.Title;
            meal.EatenAtUtcTicks = document.EatenAtUtc.UtcTicks;
            meal.EntryTimeZone = document.EntryTimeZone;
            meal.DiaryDate = document.DiaryDate;
            meal.KcalMilli = totals.KcalMilli;
            meal.CarbsMg = totals.CarbsMg;
            meal.ProteinMg = totals.ProteinMg;
            meal.FatMg = totals.FatMg;
            if (photo is not null)
            {
                await SavePhotoAsync(owner, meal.Id, photo, draft.CorrectionMealId is not null, ct);
            }

            db.Confirmations.Add(new ConfirmationRow
            {
                OwnerId = owner, DraftId = draftId, Revision = expectedRevision,
                MealId = outcome.MealId, MealVersion = outcome.Version
            });
            AddReceipt(owner, key, draftId);
            db.Drafts.Remove(draft);
            return outcome;
        }, ct);

    public async Task<Meal> GetMealAsync(string owner, string mealId, CancellationToken ct)
    {
        var row = await db.Meals.AsNoTracking().Where(meal => meal.OwnerId == owner && meal.Id == mealId)
            .Select(meal => new
            {
                meal.Id, meal.Version, meal.ConfirmedAtUtcTicks, meal.DocumentJson,
                HasPhoto = db.MealPhotos.Any(photo => photo.OwnerId == meal.OwnerId && photo.MealId == meal.Id)
            })
            .SingleOrDefaultAsync(ct) ?? throw DiaryFailure.NotFound();
        return new Meal(row.Id, row.Version, FromTicks(row.ConfirmedAtUtcTicks),
            ReadSnapshot<DiaryDocument>(row.DocumentJson), row.HasPhoto);
    }

    public async Task<byte[]> GetPhotoAsync(string owner, string mealId, CancellationToken ct) =>
        await OwnedPhoto(owner, mealId).Select(photo => photo.Jpeg).SingleOrDefaultAsync(ct)
        ?? throw DiaryFailure.NotFound();

    public async Task RequireMealAsync(string owner, string mealId, CancellationToken ct)
    {
        if (!await db.Meals.AnyAsync(meal => meal.OwnerId == owner && meal.Id == mealId, ct))
            throw DiaryFailure.NotFound();
    }

    public Task PutPhotoAsync(string owner, string mealId, KeptMealPhoto photo, CancellationToken ct) =>
        WriteAsync(async () =>
        {
            await RequireMealAsync(owner, mealId, ct);
            await SavePhotoAsync(owner, mealId, photo, replace: true, ct);
            return true;
        }, ct);

    public Task DeletePhotoAsync(string owner, string mealId, CancellationToken ct) =>
        WriteAsync(async () =>
        {
            if (await OwnedPhoto(owner, mealId).ExecuteDeleteAsync(ct) == 0)
                throw DiaryFailure.NotFound();
            return true;
        }, ct);

    private IQueryable<MealPhotoRow> OwnedPhoto(string owner, string mealId) =>
        db.MealPhotos.Where(photo => photo.OwnerId == owner && photo.MealId == mealId);

    private async Task SavePhotoAsync(string owner, string mealId, KeptMealPhoto photo, bool replace, CancellationToken ct)
    {
        if (replace && await OwnedPhoto(owner, mealId)
                .ExecuteUpdateAsync(setters => setters.SetProperty(row => row.Jpeg, photo.Jpeg), ct) != 0)
        {
            await db.MealPhotoEmbeddings.Where(row => row.OwnerId == owner && row.MealId == mealId)
                .ExecuteDeleteAsync(ct);
        }
        else
            db.MealPhotos.Add(new MealPhotoRow { OwnerId = owner, MealId = mealId, Jpeg = photo.Jpeg });

        if (photo.Embedding is { } embedding)
            db.MealPhotoEmbeddings.Add(new MealPhotoEmbeddingRow
            {
                OwnerId = owner, MealId = mealId, ModelVersion = embedding.Version, Vector = embedding.Vector
            });
    }

    public Task DeleteMealAsync(string owner, string mealId, int expectedVersion, CancellationToken ct) =>
        WriteAsync(async () =>
        {
            var meal = await FindMealAsync(owner, mealId, ct) ?? throw DiaryFailure.NotFound();
            if (meal.Version != expectedVersion)
            {
                throw DiaryFailure.VersionConflict();
            }

            db.Meals.Remove(meal);
            return true;
        }, ct);

    public Task<HistoryPage> HistoryAsync(string owner, DiaryDateRange range, SavedDishQuery? search,
        HistoryPosition? after, int limit, CancellationToken ct) =>
        PageAsync(OwnedMeals(owner, range, search is null ? null : SavedDishes.Search(db, search)),
            range, after, limit, ct, search?.CursorScope);

    public async Task<IReadOnlyList<MealSummary>> SimilarAsync(string owner, string mealId, CancellationToken ct)
    {
        // The reference and candidates must be the same view of the confirmed diary.
        await db.Database.OpenConnectionAsync(ct);
        var connection = (SqliteConnection)db.Database.GetDbConnection();
        await using var read = connection.BeginTransaction(deferred: true);
        await using var transaction = await db.Database.UseTransactionAsync(read, ct);
        var snapshot = await OwnedMeals(owner, default).Where(meal => meal.Id == mealId)
            .Select(meal => meal.DocumentJson).SingleOrDefaultAsync(ct) ?? throw DiaryFailure.NotFound();
        if (SavedDishes.RepeatKey(snapshot) is not { } key)
            return [];

        var matches = OwnedMeals(owner, default, SavedDishes.Similar(db, key)).Where(meal => meal.Id != mealId);
        return (await PageAsync(matches, default, null, 5, ct)).Meals;
    }

    public async Task<DiaryDay> DayAsync(string owner, DateOnly? selectedDate, string zoneId, TimeZoneInfo zone, int limit,
        CancellationToken ct)
    {
        var date = selectedDate ?? DiaryCalendar.DateAt(clock.GetUtcNow(), zone);
        var range = new DiaryDateRange(date, date);
        var meals = OwnedMeals(owner, range);
        // A deferred read snapshot keeps the aggregate and first page consistent without blocking writers.
        await db.Database.OpenConnectionAsync(ct);
        var connection = (SqliteConnection)db.Database.GetDbConnection();
        await using var read = connection.BeginTransaction(deferred: true);
        await using var transaction = await db.Database.UseTransactionAsync(read, ct);
        var aggregate = await meals.Select(m => new
        {
            m.KcalMilli,
            m.CarbsMg,
            m.ProteinMg,
            m.FatMg,
            Kcal = m.KcalMilli ?? DiaryDbContext.JsonAmount(m.DocumentJson, "$.knownSubtotal.kcalMilli"),
            Carbs = m.CarbsMg ?? DiaryDbContext.JsonAmount(m.DocumentJson, "$.knownSubtotal.carbsMg"),
            Protein = m.ProteinMg ?? DiaryDbContext.JsonAmount(m.DocumentJson, "$.knownSubtotal.proteinMg"),
            Fat = m.FatMg ?? DiaryDbContext.JsonAmount(m.DocumentJson, "$.knownSubtotal.fatMg")
        }).GroupBy(_ => 1).Select(group => new
        {
            Count = group.LongCount(),
            Totals = new NutritionFields(
                group.All(m => m.KcalMilli != null) ? group.Sum(m => m.KcalMilli) : null,
                group.All(m => m.CarbsMg != null) ? group.Sum(m => m.CarbsMg) : null,
                group.All(m => m.ProteinMg != null) ? group.Sum(m => m.ProteinMg) : null,
                group.All(m => m.FatMg != null) ? group.Sum(m => m.FatMg) : null),
            // LINQ Sum alone returns zero even if there were no known contributions.
            Known = new NutritionFields(
                group.Any(m => m.Kcal != null) ? group.Sum(m => m.Kcal) : null,
                group.Any(m => m.Carbs != null) ? group.Sum(m => m.Carbs) : null,
                group.Any(m => m.Protein != null) ? group.Sum(m => m.Protein) : null,
                group.Any(m => m.Fat != null) ? group.Sum(m => m.Fat) : null)
        }).SingleOrDefaultAsync(ct);
        var page = await PageAsync(meals, range, null, limit, ct);
        return new DiaryDay(date, zoneId, aggregate?.Count ?? 0, aggregate?.Totals ?? new(0, 0, 0, 0),
            page.Meals, page.NextCursor, aggregate is null || aggregate.Totals.IsComplete() ? null : aggregate.Known);
    }

    private async Task<T> WriteAsync<T>(Func<Task<T>> write, CancellationToken ct)
    {
        // Microsoft.Data.Sqlite's non-deferred transaction acquires the writer lock before checking state.
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        var result = await write();
        await db.SaveChangesAsync(ct);
        ct.ThrowIfCancellationRequested();
        await transaction.CommitAsync(ct);
        return result;
    }

    private IQueryable<MealRow> OwnedMeals(string owner, DiaryDateRange range, IQueryable<MealRow>? meals = null)
    {
        var query = (meals ?? db.Meals).AsNoTracking().Where(meal => meal.OwnerId == owner);
        if (range.From is { } from)
        {
            query = query.Where(meal => meal.DiaryDate >= from);
        }
        if (range.To is { } to)
        {
            query = query.Where(meal => meal.DiaryDate <= to);
        }
        return query;
    }

    private async Task<HistoryPage> PageAsync(IQueryable<MealRow> query, DiaryDateRange range,
        HistoryPosition? after, int limit, CancellationToken ct, string? searchScope = null)
    {
        if (after is { } position)
        {
            query = query.Where(meal => meal.DiaryDate < position.DiaryDate ||
                meal.DiaryDate == position.DiaryDate && (meal.EatenAtUtcTicks < position.EatenAtUtcTicks ||
                    meal.EatenAtUtcTicks == position.EatenAtUtcTicks && string.Compare(meal.Id, position.MealId) < 0));
        }

        var meals = await query.OrderByDescending(meal => meal.DiaryDate).ThenByDescending(meal => meal.EatenAtUtcTicks)
            .ThenByDescending(meal => meal.Id).Take(limit + 1)
            .Select(meal => new MealSummary(meal.Id, meal.Version, meal.Title,
                FromTicks(meal.EatenAtUtcTicks), meal.EntryTimeZone, meal.DiaryDate,
                new NutritionFields(meal.KcalMilli, meal.CarbsMg, meal.ProteinMg, meal.FatMg),
                db.MealPhotos.Any(photo => photo.OwnerId == meal.OwnerId && photo.MealId == meal.Id),
                DiaryDbContext.JsonText(meal.DocumentJson, "$.metadata.description"),
                ReadSubtotal(DiaryDbContext.JsonText(meal.DocumentJson, "$.knownSubtotal")))).ToListAsync(ct);
        string? cursor = null;
        if (meals.Count > limit)
        {
            meals.RemoveAt(limit);
            cursor = HistoryPosition.Encode(range, meals[^1], searchScope);
        }

        return new HistoryPage(meals, cursor);
    }

    private async Task<DraftRow> ActiveDraftAsync(string owner, string draftId, DateTimeOffset now, CancellationToken ct) =>
        await db.Drafts.SingleOrDefaultAsync(row => row.OwnerId == owner && row.Id == draftId &&
            row.ExpiresAtUtcTicks > now.UtcTicks, ct) ?? throw DiaryFailure.NotFound();

    private Task<MealRow?> FindMealAsync(string owner, string mealId, CancellationToken ct) =>
        db.Meals.SingleOrDefaultAsync(row => row.OwnerId == owner && row.Id == mealId, ct);

    private Draft AddDraft(string owner, DiaryDocument document, CorrectionTarget? correction = null)
    {
        var draft = new DraftRow
        {
            OwnerId = owner, Id = NewId(), Revision = 1,
            ExpiresAtUtcTicks = clock.GetUtcNow().AddDays(7).UtcTicks, DocumentJson = WriteSnapshot(document),
            CorrectionMealId = correction?.MealId, CorrectionMealVersion = correction?.ExpectedVersion
        };
        db.Drafts.Add(draft);
        return DraftView(draft, document);
    }

    private void AddReceipt(string owner, string key, string draftId) =>
        db.Receipts.Add(new ReceiptRow { OwnerId = owner, Key = key, DraftId = draftId });

    private static void EnsureRevision(DraftRow row, int expectedRevision)
    {
        if (row.Revision != expectedRevision)
        {
            throw DiaryFailure.RevisionConflict();
        }
    }

    private static Draft DraftView(DraftRow row, DiaryDocument document) =>
        new(row.Id, row.Revision, FromTicks(row.ExpiresAtUtcTicks),
            row.CorrectionMealId is { } id && row.CorrectionMealVersion is { } version
                ? new CorrectionTarget(id, version) : null, document);

    private static string NewId() => Guid.NewGuid().ToString("D");
    private static DateTimeOffset FromTicks(long ticks) => new(ticks, TimeSpan.Zero);
    private static string WriteSnapshot<T>(T value) => JsonSerializer.Serialize(value, SnapshotJson);
    private static NutritionFields? ReadSubtotal(string? json) => json is null ? null : ReadSnapshot<NutritionFields>(json);
    private static T ReadSnapshot<T>(string json) => JsonSerializer.Deserialize<T>(json, SnapshotJson)
        ?? throw new InvalidDataException("A diary snapshot cannot be read.");
}
