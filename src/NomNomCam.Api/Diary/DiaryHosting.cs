using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NomNomCam.Api.Inference;

namespace NomNomCam.Api.Diary;

public static class DiaryHosting
{
    public static IServiceCollection AddDiary(this IServiceCollection services, string connectionString) =>
        services.AddDiary(_ => connectionString);

    public static IServiceCollection AddDiary(this IServiceCollection services, Func<IServiceProvider, string> connectionString)
    {
        services.TryAddSingleton(TimeProvider.System);
        services.AddDbContext<DiaryDbContext>((provider, options) =>
        {
            var sqlite = new SqliteConnectionStringBuilder(connectionString(provider)) { ForeignKeys = true };
            if (sqlite.DefaultTimeout is <= 0 or > 5)
            {
                sqlite.DefaultTimeout = 5;
            }

            options.UseSqlite(sqlite.ConnectionString, configuration => configuration.MigrationsHistoryTable("__diary_migrations"));
        });
        services.AddScoped<DiaryStore>();
        services.AddScoped<PhotoMatchIndex>();
        services.TryAddSingleton<IPhotoEncoder, DinoPhotoEncoder>();
        services.AddHostedService<DiaryDraftCleanup>();
        return services;
    }

    // Call after the identity migration and WAL setup, before serving traffic.
    public static async Task MigrateDiaryAsync(this IServiceProvider services, CancellationToken ct = default)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DiaryDbContext>();
        await db.Database.MigrateAsync(ct);
    }

    public static async Task<int> PruneExpiredDiaryDraftsAsync(this IServiceProvider services,
        CancellationToken ct = default)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DiaryDbContext>();
        var now = scope.ServiceProvider.GetRequiredService<TimeProvider>().GetUtcNow().UtcTicks;
        return await db.Drafts.Where(draft => draft.ExpiresAtUtcTicks <= now).ExecuteDeleteAsync(ct);
    }
}

internal sealed class DiaryDraftCleanup(IServiceProvider services, TimeProvider clock, ILogger<DiaryDraftCleanup> logger)
    : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromHours(1), clock);
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await services.PruneExpiredDiaryDraftsAsync(stoppingToken);
            }
            catch (SqliteException error)
            {
                logger.LogWarning("Diary draft cleanup skipped (SQLite error {Code}).", error.SqliteErrorCode);
            }
        }
    }
}
