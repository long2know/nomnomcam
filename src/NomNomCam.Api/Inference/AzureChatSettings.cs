using System.Globalization;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record AzureChatStatus(string Code, string Guidance,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Deployment = null);

internal sealed partial class AzureChatSettings
{
    private readonly string? apiKey;
    private readonly Uri? target;
    internal bool Responses { get; }
    internal AzureChatStatus Status { get; }

    public AzureChatSettings(IConfiguration configuration)
    {
        var section = configuration.GetSection("NomNomCam:Azure");
        var key = section["ApiKey"];
        var model = section["Deployment"];
        var endpoint = section["Endpoint"];
        var version = section["ApiVersion"];
        var resource = section["ResourceName"];
        if (new[] { key, model, endpoint, version, resource }.All(string.IsNullOrEmpty))
        {
            Status = new("azure_not_configured", "Ask the notebook operator to set NOMNOMCAM_AZURE_OPENAI_API_KEY, NOMNOMCAM_AZURE_OPENAI_DEPLOYMENT and an Azure endpoint or resource name, then recreate the app. Meal photos require image input support.");
            return;
        }
        if (key is not { Length: > 0 and <= 512 } || key.Any(c => c is < '!' or > '~'))
        {
            Status = Invalid("Set a valid Azure OpenAI API key.");
            return;
        }
        if (!InferenceSelection.ValidModelId(model) || model == key)
        {
            Status = Invalid("Set the exact Azure deployment name (up to 120 letters, digits, dots, underscores or hyphens).");
            return;
        }
        if (string.IsNullOrEmpty(endpoint) && resource is { Length: > 0 and <= 63 } && ResourceName().IsMatch(resource))
            endpoint = $"https://{resource}.openai.azure.com";
        if (endpoint is not { Length: > 0 and <= 120 } || !endpoint.All(char.IsAscii) || !AzureOrigin().IsMatch(endpoint))
        {
            Status = Invalid("Set an HTTPS Azure OpenAI resource origin without a path, credentials or query, or omit it and set a valid resource name.");
            return;
        }
        if (string.IsNullOrEmpty(version))
            version = endpoint.Contains(".cognitiveservices.", StringComparison.OrdinalIgnoreCase) ? "2025-01-01-preview" : "v1";
        if (version != "v1" && !ValidDatedVersion(version))
        {
            Status = Invalid("Set the Azure API version to v1, YYYY-MM-DD or YYYY-MM-DD-preview.");
            return;
        }
        Responses = Family(model!, "gpt-6") || Family(model!, "gpt-5.6");
        var route = Responses ? "/openai/v1/responses" : version == "v1" ? "/openai/v1/chat/completions" :
            $"/openai/deployments/{Uri.EscapeDataString(model!)}/chat/completions?api-version={Uri.EscapeDataString(version)}";
        target = new Uri(new Uri(endpoint), route);
        apiKey = key;
        Status = new("ready", "Operator deployment configured. Photo analysis needs an image-capable deployment. No Azure request was made to check its capabilities.", model);
    }

    internal void Require(InferenceSelection selection)
    {
        if (Status.Deployment is null) throw new DiaryFailure(503, Status.Code, Status.Guidance);
        if (!selection.IsAzure || selection.Model != Status.Deployment || selection.Effort is not null)
            throw new DiaryFailure(422, "azure_deployment_changed", "Check the operator's Azure deployment again. No request was sent.");
    }

    internal HttpRequestMessage Request(InferenceSelection selection)
    {
        Require(selection);
        var request = new HttpRequestMessage(HttpMethod.Post, target);
        request.Headers.Add("api-key", apiKey!);
        return request;
    }

    private static AzureChatStatus Invalid(string action) => new("azure_misconfigured", $"Azure OpenAI isn't ready. Operator: {action} Recreate the app after updating it.");

    private static bool ValidDatedVersion(string version) =>
        (version.Length == 10 || version.Length == 18 && version.EndsWith("-preview", StringComparison.Ordinal)) &&
        DateOnly.TryParseExact(version[..10], "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _);

    private static bool Family(string model, string name) => model.Equals(name, StringComparison.OrdinalIgnoreCase) ||
        model.StartsWith(name + ".", StringComparison.OrdinalIgnoreCase) || model.StartsWith(name + "-", StringComparison.OrdinalIgnoreCase);

    private const string Label = "[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?";
    [GeneratedRegex(@"\A" + Label + @"\z", RegexOptions.CultureInvariant)]
    private static partial Regex ResourceName();
    [GeneratedRegex(@"\Ahttps://" + Label + @"\.(?:openai|cognitiveservices)\.azure\.com/?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex AzureOrigin();
}
