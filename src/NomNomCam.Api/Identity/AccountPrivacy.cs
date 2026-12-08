using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace NomNomCam.Api.Identity;

internal static class AccountPrivacy
{
    internal const long Day = 86_400_000;
    internal const long Retention = 32 * Day;

    // Call inside the caller's write transaction with SQLite foreign keys enabled.
    internal static async Task EraseAsync(IdentityDbContext db, string accountId, CancellationToken cancellationToken)
    {
        var account = db.Accounts.Where(row => row.Id == accountId);
        var emailDigest = await account.Select(row => row.EmailDigest).SingleOrDefaultAsync(cancellationToken);
        if (emailDigest is null)
            return;

        // Use the account's digest only to match challenge material, never as part of a tombstone.
        await db.Challenges.Where(row => row.AccountId == accountId || row.EmailDigest == emailDigest)
            .ExecuteUpdateAsync(setters => setters
                .SetProperty(row => row.EmailDigest, (string?)null)
                .SetProperty(row => row.AccountId, (string?)null)
                .SetProperty(row => row.SessionId, (string?)null)
                .SetProperty(row => row.CodeDigest, (byte[]?)null), cancellationToken);
        await account.ExecuteDeleteAsync(cancellationToken); // Sessions, Copilot authorization and diary data cascade.
    }

    internal static async Task PruneAsync(IdentityDbContext db, TimeProvider time, CancellationToken cancellationToken)
    {
        var now = time.GetUtcNow().ToUnixTimeMilliseconds();
        await db.Deletions.Where(row => row.DeletedAtUnixMs <= now - Retention).ExecuteDeleteAsync(cancellationToken);
        await db.CopilotDeviceAuthorizations.Where(row => row.ExpiresAt <= now).ExecuteDeleteAsync(cancellationToken);
        await db.CopilotConnections
            .Where(row => row.ProtectedAccess != null && row.AccessExpiresAt <= now && row.RefreshExpiresAt <= now)
            .ExecuteUpdateAsync(setters => setters
                .SetProperty(row => row.ProtectedAccess, (string?)null)
                .SetProperty(row => row.ProtectedRefresh, (string?)null)
                .SetProperty(row => row.ReconnectReason, "connection_expired")
                .SetProperty(row => row.Revision, Guid.NewGuid().ToString("N")), cancellationToken);
    }
}

internal sealed class DeletionTombstoneCleanup(IServiceProvider services, TimeProvider time,
    ILogger<DeletionTombstoneCleanup> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromHours(1), time);
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await using var scope = services.CreateAsyncScope();
                await AccountPrivacy.PruneAsync(scope.ServiceProvider.GetRequiredService<IdentityDbContext>(), time, stoppingToken);
            }
            catch (SqliteException)
            {
                logger.LogWarning("NomNomCam deletion tombstone cleanup could not reach storage.");
            }
        }
    }
}
