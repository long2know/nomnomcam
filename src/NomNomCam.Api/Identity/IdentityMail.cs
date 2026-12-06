using System.Globalization;
using System.Net.Sockets;
using System.Text;
using MailKit;
using MailKit.Net.Smtp;
using MailKit.Security;
using MimeKit;

namespace NomNomCam.Api.Identity;

internal interface IIdentityMail
{
    bool IsConfigured { get; }
    bool RequiresLoopbackRequest => false;
    Task<bool> SendAsync(string recipient, string code, ChallengePurpose purpose, CancellationToken cancellationToken);
}

internal sealed class SmtpIdentityMail : IIdentityMail
{
    private const int TimeoutMilliseconds = 10_000;
    private readonly string? host;
    private readonly int port;
    private readonly MailboxAddress? sender;
    private readonly SecureSocketOptions security;
    private readonly string? username;
    private readonly string? password;
    private readonly ILogger<SmtpIdentityMail> logger;

    public SmtpIdentityMail(IdentitySettings identity, IConfiguration configuration, IWebHostEnvironment environment,
        ILogger<SmtpIdentityMail> logger)
    {
        this.logger = logger;
        var settings = identity.Smtp;
        if (identity.CanonicalSmtp && (!bool.TryParse(settings["Enabled"], out var enabled) || !enabled))
            return;

        host = settings["Host"]?.Trim();
        if (!identity.CanonicalSmtp && string.IsNullOrEmpty(host))
            return;

        var configuredSecurity = ReadSecurity(identity);
        var configuredPort = settings["Port"]?.Trim();
        var from = settings["From"];
        if (configuredSecurity is null || string.IsNullOrEmpty(host) || Uri.CheckHostName(host) is UriHostNameType.Unknown ||
            (!string.IsNullOrEmpty(configuredPort) && (!int.TryParse(configuredPort, NumberStyles.None,
                CultureInfo.InvariantCulture, out port) || port is < 1 or > 65535)) ||
            from is null || from.AsSpan().IndexOfAny('\r', '\n') >= 0 ||
            !MailboxAddress.TryParse(from, out sender) || !sender.Address.Contains('@'))
        {
            logger.LogWarning("NomNomCam SMTP configuration is invalid.");
            return;
        }

        security = configuredSecurity.Value;
        if (port == 0)
            port = security is SecureSocketOptions.SslOnConnect ? 465 : 587;

        username = settings["Username"];
        password = settings["Password"];
        var passwordFile = settings["PasswordFile"];
        var hasUsername = !string.IsNullOrWhiteSpace(username);
        var hasPassword = !string.IsNullOrEmpty(password);
        var hasPasswordFile = !string.IsNullOrWhiteSpace(passwordFile);
        if (hasUsername || hasPassword || hasPasswordFile)
        {
            if (security is SecureSocketOptions.None || !hasUsername || hasPassword == hasPasswordFile)
            {
                logger.LogWarning("NomNomCam SMTP credentials require TLS, a username, and exactly one password source.");
                return;
            }

            if (hasPasswordFile)
            {
                password = ReadPasswordFile(passwordFile!, environment.ContentRootPath);
                if (string.IsNullOrEmpty(password))
                {
                    logger.LogWarning("NomNomCam SMTP password file is empty or unreadable.");
                    return;
                }
            }
        }
        else
        {
            username = null;
        }

        if (security is SecureSocketOptions.None &&
            (!bool.TryParse(configuration["NomNomCam:Identity:AllowLoopbackHttp"], out var loopback) || !loopback))
        {
            logger.LogWarning("NomNomCam requires TLS outside the loopback development setup.");
            return;
        }

        IsConfigured = true;
    }

    public bool IsConfigured { get; }
    public bool RequiresLoopbackRequest => security is SecureSocketOptions.None;

    public async Task<bool> SendAsync(string recipient, string code, ChallengePurpose purpose, CancellationToken cancellationToken)
    {
        if (!IsConfigured)
            return false;

        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(TimeoutMilliseconds);
            using var client = new SmtpClient { Timeout = TimeoutMilliseconds };
            using var message = new MimeMessage
            {
                Subject = purpose is ChallengePurpose.SignIn ? "NomNomCam sign-in code" : "NomNomCam account deletion code",
                Body = new TextPart("plain")
                {
                    Text = $"Your NomNomCam code is {code}. It expires in 10 minutes.\n\nIf you did not request it, ignore this message."
                }
            };
            message.From.Add(sender!);
            message.To.Add(MailboxAddress.Parse(recipient));
            await client.ConnectAsync(host!, port, security, timeout.Token);
            if (username is not null)
                await client.AuthenticateAsync(username, password!, timeout.Token);
            await client.SendAsync(message, timeout.Token);
            return true;
        }
        catch (Exception exception) when (exception is CommandException or ProtocolException or
            MailKit.Security.AuthenticationException or SslHandshakeException or IOException or SocketException or
            InvalidOperationException or NotSupportedException or ParseException or ArgumentException or TimeoutException or
            OperationCanceledException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            logger.LogWarning("NomNomCam email delivery failed.");
            return false;
        }
    }

    private static SecureSocketOptions? ReadSecurity(IdentitySettings identity)
    {
        if (!identity.CanonicalSmtp)
            return bool.TryParse(identity.Smtp["EnableStartTls"] ?? "true", out var startTls)
                ? (startTls ? SecureSocketOptions.StartTls : SecureSocketOptions.None)
                : null;

        return identity.Smtp["Security"]?.Trim().ToLowerInvariant() switch
        {
            null or "" or "starttls" => SecureSocketOptions.StartTls,
            "tls" => SecureSocketOptions.SslOnConnect,
            "none" => SecureSocketOptions.None,
            _ => null
        };
    }

    private static string? ReadPasswordFile(string filename, string contentRoot)
    {
        try
        {
            var file = new FileInfo(Path.GetFullPath(filename, contentRoot));
            if (file.Length is not (> 0 and <= 4096))
                return null;

            using var stream = file.OpenRead();
            var length = stream.Length;
            if (length is not (> 0 and <= 4096))
                return null;
            Span<byte> data = stackalloc byte[(int)length];
            stream.ReadExactly(data);
            if (data.StartsWith(Encoding.UTF8.Preamble))
                data = data[Encoding.UTF8.Preamble.Length..];
            return Encoding.UTF8.GetString(data).TrimEnd('\r', '\n');
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return null;
        }
    }
}
