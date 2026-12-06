namespace NomNomCam.Api.Identity;

internal sealed class IdentitySettings
{
    public IdentitySettings(IConfiguration configuration)
    {
        var root = configuration.GetSection("NomNomCam");
        CanonicalSmtp = root.GetChildren().Any(section => section.Key.Equals("Smtp", StringComparison.OrdinalIgnoreCase));
        Smtp = root.GetSection(CanonicalSmtp ? "Smtp" : "Identity:Smtp");
        var accounts = root["Accounts:Enabled"];
        AccountsEnabled = accounts is null ? !CanonicalSmtp && Smtp.Exists() :
            bool.TryParse(accounts, out var enabled) && enabled;
    }

    internal IConfigurationSection Smtp { get; }
    internal bool CanonicalSmtp { get; }
    internal bool AccountsEnabled { get; }
}
