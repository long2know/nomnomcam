using Microsoft.EntityFrameworkCore;

namespace NomNomCam.Api.Diary;

public sealed class DiaryDbContext(DbContextOptions<DiaryDbContext> options) : DbContext(options)
{
    internal DbSet<DiaryAccount> Accounts => Set<DiaryAccount>();
    internal DbSet<DraftRow> Drafts => Set<DraftRow>();
    internal DbSet<MealRow> Meals => Set<MealRow>();
    internal DbSet<MealPhotoRow> MealPhotos => Set<MealPhotoRow>();
    internal DbSet<MealPhotoEmbeddingRow> MealPhotoEmbeddings => Set<MealPhotoEmbeddingRow>();
    internal DbSet<ConfirmationRow> Confirmations => Set<ConfirmationRow>();
    internal DbSet<ReceiptRow> Receipts => Set<ReceiptRow>();

    [DbFunction("json_extract", IsBuiltIn = true)]
    internal static string? JsonText(string json, string path) => throw new NotSupportedException();

    [DbFunction("json_extract", IsBuiltIn = true)]
    internal static long? JsonAmount(string json, string path) => throw new NotSupportedException();

    protected override void OnModelCreating(ModelBuilder model)
    {
        model.Entity<DiaryAccount>(account =>
        {
            account.ToTable("accounts", table => table.ExcludeFromMigrations());
            account.HasKey(x => x.Id);
            account.Property(x => x.Id).HasColumnName("id");
        });

        model.Entity<DraftRow>(draft =>
        {
            draft.ToTable("diary_drafts");
            draft.HasKey(x => new { x.OwnerId, x.Id });
            draft.Property(x => x.OwnerId).HasColumnName("owner_id");
            draft.Property(x => x.Id).HasColumnName("id");
            draft.Property(x => x.Revision).HasColumnName("revision");
            draft.Property(x => x.ExpiresAtUtcTicks).HasColumnName("expires_at_utc_ticks");
            draft.Property(x => x.CorrectionMealId).HasColumnName("correction_meal_id");
            draft.Property(x => x.CorrectionMealVersion).HasColumnName("correction_meal_version");
            draft.Property(x => x.DocumentJson).HasColumnName("document_json");
            draft.HasIndex(x => x.ExpiresAtUtcTicks);
            draft.HasOne<MealRow>().WithMany().HasForeignKey(x => new { x.OwnerId, x.CorrectionMealId })
                .OnDelete(DeleteBehavior.Cascade);
            draft.HasOne<DiaryAccount>().WithMany().HasForeignKey(x => x.OwnerId).OnDelete(DeleteBehavior.Cascade);
        });

        model.Entity<ConfirmationRow>(confirmation =>
        {
            confirmation.ToTable("diary_confirmations");
            confirmation.HasKey(x => new { x.OwnerId, x.DraftId });
            confirmation.Property(x => x.OwnerId).HasColumnName("owner_id");
            confirmation.Property(x => x.DraftId).HasColumnName("draft_id");
            confirmation.Property(x => x.Revision).HasColumnName("revision");
            confirmation.Property(x => x.MealId).HasColumnName("meal_id");
            confirmation.Property(x => x.MealVersion).HasColumnName("meal_version");
            confirmation.HasOne<DiaryAccount>().WithMany().HasForeignKey(x => x.OwnerId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        model.Entity<ReceiptRow>(receipt =>
        {
            receipt.ToTable("diary_confirmation_receipts");
            receipt.HasKey(x => new { x.OwnerId, x.Key });
            receipt.Property(x => x.OwnerId).HasColumnName("owner_id");
            receipt.Property(x => x.Key).HasColumnName("key");
            receipt.Property(x => x.DraftId).HasColumnName("draft_id");
            receipt.HasOne(x => x.Confirmation).WithMany().HasForeignKey(x => new { x.OwnerId, x.DraftId })
                .OnDelete(DeleteBehavior.Cascade);
            receipt.HasOne<DiaryAccount>().WithMany().HasForeignKey(x => x.OwnerId).OnDelete(DeleteBehavior.Cascade);
        });

        model.Entity<MealRow>(meal =>
        {
            meal.ToTable("diary_meals");
            meal.HasKey(x => new { x.OwnerId, x.Id });
            meal.Property(x => x.OwnerId).HasColumnName("owner_id");
            meal.Property(x => x.Id).HasColumnName("id");
            meal.Property(x => x.Version).HasColumnName("version");
            meal.Property(x => x.ConfirmedAtUtcTicks).HasColumnName("confirmed_at_utc_ticks");
            meal.Property(x => x.DocumentJson).HasColumnName("document_json");
            meal.Property(x => x.Title).HasColumnName("title");
            meal.Property(x => x.EatenAtUtcTicks).HasColumnName("eaten_at_utc_ticks");
            meal.Property(x => x.EntryTimeZone).HasColumnName("entry_time_zone");
            meal.Property(x => x.DiaryDate).HasColumnName("diary_date");
            meal.Property(x => x.KcalMilli).HasColumnName("kcal_milli");
            meal.Property(x => x.CarbsMg).HasColumnName("carbs_mg");
            meal.Property(x => x.ProteinMg).HasColumnName("protein_mg");
            meal.Property(x => x.FatMg).HasColumnName("fat_mg");
            meal.HasIndex(x => new { x.OwnerId, x.DiaryDate, x.EatenAtUtcTicks, x.Id })
                .IsDescending(false, true, true, true);
            meal.HasOne<DiaryAccount>().WithMany().HasForeignKey(x => x.OwnerId).OnDelete(DeleteBehavior.Cascade);
        });

        model.Entity<MealPhotoRow>(photo =>
        {
            photo.ToTable("diary_meal_photos", table => table.HasCheckConstraint("CK_diary_meal_photos_jpeg_size",
                $"length(jpeg_data) BETWEEN 1 AND {MealPhotoRow.MaxJpegBytes}"));
            photo.HasKey(x => new { x.OwnerId, x.MealId });
            photo.Property(x => x.OwnerId).HasColumnName("owner_id");
            photo.Property(x => x.MealId).HasColumnName("meal_id");
            photo.Property(x => x.Jpeg).HasColumnName("jpeg_data").IsRequired();
            photo.HasOne<MealRow>().WithOne().HasForeignKey<MealPhotoRow>(x => new { x.OwnerId, x.MealId })
                .OnDelete(DeleteBehavior.Cascade);
        });

        model.Entity<MealPhotoEmbeddingRow>(embedding =>
        {
            embedding.ToTable("diary_meal_photo_embeddings", table => table.HasCheckConstraint(
                "CK_diary_meal_photo_embeddings_vector_size", "length(vector) BETWEEN 4 AND 8192 AND length(vector) % 4 = 0"));
            embedding.HasKey(x => new { x.OwnerId, x.MealId });
            embedding.Property(x => x.OwnerId).HasColumnName("owner_id");
            embedding.Property(x => x.MealId).HasColumnName("meal_id");
            embedding.Property(x => x.ModelVersion).HasColumnName("model_version").IsRequired();
            embedding.Property(x => x.Vector).HasColumnName("vector").IsRequired();
            embedding.HasIndex(x => new { x.OwnerId, x.ModelVersion });
            embedding.HasOne<MealPhotoRow>().WithOne().HasForeignKey<MealPhotoEmbeddingRow>(x => new { x.OwnerId, x.MealId })
                .OnDelete(DeleteBehavior.Cascade);
        });
    }
}

internal sealed class DiaryAccount
{
    public required string Id { get; set; }
}

internal sealed class DraftRow
{
    public required string OwnerId { get; init; }
    public required string Id { get; init; }
    public int Revision { get; set; }
    public long ExpiresAtUtcTicks { get; set; }
    public string? CorrectionMealId { get; init; }
    public int? CorrectionMealVersion { get; init; }
    public required string DocumentJson { get; set; }
}

internal sealed class ConfirmationRow
{
    public required string OwnerId { get; init; }
    public required string DraftId { get; init; }
    public required int Revision { get; init; }
    public required string MealId { get; init; }
    public required int MealVersion { get; init; }
}

internal sealed class ReceiptRow
{
    public required string OwnerId { get; init; }
    public required string Key { get; init; }
    public required string DraftId { get; init; }
    public ConfirmationRow Confirmation { get; set; } = null!;
}

internal sealed class MealRow
{
    public required string OwnerId { get; init; }
    public required string Id { get; init; }
    public int Version { get; set; }
    public long ConfirmedAtUtcTicks { get; set; }
    public string DocumentJson { get; set; } = null!;
    public string Title { get; set; } = null!;
    public long EatenAtUtcTicks { get; set; }
    public string EntryTimeZone { get; set; } = null!;
    public DateOnly DiaryDate { get; set; }
    public long? KcalMilli { get; set; }
    public long? CarbsMg { get; set; }
    public long? ProteinMg { get; set; }
    public long? FatMg { get; set; }
}

internal sealed class MealPhotoRow
{
    internal const int MaxJpegBytes = 2 * 1024 * 1024;
    public required string OwnerId { get; init; }
    public required string MealId { get; init; }
    public required byte[] Jpeg { get; init; }
}

internal sealed class MealPhotoEmbeddingRow
{
    public required string OwnerId { get; init; }
    public required string MealId { get; init; }
    public required string ModelVersion { get; init; }
    public required byte[] Vector { get; init; }
}
