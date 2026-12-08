using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using NomNomCam.Api.Storage;

namespace NomNomCam.Api.Identity;

internal static class DeletionMaintenance
{
    private const string ExportFlag = "--export-deletions";
    private const string ReapplyFlag = "--reapply-deletions";
    private const int Version = 1;
    private const int MaxBytes = 1_048_576;
    private const int MaxEntries = 10_000;
    private const long ExportWindow = AccountPrivacy.Retention - AccountPrivacy.Day;
    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        AllowDuplicateProperties = false,
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        MaxDepth = 4
    };

    internal static bool IsModeArgument(string argument)
    {
        var name = argument.Split('=', 2)[0];
        return name.Equals(ExportFlag, StringComparison.OrdinalIgnoreCase) ||
            name.Equals(ReapplyFlag, StringComparison.OrdinalIgnoreCase);
    }

    internal static async Task<int> RunAsync(string[] args)
    {
        var export = args is [ExportFlag];
        var dataDirectory = Environment.GetEnvironmentVariable("NomNomCam__DataDirectory");
        if ((!export && args is not [ReapplyFlag]) || dataDirectory is null || !Path.IsPathFullyQualified(dataDirectory))
            return Fail(400, "invalid_request");

        try
        {
            var ledger = export ? null : await ReadAsync(Console.OpenStandardInput());
            var storage = new NomNomCamDatabase(dataDirectory, Directory.GetCurrentDirectory());
            using var lease = storage.OpenLease(maintenance: true);
            var connection = new SqliteConnectionStringBuilder(storage.ConnectionString)
            {
                Mode = export ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWrite,
                Pooling = false
            };
            if ((File.GetAttributes(connection.DataSource) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                return Fail(503, "storage_unavailable");

            var options = new DbContextOptionsBuilder<IdentityDbContext>();
            IdentityDbContext.Configure(options, connection.ToString());
            await using var db = new IdentityDbContext(options.Options);
            await db.Database.OpenConnectionAsync();
            var applied = (await db.Database.GetAppliedMigrationsAsync()).ToArray();
            var known = db.Database.GetMigrations().ToArray();
            if (applied.Length == 0 || !applied.SequenceEqual(known.Take(applied.Length)) ||
                (export && applied.Length != known.Length) ||
                await IdentityStorage.ReadPragmaAsync(db, "PRAGMA foreign_keys", CancellationToken.None) is not 1L)
            {
                return Fail(503, "storage_unavailable");
            }

            if (ledger is null)
                return await ExportAsync(db);
            if (!ledger.IsValid(Now()))
                return Fail(400, "invalid_deletion_ledger");
            return await ReapplyAsync(db, ledger);
        }
        catch (LedgerLimitException)
        {
            return Fail(413, "request_too_large");
        }
        catch (JsonException)
        {
            return Fail(400, "invalid_deletion_ledger");
        }
        catch (ArgumentException)
        {
            return Fail(400, "invalid_request");
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or SqliteException or DbUpdateException)
        {
            return Fail(503, "storage_unavailable");
        }
        catch (Exception)
        {
            // Never print exception details: stdin and SQLite belong to the operator.
            return Fail(500, "internal_error");
        }
    }

    private static async Task<int> ExportAsync(IdentityDbContext db)
    {
        var now = Now();
        var deletions = await db.Deletions.AsNoTracking().Where(row => row.DeletedAtUnixMs > now - ExportWindow)
            .OrderBy(row => row.DeletedAtUnixMs).ThenBy(row => row.AccountId).Take(MaxEntries + 1).ToArrayAsync();
        if (deletions.Length > MaxEntries)
            return Fail(503, "ledger_limit_exceeded");

        var ledger = new Ledger(Version, now, deletions);
        if (!ledger.IsValid(now))
            return Fail(503, "storage_unavailable");
        var bytes = JsonSerializer.SerializeToUtf8Bytes(ledger, Json);
        if (bytes.Length >= MaxBytes)
            return Fail(503, "ledger_limit_exceeded");
        var output = Console.OpenStandardOutput();
        await output.WriteAsync(bytes);
        output.WriteByte((byte)'\n');
        await output.FlushAsync();
        return 0;
    }

    private static async Task<int> ReapplyAsync(IdentityDbContext db, Ledger ledger)
    {
        await db.Database.MigrateAsync();
        await using var transaction = await db.Database.BeginTransactionAsync();
        foreach (var deletion in ledger.Deletions)
        {
            var previous = await db.Deletions.Where(row => row.AccountId == deletion.AccountId)
                .Select(row => (long?)row.DeletedAtUnixMs).SingleOrDefaultAsync();
            if (previous is long timestamp && timestamp != deletion.DeletedAtUnixMs)
                return Fail(400, "invalid_deletion_ledger");

            await AccountPrivacy.EraseAsync(db, deletion.AccountId, CancellationToken.None);
            if (previous is null)
                db.Deletions.Add(deletion);
        }
        await db.SaveChangesAsync();
        // A restored snapshot may predate a local disconnect that has no account deletion tombstone.
        await db.CopilotDeviceAuthorizations.ExecuteDeleteAsync();
        await db.CopilotConnections.ExecuteDeleteAsync();
        await AccountPrivacy.PruneAsync(db, TimeProvider.System, CancellationToken.None);
        if (await IdentityStorage.ReadPragmaAsync(db, "PRAGMA foreign_key_check", CancellationToken.None) is not null)
            return Fail(503, "storage_unavailable");
        await transaction.CommitAsync();
        return 0;
    }

    private static async Task<Ledger> ReadAsync(Stream input)
    {
        var bytes = new byte[MaxBytes + 1];
        var length = 0;
        while (length < bytes.Length)
        {
            var read = await input.ReadAsync(bytes.AsMemory(length));
            if (read == 0)
                break;
            length += read;
        }
        if (length > MaxBytes)
            throw new LedgerLimitException();
        var ledger = JsonSerializer.Deserialize<Ledger>(bytes.AsSpan(0, length), Json) ?? throw new JsonException();
        if (ledger.Deletions.Length > MaxEntries)
            throw new LedgerLimitException();
        if (!ledger.IsValid(Now()))
            throw new JsonException();
        return ledger;
    }

    private static long Now() => TimeProvider.System.GetUtcNow().ToUnixTimeMilliseconds();

    private static int Fail(int status, string code)
    {
        Console.Error.WriteLine(JsonSerializer.Serialize(new
        {
            type = "about:blank", title = ReasonPhrases.GetReasonPhrase(status), status, code
        }, Json));
        return status >= 500 ? 1 : 2;
    }

    private sealed record Ledger(int Version, long ExportedAtUnixMs, DeletionTombstone[] Deletions)
    {
        internal bool IsValid(long now)
        {
            if (Version != DeletionMaintenance.Version || ExportedAtUnixMs <= 0 || ExportedAtUnixMs > now ||
                ExportedAtUnixMs <= now - AccountPrivacy.Day)
            {
                return false;
            }

            var ids = new HashSet<string>(StringComparer.Ordinal);
            return Deletions.All(row => row is not null &&
                row.AccountId is { Length: 36 } id && Guid.TryParseExact(id, "D", out var uuid) &&
                uuid != Guid.Empty && id == uuid.ToString("D") && ids.Add(id) && row.DeletedAtUnixMs > 0 &&
                row.DeletedAtUnixMs > ExportedAtUnixMs - ExportWindow && row.DeletedAtUnixMs <= ExportedAtUnixMs);
        }
    }

    private sealed class LedgerLimitException : Exception;
}
