using Microsoft.EntityFrameworkCore;

namespace NomNomCam.Api.Identity;

public sealed class IdentityDbContext(DbContextOptions<IdentityDbContext> options) : DbContext(options)
{
    internal const string MigrationHistory = "__identity_migrations";
    internal static void Configure(DbContextOptionsBuilder options, string connectionString) => options.UseSqlite(
        connectionString, sqlite => sqlite.MigrationsHistoryTable(MigrationHistory).CommandTimeout(5));

    internal DbSet<Account> Accounts => Set<Account>();
    internal DbSet<BrowserSession> Sessions => Set<BrowserSession>();
    internal DbSet<EmailChallenge> Challenges => Set<EmailChallenge>();
    internal DbSet<DeletionTombstone> Deletions => Set<DeletionTombstone>();

    protected override void OnModelCreating(ModelBuilder model)
    {
        model.Entity<Account>(entity =>
        {
            entity.ToTable("accounts");
            entity.Property(row => row.Id).HasColumnName("id").ValueGeneratedNever();
            entity.Property(row => row.EmailDigest).HasColumnName("email_digest");
            entity.Property(row => row.TimeZone).HasColumnName("time_zone");
            entity.HasIndex(row => row.EmailDigest).IsUnique();
        });
        model.Entity<DeletionTombstone>(entity =>
        {
            entity.ToTable("account_deletions", table => table.HasCheckConstraint(
                "CK_account_deletions_deleted_at_unix_ms", "deleted_at_unix_ms > 0"));
            entity.HasKey(row => row.AccountId);
            entity.Property(row => row.AccountId).HasColumnName("account_id").ValueGeneratedNever();
            entity.Property(row => row.DeletedAtUnixMs).HasColumnName("deleted_at_unix_ms");
            entity.HasIndex(row => row.DeletedAtUnixMs);
        });
        model.Entity<BrowserSession>(entity =>
        {
            entity.ToTable("auth_sessions");
            entity.Property(row => row.Id).HasColumnName("id").ValueGeneratedNever();
            entity.Property(row => row.ClientDigest).HasColumnName("client_digest");
            entity.Property(row => row.AccountId).HasColumnName("account_id");
            entity.Property(row => row.ExpiresAt).HasColumnName("expires_at");
            entity.HasIndex(row => row.ExpiresAt);
            entity.HasOne(row => row.Account).WithMany().HasForeignKey(row => row.AccountId).OnDelete(DeleteBehavior.Cascade);
        });
        model.Entity<EmailChallenge>(entity =>
        {
            entity.ToTable("auth_challenges");
            entity.Property(row => row.Id).HasColumnName("id").ValueGeneratedNever();
            entity.Property(row => row.EmailDigest).HasColumnName("email_digest");
            entity.Property(row => row.ClientDigest).HasColumnName("client_digest");
            entity.Property(row => row.NetworkDigest).HasColumnName("network_digest");
            entity.Property(row => row.AccountId).HasColumnName("account_id");
            entity.Property(row => row.SessionId).HasColumnName("session_id");
            entity.Property(row => row.Purpose).HasColumnName("purpose");
            entity.Property(row => row.CodeDigest).HasColumnName("code_digest");
            entity.Property(row => row.CreatedAt).HasColumnName("created_at");
            entity.Property(row => row.ExpiresAt).HasColumnName("expires_at");
            entity.Property(row => row.Attempts).HasColumnName("attempts");
            entity.Property(row => row.Delivered).HasColumnName("delivered");
            entity.HasIndex(row => row.CreatedAt);
            entity.HasIndex(row => new { row.EmailDigest, row.CreatedAt });
            entity.HasIndex(row => new { row.ClientDigest, row.CreatedAt });
            entity.HasIndex(row => new { row.NetworkDigest, row.CreatedAt });
            entity.HasOne<Account>().WithMany().HasForeignKey(row => row.AccountId).OnDelete(DeleteBehavior.SetNull);
            entity.HasOne<BrowserSession>().WithMany().HasForeignKey(row => row.SessionId).OnDelete(DeleteBehavior.SetNull);
        });
    }
}

internal sealed class Account
{
    public required string Id { get; init; }
    public required string EmailDigest { get; init; }
    public required string TimeZone { get; set; }
}

internal sealed record DeletionTombstone(string AccountId, long DeletedAtUnixMs);

internal sealed class BrowserSession
{
    public required string Id { get; init; }
    public required string ClientDigest { get; init; }
    public required string AccountId { get; init; }
    public required long ExpiresAt { get; init; }
    public Account Account { get; init; } = null!;
}

internal sealed class EmailChallenge
{
    public required string Id { get; init; }
    public string? EmailDigest { get; set; }
    public required string ClientDigest { get; init; }
    public required string NetworkDigest { get; init; }
    public string? AccountId { get; set; }
    public string? SessionId { get; set; }
    public required ChallengePurpose Purpose { get; init; }
    public byte[]? CodeDigest { get; set; }
    public required long CreatedAt { get; init; }
    public required long ExpiresAt { get; init; }
    public int Attempts { get; set; }
    public bool Delivered { get; set; }
}

internal enum ChallengePurpose
{
    SignIn = 1,
    DeleteAccount = 2
}
