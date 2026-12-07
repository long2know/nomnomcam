using System.Diagnostics;
using System.Text.Json;
using Xunit;

namespace NomNomCam.Api.Tests;

public sealed class DeletionMaintenanceTests
{
    [Theory]
    [InlineData("version", "invalid_deletion_ledger")]
    [InlineData("stale", "invalid_deletion_ledger")]
    [InlineData("future", "invalid_deletion_ledger")]
    [InlineData("expired-entry", "invalid_deletion_ledger")]
    [InlineData("noncanonical-id", "invalid_deletion_ledger")]
    [InlineData("duplicate-id", "invalid_deletion_ledger")]
    [InlineData("duplicate-property", "invalid_deletion_ledger")]
    [InlineData("unexpected-field", "invalid_deletion_ledger")]
    [InlineData("truncated", "invalid_deletion_ledger")]
    [InlineData("entry-limit", "request_too_large")]
    [InlineData("byte-limit", "request_too_large")]
    public async Task ReapplyRejectsUnsafeStdinBeforeLookingForADatabase(string scenario, string code)
    {
        using var site = new IdentityTestSite();
        var directory = site.CreatePrivateDirectory("empty");
        const string id = "f5728b4f-2ac5-4c03-96df-4a459ce726e8";
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var row = $$"""{"accountId":"{{id}}","deletedAtUnixMs":{{now}}}""";
        string Document(string items, long? exportedAt = null) =>
            $$"""{"version":1,"exportedAtUnixMs":{{exportedAt ?? now}},"deletions":[{{items}}]}""";
        var ledger = scenario switch
        {
            "version" => Document(row).Replace("\"version\":1", "\"version\":0"),
            "stale" => Document("", now - 86_400_000),
            "future" => Document("", now + 60_000),
            "expired-entry" => Document(row.Replace(now.ToString(), (now - 31L * 86_400_000).ToString())),
            "noncanonical-id" => Document(row.Replace(id, id.ToUpperInvariant())),
            "duplicate-id" => Document($"{row},{row}"),
            "duplicate-property" => Document(row).Insert(1, "\"version\":1,"),
            "unexpected-field" => Document(row).Insert(1, "\"unexpected\":\"private-sentinel\","),
            "truncated" => Document(row)[..^1],
            "entry-limit" => Document(string.Join(',', Enumerable.Repeat(row, 10_001))),
            "byte-limit" => Document(row).PadRight(1_048_577),
            _ => throw new ArgumentOutOfRangeException(nameof(scenario))
        };
        DeletionCliTest.AssertFailed(await DeletionCliTest.RunAsync("--reapply-deletions", directory, ledger), 2, code);
        Assert.Empty(Directory.GetFileSystemEntries(directory));
    }

    [Fact]
    public async Task OfflineModesDoNotCreateMissingDatabasesOrFallThroughToWebHosting()
    {
        using var site = new IdentityTestSite();
        var directory = site.CreatePrivateDirectory("empty");
        var ledger = JsonSerializer.Serialize(new { version = 1, exportedAtUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            deletions = Array.Empty<object>() });
        DeletionCliTest.AssertFailed(await DeletionCliTest.RunAsync("--export-deletions=unexpected", directory), 2, "invalid_request");
        DeletionCliTest.AssertFailed(await DeletionCliTest.RunAsync("--reapply-deletions", directory, ledger), 1, "storage_unavailable");
        Assert.False(File.Exists(Path.Combine(directory, "nomnomcam.db")));
        Assert.False(Directory.Exists(Path.Combine(directory, "keys")));
    }

    [Fact]
    public async Task ExportOmitsOutOfWindowTombstonesAndWebStartupPrunesExpiredOnes()
    {
        using var site = new IdentityTestSite(DateTimeOffset.UtcNow);
        using var app = site.Start();
        var ids = Enumerable.Range(0, 3).Select(_ => Guid.NewGuid().ToString("D")).ToArray();
        var stamp = site.Clock.GetUtcNow();
        await using (var db = IdentityTestSite.OpenDatabase(app))
        {
            foreach (var (id, age) in ids.Zip(new[] { TimeSpan.FromDays(32), TimeSpan.FromDays(31.5), TimeSpan.FromDays(30.5) }))
            {
                await using var insert = db.CreateCommand();
                insert.CommandText = "INSERT INTO account_deletions VALUES ($id, $stamp)";
                insert.Parameters.AddWithValue("$id", id);
                insert.Parameters.AddWithValue("$stamp", (stamp - age).ToUnixTimeMilliseconds());
                await insert.ExecuteNonQueryAsync();
            }
        }
        await app.DisposeAsync();
        var export = await DeletionCliTest.RunAsync("--export-deletions", site.DataDirectory);
        Assert.Equal(0, export.ExitCode);
        Assert.Empty(export.Error);
        using var ledger = JsonDocument.Parse(export.Output);
        Assert.Equal(ids[2], Assert.Single(ledger.RootElement.GetProperty("deletions").EnumerateArray()).GetProperty("accountId").GetString());

        using var restarted = site.Start();
        await using var dbAfterRestart = IdentityTestSite.OpenDatabase(restarted);
        await using var read = dbAfterRestart.CreateCommand();
        read.CommandText = "SELECT account_id FROM account_deletions ORDER BY deleted_at_unix_ms";
        await using var reader = await read.ExecuteReaderAsync();
        foreach (var retained in ids[1..])
        {
            Assert.True(await reader.ReadAsync());
            Assert.Equal(retained, reader.GetString(0));
        }
        Assert.False(await reader.ReadAsync());
    }

    [Fact]
    public void StartupRefusesToPlacePrivateDataUnderThePublicWebRoot()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start(("NomNomCam:DataDirectory", "wwwroot/private-data"));
        Assert.Contains("public web root", Assert.Throws<InvalidOperationException>(() => IdentityTestSite.Browser(app)).Message);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task StartupRefusesNonDirectoryOrLinkedStorage(bool keyring, bool symlink)
    {
        if (symlink && OperatingSystem.IsWindows())
            return;

        using var site = new IdentityTestSite();
        var root = Path.GetDirectoryName(site.DataDirectory)!;
        var data = Path.Combine(root, "private-sentinel-bind");
        if (keyring)
            Directory.CreateDirectory(data);
        var path = keyring ? Path.Combine(data, "keys") : data;
        var target = site.CreatePrivateDirectory("private-sentinel-target");
        if (symlink)
            Directory.CreateSymbolicLink(path, target);
        else
            File.WriteAllText(path, "fixture-not-a-directory");

        var result = await DeletionCliTest.RunWebStartupAsync(root, data);
        Assert.Equal(1, result.ExitCode);
        Assert.Equal($"NomNomCam {(keyring ? "keyring" : "data")} path must be a directory, not a file or symbolic link.",
            result.Error.TrimEnd());
        Assert.DoesNotContain("private-sentinel", result.Output);
        Assert.DoesNotContain("Now listening on:", result.Output);
        Assert.Empty(Directory.EnumerateFileSystemEntries(target));
        if (keyring)
        {
            Assert.Empty(Directory.EnumerateFileSystemEntries(data, "nomnomcam.db*"));
            Assert.False(File.Exists(Path.Combine(data, "identity.lookup.v1")));
        }
    }

    [Fact]
    public async Task StartupReportsARealLeaseAccessFailureBeforeCreatingStorage()
    {
        using var site = new IdentityTestSite();
        var data = site.CreatePrivateDirectory("private-sentinel-bind");
        Directory.CreateDirectory(Path.Combine(data, ".nomnomcam.lock"));

        var result = await DeletionCliTest.RunWebStartupAsync(Path.GetDirectoryName(data)!, data);
        Assert.Equal(1, result.ExitCode);
        Assert.Equal("NomNomCam could not open the data lease. Check write access to the data directory and lock file.",
            result.Error.TrimEnd());
        Assert.DoesNotContain("private-sentinel", result.Output);
        Assert.Equal(".nomnomcam.lock", Path.GetFileName(Assert.Single(Directory.EnumerateFileSystemEntries(data))));
    }
}

internal static class DeletionCliTest
{
    internal static Task<Result> RunAsync(string flag, string dataDirectory, string? input = null)
    {
        var start = CreateStartInfo(dataDirectory, dataDirectory);
        start.ArgumentList.Add(flag);
        start.Environment["NomNomCam__Identity__KeyFile"] = Path.Combine(dataDirectory, "unavailable-identity-key");
        return RunProcessAsync(start, input);
    }

    internal static Task<Result> RunWebStartupAsync(string contentRoot, string dataDirectory)
    {
        var start = CreateStartInfo(contentRoot, dataDirectory);
        start.ArgumentList.Add("--contentRoot");
        start.ArgumentList.Add(contentRoot);
        start.ArgumentList.Add("--urls=http://127.0.0.1:0");
        start.Environment["BASE_URL"] = IdentityTestSite.Mount;
        start.Environment["Logging__LogLevel__Microsoft.Hosting.Lifetime"] = "Information";
        return RunProcessAsync(start);
    }

    private static ProcessStartInfo CreateStartInfo(string workingDirectory, string dataDirectory)
    {
        var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet")
        {
            WorkingDirectory = workingDirectory,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        };
        start.ArgumentList.Add(typeof(Program).Assembly.Location);
        start.Environment["NomNomCam__DataDirectory"] = dataDirectory;
        return start;
    }

    private static async Task<Result> RunProcessAsync(ProcessStartInfo start, string? input = null)
    {
        using var process = Process.Start(start)!;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var stdout = process.StandardOutput.ReadToEndAsync(timeout.Token);
        var stderr = process.StandardError.ReadToEndAsync(timeout.Token);
        try
        {
            if (input is not null)
                await process.StandardInput.WriteAsync(input.AsMemory(), timeout.Token);
            process.StandardInput.Close();
            await process.WaitForExitAsync(timeout.Token);
            return new Result(process.ExitCode, await stdout, await stderr);
        }
        finally
        {
            if (!process.HasExited)
                process.Kill(entireProcessTree: true);
        }
    }

    internal static void AssertFailed(Result result, int exit, string code)
    {
        Assert.Equal(exit, result.ExitCode);
        Assert.Empty(result.Output);
        using var json = JsonDocument.Parse(result.Error);
        var problem = json.RootElement;
        Assert.Equal(new[] { "code", "status", "title", "type" }, problem.EnumerateObject().Select(field => field.Name).Order());
        Assert.Equal(code, problem.GetProperty("code").GetString());
        Assert.DoesNotContain("private-sentinel", result.Error);
    }

    internal sealed record Result(int ExitCode, string Output, string Error);
}
