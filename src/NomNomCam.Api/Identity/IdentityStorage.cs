using Microsoft.AspNetCore.DataProtection;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using NomNomCam.Api.Storage;

namespace NomNomCam.Api.Identity;

internal static class IdentityStorage
{
    internal static async Task InitializeAsync(IServiceProvider services, CancellationToken cancellationToken)
    {
        _ = services.GetRequiredService<NomNomCamDataLease>();
        var storage = services.GetRequiredService<NomNomCamDatabase>();
        storage.PrepareKeyDirectory();
        _ = services.GetRequiredService<IdentitySecrets>();
        // Force ASP.NET to read or create its first key before serving traffic.
        _ = services.GetRequiredService<IDataProtectionProvider>().CreateProtector("NomNomCam.KeyRingStartup").Protect("ready");
        storage.PrepareDatabaseFile();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<IdentityDbContext>();
        await db.Database.OpenConnectionAsync(cancellationToken);
        if (!string.Equals(await ReadPragmaAsync(db, "PRAGMA journal_mode = WAL", cancellationToken) as string,
                "wal", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("NomNomCam storage could not enable SQLite WAL.");
        }

        await db.Database.MigrateAsync(cancellationToken);
        await AccountPrivacy.PruneAsync(db, services.GetRequiredService<TimeProvider>(), cancellationToken);
    }

    internal static async Task<bool> IsReadyAsync(IdentityDbContext db, CancellationToken cancellationToken)
    {
        try
        {
            await db.Database.OpenConnectionAsync(cancellationToken);
            if (await ReadPragmaAsync(db, "PRAGMA foreign_keys", cancellationToken) is not 1L ||
                !string.Equals(await ReadPragmaAsync(db, "PRAGMA journal_mode", cancellationToken) as string,
                    "wal", StringComparison.OrdinalIgnoreCase) ||
                (await db.Database.GetPendingMigrationsAsync(cancellationToken)).Any())
            {
                return false;
            }

            // Select the mapped columns even when the tables are empty.
            await db.Accounts.AsNoTracking().Take(1).ToListAsync(cancellationToken);
            await db.Challenges.AsNoTracking().Take(1).ToListAsync(cancellationToken);
            await db.Sessions.AsNoTracking().Take(1).ToListAsync(cancellationToken);
            await db.Deletions.AsNoTracking().Take(1).ToListAsync(cancellationToken);
            await db.CopilotConnections.AsNoTracking().Take(1).ToListAsync(cancellationToken);
            await db.CopilotDeviceAuthorizations.AsNoTracking().Take(1).ToListAsync(cancellationToken);
            return true;
        }
        catch (Exception exception) when (exception is SqliteException or IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    internal static async Task<object?> ReadPragmaAsync(IdentityDbContext db, string sql, CancellationToken cancellationToken)
    {
        await using var command = db.Database.GetDbConnection().CreateCommand();
        command.Transaction = db.Database.CurrentTransaction?.GetDbTransaction();
        command.CommandText = sql;
        return await command.ExecuteScalarAsync(cancellationToken);
    }
}
