using Microsoft.Data.Sqlite;

namespace NomNomCam.Api.Storage;

public sealed class NomNomCamDatabase
{
    public NomNomCamDatabase(IConfiguration configuration, IWebHostEnvironment environment)
    {
        DataDirectory = Path.GetFullPath(configuration["NomNomCam:DataDirectory"] ?? "data", environment.ContentRootPath);
        ConnectionString = new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(DataDirectory, "nomnomcam.db"),
            ForeignKeys = true,
            DefaultTimeout = 5
        }.ToString();
    }

    public string DataDirectory { get; }
    public string ConnectionString { get; }

    internal void CreateDirectory()
    {
        if (OperatingSystem.IsWindows())
            Directory.CreateDirectory(DataDirectory);
        else
            Directory.CreateDirectory(DataDirectory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }
}
