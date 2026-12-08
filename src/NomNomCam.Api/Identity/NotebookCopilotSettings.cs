using System.Globalization;
using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Identity;

internal sealed record NotebookCopilotStatus(bool Available, string? Billing);

internal sealed class NotebookCopilotSettings
{
    internal const string Personal = "operator_personal", Organization = "organization";
    internal const string TokenFile = "/run/secrets/nomnomcam-copilot-token";
    internal const string KeyFile = "/run/secrets/nomnomcam-copilot-app-key";
    private readonly HashSet<string> accounts = new(StringComparer.Ordinal);
    internal string? Mode { get; }
    internal string? AppId { get; }
    internal string? InstallationId { get; }

    public NotebookCopilotSettings(IConfiguration configuration)
    {
        var config = configuration.GetSection("NomNomCam:Copilot:Notebook");
        var mode = config["Mode"];
        if (mode is not (Personal or Organization) || config["AccountIds"] is not { Length: > 0 and <= 5000 } ids)
            return;
        string[] fields = ["Mode", "AccountIds", "TokenFile", "AppId", "InstallationId", "PrivateKeyFile"];
        if (config.GetChildren().Any(child => !fields.Contains(child.Key, StringComparer.OrdinalIgnoreCase) || child.GetChildren().Any()))
            return;
        var members = ids.Split(',', StringSplitOptions.TrimEntries);
        if (members.Length > 128 || mode == Personal && members.Length != 1)
            return;
        foreach (var member in members)
        {
            if (!Guid.TryParseExact(member, "D", out var id) || id == Guid.Empty ||
                !member.Equals(id.ToString("D"), StringComparison.OrdinalIgnoreCase) || !accounts.Add(id.ToString("D")))
                return;
        }
        if (mode == Personal)
        {
            if (config["TokenFile"] != TokenFile || Present("PrivateKeyFile") || Present("AppId") || Present("InstallationId"))
                return;
        }
        else
        {
            if (config["PrivateKeyFile"] != KeyFile || Present("TokenFile") ||
                !ValidId(config["AppId"]) || !ValidId(config["InstallationId"]))
                return;
            AppId = config["AppId"];
            InstallationId = config["InstallationId"];
        }
        Mode = mode;

        bool Present(string name) => !string.IsNullOrEmpty(config[name]);
        static bool ValidId(string? value) => value is { Length: > 0 and <= 19 } && value[0] != '0' && value.All(char.IsAsciiDigit) &&
            long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var id) && id > 0;
    }

    internal NotebookCopilotStatus Describe(string owner) => Mode is not null && accounts.Contains(owner)
        ? new(true, Mode) : new(false, null);

    internal void Require(string owner)
    {
        if (!Describe(owner).Available)
            throw new DiaryFailure(403, "copilot_notebook_unavailable", "Notebook Copilot is not available to this account.");
    }
}
