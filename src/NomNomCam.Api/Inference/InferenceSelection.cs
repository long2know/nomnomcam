using System.Text.Json.Serialization;
using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record CopilotProvenance(string Source, string Model,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ReasoningEffort);

internal sealed record InferenceSelection(string Model, string? Effort, string Source = InferenceSelection.Personal)
{
    internal const string Id = "github-copilot";
    internal const string Personal = "personal", Notebook = "notebook";
    internal const string SourceHeader = "X-NomNomCam-Copilot-Source";
    internal const string LocalHeader = "X-NomNomCam-Expected-Local-Model";
    internal const string ProviderHeader = "X-NomNomCam-Inference-Provider";
    internal const string ModelHeader = "X-NomNomCam-Inference-Model";
    internal const string EffortHeader = "X-NomNomCam-Reasoning-Effort";

    internal static InferenceSelection? Read(IHeaderDictionary headers)
    {
        var provider = Single(headers, ProviderHeader);
        var model = Single(headers, ModelHeader);
        var effort = Single(headers, EffortHeader);
        if (provider is null && model is null && effort is null && !headers.ContainsKey(SourceHeader))
            return null;
        if (provider != Id || !ValidModelId(model) || effort is not null && !KnownEffort(effort) || headers.ContainsKey(LocalHeader))
            throw Invalid();
        return new(model!, effort, ReadSource(headers));
    }

    internal CopilotProvenance Provenance => new(Source, Model, Effort);

    internal static string SourceOnly(IHeaderDictionary headers, Func<DiaryFailure>? mixed = null) =>
        headers.ContainsKey(ProviderHeader) || headers.ContainsKey(ModelHeader) || headers.ContainsKey(EffortHeader) ||
        headers.ContainsKey(LocalHeader) ? throw (mixed?.Invoke() ?? Invalid()) : ReadSource(headers);

    private static string ReadSource(IHeaderDictionary headers) => Single(headers, SourceHeader) switch
    {
        null or Personal => Personal, Notebook => Notebook, _ => throw Invalid()
    };

    private static string? Single(IHeaderDictionary headers, string name) => !headers.TryGetValue(name, out var values) ? null :
        values.Count == 1 && values[0] is { Length: > 0 and <= 120 } value ? value : throw Invalid();

    internal static bool ValidModelId(string? value) => value is { Length: > 0 and <= 120 } &&
        char.IsAsciiLetterOrDigit(value[0]) &&
        value.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '_');

    internal static bool KnownEffort(string effort) => effort is "low" or "medium" or "high" or "xhigh" or "max";

    private static DiaryFailure Invalid() => new(400, "invalid_inference_selection",
        "Send no hosted headers for local inference. For GitHub Copilot select one valid source and exact model.");
}
