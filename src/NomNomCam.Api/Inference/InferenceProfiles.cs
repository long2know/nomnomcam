using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace NomNomCam.Api.Inference;

internal enum InferenceRoute { AnalyzePhoto, ProposeEdit, ReadMenuPhoto, ReadRecipePhoto, ReadRecipeText, ReviewComparison, InterpretMeal, SuggestFoodAliases, DescribeMeal, RefineMeal, ReviewContextPortion }
internal enum InferenceCapability { Vision, Completion }
internal enum InferenceReason
{
    Ready, Disabled, NotConfigured, Misconfigured, CloudDisallowed, ModelNotInstalled, DigestMismatch,
    ModelNotLocal, VisionRequired, CompletionRequired, Unavailable, Timeout, Busy, Quota, InvalidOutput
}

internal enum InferenceOutputStage
{
    ResponseLimit, EnvelopeJson, Envelope, Truncated, ProposalLimit, ProposalJson, Schema, Semantic, ToolActivity, NoFinalText
}

internal sealed class InferenceFailure(InferenceReason reason, InferenceOutputStage? outputStage = null) : Exception
{
    public InferenceReason Reason { get; } = reason;
    internal InferenceOutputStage? OutputStage { get; } = outputStage;

    internal static InferenceFailure InvalidOutput(InferenceOutputStage stage) => new(InferenceReason.InvalidOutput, stage);
}

internal sealed record OllamaProfile(string Name, Uri Endpoint, string Model, string? Digest, int Threads = 4);
internal sealed record InferenceRouteProfile(OllamaProfile? Profile, InferenceCapability Capability, InferenceReason Reason);

internal sealed partial class InferenceProfiles
{
    private readonly Dictionary<InferenceRoute, InferenceRouteProfile> routes = [];

    internal InferenceProfiles(IConfiguration configuration)
    {
        var root = configuration.GetSection("NomNomCam:AI");
        var enabled = root["Enabled"] ?? "false";
        var cloud = root["CloudAllowed"] ?? "false";
        var configuredRoutes = root.GetSection("Routes");
        var configuredProfiles = root.GetSection("Profiles");
        var known = OnlyKeys(root, "Enabled", "CloudAllowed", "Routes", "Profiles") &&
            OnlyKeys(configuredRoutes, "AnalyzePhoto", "ProposeEdit") &&
            root.GetSection("Enabled").GetChildren().Count() == 0 &&
            root.GetSection("CloudAllowed").GetChildren().Count() == 0 &&
            configuredRoutes.Value is null && configuredProfiles.Value is null &&
            configuredProfiles.GetChildren().Take(9).Count() <= 8;
        var routesState = !known || !bool.TryParse(enabled, out _) || !bool.TryParse(cloud, out _)
            ? InferenceReason.Misconfigured
            : bool.Parse(cloud) ? InferenceReason.CloudDisallowed
            : !bool.Parse(enabled) ? InferenceReason.Disabled
            : InferenceReason.Ready;

        foreach (var route in new[] { InferenceRoute.AnalyzePhoto, InferenceRoute.ProposeEdit })
        {
            var capability = route == InferenceRoute.AnalyzePhoto ? InferenceCapability.Vision : InferenceCapability.Completion;
            var setting = configuredRoutes.GetSection(route.ToString());
            var name = setting.Value;
            OllamaProfile? profile = null;
            var state = routesState == InferenceReason.Ready
                ? setting.GetChildren().Any() ? InferenceReason.Misconfigured
                : name is null or "" ? InferenceReason.NotConfigured
                : TryProfile(name, configuredProfiles.GetSection(name), out profile)
                    ? InferenceReason.Ready : InferenceReason.Misconfigured
                : routesState;
            routes.Add(route, new(profile, capability, state));
        }
        routes.Add(InferenceRoute.ReadMenuPhoto, routes[InferenceRoute.AnalyzePhoto]);
        routes.Add(InferenceRoute.SuggestFoodAliases, routes[InferenceRoute.ProposeEdit]);
        routes.Add(InferenceRoute.ReviewComparison, routes[InferenceRoute.AnalyzePhoto]);
        routes.Add(InferenceRoute.InterpretMeal, routes[InferenceRoute.ProposeEdit]);
        routes.Add(InferenceRoute.DescribeMeal, routes[InferenceRoute.ProposeEdit]);
        routes.Add(InferenceRoute.RefineMeal, routes[InferenceRoute.ProposeEdit]);
        routes.Add(InferenceRoute.ReviewContextPortion, routes[InferenceRoute.ProposeEdit]);
        var recipe = routes[InferenceRoute.AnalyzePhoto];
        routes.Add(InferenceRoute.ReadRecipePhoto, recipe);
        routes.Add(InferenceRoute.ReadRecipeText, recipe with { Capability = InferenceCapability.Completion });
    }

    internal InferenceRouteProfile this[InferenceRoute route] => routes[route];

    private static bool TryProfile(string name, IConfigurationSection section, out OllamaProfile? profile)
    {
        profile = null;
        var model = section["Model"];
        var pin = section["Digest"];
        var digest = NormalizeDigest(pin);
        if (section.Value is not null || !ProfileName().IsMatch(name) ||
            !OnlyKeys(section, "Driver", "Endpoint", "Model", "Digest", "Threads") ||
            section.GetChildren().Any(key => key.GetChildren().Any()) ||
            !string.Equals(section["Driver"], "Ollama", StringComparison.OrdinalIgnoreCase) ||
            !LocalEndpoint(section["Endpoint"], out var endpoint) ||
            model is not { Length: <= 120 } || !ModelTag().IsMatch(model) ||
            model.Contains("cloud", StringComparison.OrdinalIgnoreCase) ||
            (model.EndsWith(":latest", StringComparison.OrdinalIgnoreCase) &&
                !model.Equals("qwen3.5:latest", StringComparison.Ordinal)) ||
            (pin is { Length: > 0 } && digest is null) ||
            !int.TryParse(section["Threads"] ?? "4", NumberStyles.None, CultureInfo.InvariantCulture, out var threads) ||
            threads is < 1 or > 16)
            return false;
        profile = new(name.ToLowerInvariant(), endpoint!, model, digest, threads);
        return true;
    }

    internal static string? NormalizeDigest(string? value)
    {
        if (value is not { Length: 64 or 71 })
            return null;
        var hex = value.StartsWith("sha256:", StringComparison.Ordinal) ? value[7..] : value;
        return hex.Length == 64 && hex.All(char.IsAsciiHexDigit) ? hex.ToLowerInvariant() : null;
    }

    private static bool LocalEndpoint(string? value, out Uri? endpoint)
    {
        endpoint = null;
        if (value is not { Length: > 0 and <= 200 } || value.Any(c => char.IsWhiteSpace(c) || c is '\\' or '%' or '@') ||
            !Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme != "http" || uri.Port <= 0 ||
            uri.UserInfo.Length != 0 || uri.AbsolutePath != "/" || uri.Query.Length != 0 || uri.Fragment.Length != 0)
            return false;

        if (IPAddress.TryParse(uri.IdnHost, out var ip) ? !IsPrivate(ip)
            : uri.HostNameType != UriHostNameType.Dns || !ProfileName().IsMatch(uri.IdnHost))
            return false;

        endpoint = uri;
        return true;
    }

    internal static bool IsPrivate(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6)
            address = address.MapToIPv4();
        if (IPAddress.IsLoopback(address))
            return true;
        var bytes = address.GetAddressBytes();
        return address.AddressFamily == AddressFamily.InterNetwork
            ? bytes[0] == 10 || bytes[0] == 172 && bytes[1] is >= 16 and <= 31 || bytes[0] == 192 && bytes[1] == 168
            : address.AddressFamily == AddressFamily.InterNetworkV6 && (bytes[0] & 0xFE) == 0xFC;
    }

    private static bool OnlyKeys(IConfiguration section, params string[] keys) => section.GetChildren()
        .All(child => keys.Contains(child.Key, StringComparer.OrdinalIgnoreCase));

    [GeneratedRegex(@"^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\z", RegexOptions.CultureInvariant)]
    private static partial Regex ProfileName();

    [GeneratedRegex(@"^[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)?:[a-zA-Z0-9][a-zA-Z0-9._-]*\z", RegexOptions.CultureInvariant)]
    private static partial Regex ModelTag();
}

internal sealed record InferenceStatus(bool Available, string Code, string Guidance,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? LocalModel = null)
{
    internal static InferenceStatus For(InferenceReason reason) => reason switch
    {
        InferenceReason.Ready => new(true, "ready", "Review any suggestion before saving. Manual editing is always available."),
        InferenceReason.Disabled => new(false, "ai_disabled", "Local suggestions are disabled. Keep editing manually."),
        InferenceReason.NotConfigured => new(false, "ai_not_configured", "Ask the operator to assign a local profile to this route."),
        InferenceReason.Misconfigured => new(false, "ai_misconfigured", "Ask the operator to check the local route profile, private endpoint, explicit tag and any configured digest pin."),
        InferenceReason.CloudDisallowed => new(false, "ai_cloud_disallowed", "Ask the operator to disable cloud features. Keep editing manually."),
        InferenceReason.ModelNotInstalled => new(false, "ai_model_not_installed", "Ask the operator to explicitly install the configured local model."),
        InferenceReason.DigestMismatch => new(false, "ai_model_digest_mismatch", "Ask the operator to verify that the installed digest matches the configured pin."),
        InferenceReason.ModelNotLocal => new(false, "ai_model_not_local", "Ask the operator to configure a locally installed, non-remote model."),
        InferenceReason.VisionRequired => new(false, "ai_vision_required", "This installed model does not support vision. Add the meal manually or ask the operator for a vision model."),
        InferenceReason.CompletionRequired => new(false, "ai_completion_required", "Ask the operator for a model that supports local chat completion."),
        InferenceReason.Timeout => new(false, "ai_timeout", "Local inference timed out. Try again later or keep editing manually."),
        InferenceReason.Busy => new(false, "ai_busy", "Local inference is busy. Try again shortly or keep editing manually."),
        InferenceReason.Quota => new(false, "ai_quota", "Wait before requesting another suggestion, or keep editing manually."),
        InferenceReason.InvalidOutput => new(false, "ai_invalid_output", "The model did not return a usable suggestion. Keep editing manually or try again."),
        _ => new(false, "ai_unavailable", "Local inference is temporarily unavailable. Check that the private service is running, or keep editing manually.")
    };
}
