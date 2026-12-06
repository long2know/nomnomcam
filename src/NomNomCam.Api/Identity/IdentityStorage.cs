using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using NomNomCam.Api.Storage;

namespace NomNomCam.Api.Identity;

internal static class IdentityStorage
{
    internal static async Task InitializeAsync(IServiceProvider services, CancellationToken cancellationToken)
    {
        services.GetRequiredService<NomNomCamDatabase>().CreateDirectory();
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<IdentityDbContext>();
        await db.Database.OpenConnectionAsync(cancellationToken);
        if (!string.Equals(await ReadPragmaAsync(db, "PRAGMA journal_mode = WAL", cancellationToken) as string,
                "wal", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("NomNomCam storage could not enable SQLite WAL.");
        }

        await db.Database.MigrateAsync(cancellationToken);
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
            return true;
        }
        catch (Exception exception) when (exception is SqliteException or IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    private static async Task<object?> ReadPragmaAsync(IdentityDbContext db, string sql, CancellationToken cancellationToken)
    {
        await using var command = db.Database.GetDbConnection().CreateCommand();
        command.CommandText = sql;
        return await command.ExecuteScalarAsync(cancellationToken);
    }
}
