using System.Text.Json;
using System.Text.RegularExpressions;

namespace NomNomCam.Api;

internal sealed record WebBundle(string BasePath, string IndexFile)
{
    internal static string NormalizeBaseUrl(string? value)
    {
        value ??= "/nomnomcam";
        if (!Regex.IsMatch(value, @"\A(?:/|/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*/?)\z"))
        {
            throw new InvalidOperationException("BASE_URL must be / or a slash-prefixed path of ASCII letters, numbers, underscores, and hyphens.");
        }

        return value == "/" ? value : value.TrimEnd('/');
    }

    internal static WebBundle Load(string webRoot, string? configuredBaseUrl)
    {
        var baseUrl = NormalizeBaseUrl(configuredBaseUrl);
        var basePath = baseUrl == "/" ? "" : baseUrl;
        using var manifest = JsonDocument.Parse(File.ReadAllText(Path.Combine(webRoot, "build-base.json")));
        if (!manifest.RootElement.TryGetProperty("baseUrl", out var exportedBaseUrl) ||
            exportedBaseUrl.GetString() != baseUrl)
        {
            throw new InvalidOperationException($"BASE_URL {baseUrl} does not match the Expo export in build-base.json.");
        }

        var indexFile = Path.Combine(webRoot, "index.html");
        var entryPath = $"{basePath}/_expo/";
        var scripts = Regex.Matches(File.ReadAllText(indexFile), """<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']""")
            .Select(match => match.Groups[1].Value)
            .ToArray();
        if (scripts.Length == 0 || scripts.Any(path => !path.StartsWith(entryPath, StringComparison.Ordinal) ||
                !path.EndsWith(".js", StringComparison.Ordinal) ||
                path.Split('/').Any(segment => segment is "." or "..") ||
                !File.Exists(Path.Combine(webRoot, path[(basePath.Length + 1)..]))))
        {
            throw new InvalidOperationException("The published index.html must reference exported Expo JavaScript at BASE_URL.");
        }

        return new WebBundle(basePath, indexFile);
    }
}
