using System.Net;
using System.Net.Mail;

namespace NomNomCam.Api.Identity;

internal interface IIdentityMail
{
    bool IsConfigured { get; }
    Task<bool> SendAsync(string recipient, string code, ChallengePurpose purpose, CancellationToken cancellationToken);
}

internal sealed class SmtpIdentityMail : IIdentityMail
{
    private readonly string? host;
    private readonly int port;
    private readonly MailAddress? sender;
    private readonly bool startTls;
    private readonly NetworkCredential? credentials;
    private readonly ILogger<SmtpIdentityMail> logger;

    public SmtpIdentityMail(IConfiguration configuration, IWebHostEnvironment environment, ILogger<SmtpIdentityMail> logger)
    {
        this.logger = logger;
        var settings = configuration.GetSection("NomNomCam:Identity:Smtp");
        host = settings["Host"];
        if (string.IsNullOrWhiteSpace(host))
            return;

        if (!int.TryParse(settings["Port"] ?? "587", out port) || port is < 1 or > 65535 ||
            !bool.TryParse(settings["EnableStartTls"] ?? "true", out startTls) ||
            !MailAddress.TryCreate(settings["From"], out sender))
        {
            logger.LogWarning("NomNomCam SMTP configuration is invalid.");
            return;
        }

        var username = settings["Username"];
        var passwordFile = settings["PasswordFile"];
        if (!string.IsNullOrEmpty(username) || !string.IsNullOrEmpty(passwordFile))
        {
            if (!startTls || string.IsNullOrEmpty(username) || string.IsNullOrEmpty(passwordFile))
            {
                logger.LogWarning("NomNomCam SMTP credentials require STARTTLS, a username, and a password file.");
                return;
            }

            try
            {
                var password = File.ReadAllText(Path.GetFullPath(passwordFile, environment.ContentRootPath)).TrimEnd('\r', '\n');
                if (password.Length == 0)
                    return;
                credentials = new NetworkCredential(username, password);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or ArgumentException)
            {
                logger.LogWarning("NomNomCam SMTP password file is unreadable.");
                return;
            }
        }
        else if (!startTls && !configuration.GetValue<bool>("NomNomCam:Identity:AllowLoopbackHttp"))
        {
            logger.LogWarning("NomNomCam requires STARTTLS outside the local development setup.");
            return;
        }

        IsConfigured = true;
    }

    public bool IsConfigured { get; }

    public async Task<bool> SendAsync(string recipient, string code, ChallengePurpose purpose, CancellationToken cancellationToken)
    {
        if (!IsConfigured)
            return false;

        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(TimeSpan.FromSeconds(10));
            using var client = new SmtpClient(host!, port)
            {
                DeliveryMethod = SmtpDeliveryMethod.Network,
                EnableSsl = startTls,
                UseDefaultCredentials = false,
                Credentials = credentials
            };
            using var message = new MailMessage(sender!, new MailAddress(recipient))
            {
                Subject = purpose is ChallengePurpose.SignIn ? "NomNomCam sign-in code" : "NomNomCam account deletion code",
                Body = $"Your NomNomCam code is {code}. It expires in 10 minutes.\n\nIf you did not request it, ignore this message."
            };
            await client.SendMailAsync(message, timeout.Token);
            return true;
        }
        catch (Exception exception) when (exception is SmtpException or IOException or InvalidOperationException
            or ArgumentException or OperationCanceledException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            logger.LogWarning("NomNomCam email delivery failed.");
            return false;
        }
    }
}
