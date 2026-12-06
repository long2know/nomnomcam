using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.WebUtilities;
using NomNomCam.Api.Storage;

namespace NomNomCam.Api.Identity;

internal sealed class IdentitySecrets
{
    internal const string LookupFileName = "identity.lookup.v1";
    private const UnixFileMode PrivateFile = UnixFileMode.UserRead | UnixFileMode.UserWrite;
    private readonly byte[]? key;

    public IdentitySecrets(IConfiguration configuration, IWebHostEnvironment environment, NomNomCamDatabase storage,
        IDataProtectionProvider protection, ILogger<IdentitySecrets> logger)
    {
        if (configuration["NomNomCam:Identity:KeyFile"] is not { Length: > 0 } path)
        {
            key = LoadOrCreateLookupKey(storage, protection.CreateProtector("NomNomCam.Identity.LookupKey.v1"));
            return;
        }

        try
        {
            path = Path.GetFullPath(path, environment.ContentRootPath);
            if (new FileInfo(path).Length is > 0 and <= 128 &&
                Convert.FromBase64String(File.ReadAllText(path)) is { Length: 32 } bytes)
            {
                key = bytes;
                return;
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or FormatException or ArgumentException)
        {
        }

        logger.LogWarning("NomNomCam identity key is unreadable or is not a base64-encoded 32-byte key.");
    }

    private static byte[] LoadOrCreateLookupKey(NomNomCamDatabase storage, IDataProtector protector)
    {
        var path = Path.Combine(storage.DataDirectory, LookupFileName);
        if (ReadLookupKey(path, protector) is { } existing)
            return existing;

        if (new[] { "", "-wal", "-shm", "-journal" }.Any(suffix => Path.Exists(storage.DatabasePath + suffix)))
            return ReadLookupKey(path, protector) ??
                throw new InvalidOperationException("NomNomCam identity lookup key is missing for existing storage. Restore the matching key and key ring, or configure the original legacy KeyFile.");

        var staging = Path.Combine(storage.DataDirectory, $".{LookupFileName}-{Guid.NewGuid():N}");
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = PrivateFile;
        var generated = RandomNumberGenerator.GetBytes(32);
        try
        {
            using (var stream = new FileStream(staging, options))
            {
                stream.Write(protector.Protect(generated));
                stream.Flush(flushToDisk: true);
            }

            try
            {
                File.Move(staging, path, overwrite: false);
            }
            catch (IOException) when (Path.Exists(path))
            {
                // Another starting host published its fully written key first.
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(generated);
            File.Delete(staging);
        }
        return ReadLookupKey(path, protector) ?? throw new InvalidOperationException("NomNomCam identity lookup key is unavailable.");
    }

    private static byte[]? ReadLookupKey(string path, IDataProtector protector)
    {
        try
        {
            if ((File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0 ||
                (!OperatingSystem.IsWindows() && File.GetUnixFileMode(path) is not (PrivateFile or UnixFileMode.UserRead)) ||
                new FileInfo(path).Length is not (> 0 and <= 4096))
            {
                throw new CryptographicException();
            }

            using var stream = File.OpenRead(path);
            var length = stream.Length;
            if (length is not (> 0 and <= 4096))
                throw new CryptographicException();
            var ciphertext = new byte[length];
            stream.ReadExactly(ciphertext);
            var bytes = protector.Unprotect(ciphertext);
            if (bytes.Length == 32)
                return bytes;
            CryptographicOperations.ZeroMemory(bytes);
            throw new CryptographicException();
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        catch (Exception exception) when (exception is CryptographicException or UnauthorizedAccessException or IOException)
        {
            throw new InvalidOperationException("NomNomCam identity lookup key is invalid or unreadable. Restore the matching private key and key ring.");
        }
    }

    internal bool IsConfigured => key is not null;

    internal string AddressDigest(string address) => HexDigest("email", address);
    internal string BrowserDigest(string token) => HexDigest("browser", token);
    internal string SessionDigest(string token) => HexDigest("session", token);
    internal byte[] CodeDigest(string challengeId, string code) => Digest("code", $"{challengeId}:{code}");

    internal string NetworkDigest(IPAddress? remote)
    {
        if (remote is null)
            return HexDigest("network", "unknown");
        if (remote.IsIPv4MappedToIPv6)
            remote = remote.MapToIPv4();
        var subnet = remote.GetAddressBytes();
        Array.Clear(subnet, subnet.Length == 4 ? 3 : 8, subnet.Length == 4 ? 1 : 8);
        return HexDigest("network", new IPAddress(subnet).ToString());
    }

    internal static string NewToken() => WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));

    internal static string NewCode() => RandomNumberGenerator.GetInt32(1_000_000).ToString("D6", CultureInfo.InvariantCulture);

    internal static bool IsToken(string? value) => value is { Length: 43 } &&
        value.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_');

    private string HexDigest(string purpose, string value) => Convert.ToHexString(Digest(purpose, value));

    private byte[] Digest(string purpose, string value) =>
        HMACSHA256.HashData(key ?? throw new InvalidOperationException("NomNomCam identity is unavailable."),
            Encoding.UTF8.GetBytes($"{purpose}\n{value}"));
}
