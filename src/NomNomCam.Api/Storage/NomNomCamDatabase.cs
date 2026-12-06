using Microsoft.Data.Sqlite;

namespace NomNomCam.Api.Storage;

public sealed class NomNomCamDatabase
{
    private const UnixFileMode PrivateDirectory = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    public NomNomCamDatabase(IConfiguration configuration, IWebHostEnvironment environment)
        : this(configuration["NomNomCam:DataDirectory"] ?? "data", environment.ContentRootPath)
    {
        var webRoot = Path.GetFullPath(environment.WebRootPath ?? "wwwroot", environment.ContentRootPath);
        var relative = Path.GetRelativePath(webRoot, DataDirectory);
        if (!Path.IsPathRooted(relative) && relative != ".." && !relative.StartsWith($"..{Path.DirectorySeparatorChar}", StringComparison.Ordinal))
            throw new InvalidOperationException("NomNomCam data must not be under the public web root.");
    }

    internal NomNomCamDatabase(string dataDirectory, string contentRoot)
    {
        DataDirectory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(dataDirectory, contentRoot));
        ConnectionString = new SqliteConnectionStringBuilder
        {
            DataSource = DatabasePath,
            ForeignKeys = true,
            DefaultTimeout = 5
        }.ToString();
    }

    public string DataDirectory { get; }
    public string ConnectionString { get; }

    internal string DatabasePath => Path.Combine(DataDirectory, "nomnomcam.db");
    internal string KeyDirectory => Path.Combine(DataDirectory, "keys");

    internal FileStream OpenLease(bool maintenance)
    {
        if (maintenance)
            RequirePrivateDirectory(DataDirectory);
        else
            CreatePrivateDirectory(DataDirectory);

        // Web hosts take a shared lease. Offline maintenance must exclude all of them.
        return new FileStream(Path.Combine(DataDirectory, ".nomnomcam.lock"), FileMode.OpenOrCreate,
            FileAccess.ReadWrite, maintenance ? FileShare.None : FileShare.ReadWrite);
    }

    internal void PrepareKeyDirectory()
    {
        CreatePrivateDirectory(KeyDirectory);
        using var probe = new FileStream(Path.Combine(KeyDirectory, $".write-check-{Guid.NewGuid():N}"),
            FileMode.CreateNew, FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose);
    }

    private static void CreatePrivateDirectory(string path)
    {
        if (OperatingSystem.IsWindows())
            Directory.CreateDirectory(path);
        else
            Directory.CreateDirectory(path, PrivateDirectory);
        RequirePrivateDirectory(path);
    }

    private static void RequirePrivateDirectory(string path)
    {
        var attributes = File.GetAttributes(path);
        if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory ||
            (!OperatingSystem.IsWindows() && File.GetUnixFileMode(path) != PrivateDirectory))
        {
            throw new IOException("NomNomCam storage requires a private directory (mode 0700 on Unix) owned by the app user.");
        }
    }
}

internal sealed class NomNomCamDataLease(NomNomCamDatabase storage) : IDisposable
{
    private readonly FileStream lease = storage.OpenLease(maintenance: false);
    public void Dispose() => lease.Dispose();
}
