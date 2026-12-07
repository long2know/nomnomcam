using Microsoft.Data.Sqlite;

namespace NomNomCam.Api.Storage;

public sealed class NomNomCamDatabase
{
    private const UnixFileMode PrivateFile = UnixFileMode.UserRead | UnixFileMode.UserWrite;
    private const UnixFileMode PrivateDirectory = PrivateFile | UnixFileMode.UserExecute;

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
        RequireDirectory(DataDirectory, "data", create: !maintenance);

        // Web hosts take a shared lease. Offline maintenance must exclude all of them.
        try
        {
            return OpenPrivateFile(Path.Combine(DataDirectory, ".nomnomcam.lock"), FileMode.OpenOrCreate,
                maintenance ? FileShare.None : FileShare.ReadWrite);
        }
        catch (Exception exception) when (!maintenance && exception is (IOException or UnauthorizedAccessException))
        {
            throw new NomNomCamStorageException("NomNomCam could not open the data lease. Check write access to the data directory and lock file.");
        }
    }

    internal void PrepareKeyDirectory()
    {
        RequireDirectory(KeyDirectory, "keyring", create: true);
        try
        {
            using var probe = OpenPrivateFile(Path.Combine(KeyDirectory, $".write-check-{Guid.NewGuid():N}"),
                FileMode.CreateNew, FileShare.None, FileOptions.DeleteOnClose);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            throw new NomNomCamStorageException("NomNomCam cannot write to the keyring directory. Check the app's filesystem access.");
        }
    }

    internal void PrepareDatabaseFile()
    {
        FileAttributes attributes;
        try
        {
            if (!Path.Exists(DatabasePath))
            {
                try
                {
                    // SQLite derives new WAL and SHM permissions from the database file.
                    using var database = OpenPrivateFile(DatabasePath, FileMode.CreateNew, FileShare.ReadWrite);
                }
                catch (IOException) when (Path.Exists(DatabasePath))
                {
                    // Another web host created the file first.
                }
            }
            attributes = File.GetAttributes(DatabasePath);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            throw new NomNomCamStorageException("NomNomCam could not prepare the SQLite database. Check the app's filesystem access.");
        }

        if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw new NomNomCamStorageException("NomNomCam SQLite database must be a file, not a directory or symbolic link.");
    }

    private static void RequireDirectory(string path, string role, bool create)
    {
        FileAttributes attributes;
        try
        {
            if (create && !Path.Exists(path))
            {
                if (OperatingSystem.IsWindows())
                    Directory.CreateDirectory(path);
                else
                    Directory.CreateDirectory(path, PrivateDirectory);
            }
            attributes = File.GetAttributes(path);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            throw new NomNomCamStorageException($"NomNomCam could not access the {role} directory. Check that it exists or the app can create it.");
        }

        if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
            throw new NomNomCamStorageException($"NomNomCam {role} path must be a directory, not a file or symbolic link.");
    }

    private static FileStream OpenPrivateFile(string path, FileMode mode, FileShare share,
        FileOptions options = FileOptions.None)
    {
        var settings = new FileStreamOptions { Mode = mode, Access = FileAccess.ReadWrite, Share = share, Options = options };
        if (!OperatingSystem.IsWindows())
            settings.UnixCreateMode = PrivateFile;
        return new FileStream(path, settings);
    }
}

internal sealed class NomNomCamStorageException(string message) : IOException(message);

internal sealed class NomNomCamDataLease(NomNomCamDatabase storage) : IDisposable
{
    private readonly FileStream lease = storage.OpenLease(maintenance: false);
    public void Dispose() => lease.Dispose();
}
