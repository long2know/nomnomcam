using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;

namespace NomNomCam.Api.Identity;

internal sealed class IdentitySecrets
{
    private readonly byte[]? key;

    public IdentitySecrets(IConfiguration configuration, IWebHostEnvironment environment, ILogger<IdentitySecrets> logger)
    {
        if (configuration["NomNomCam:Identity:KeyFile"] is not { Length: > 0 } path)
            return;

        try
        {
            path = Path.GetFullPath(path, environment.ContentRootPath);
            if (new FileInfo(path).Length <= 128 && Convert.FromBase64String(File.ReadAllText(path)) is { Length: 32 } bytes)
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
