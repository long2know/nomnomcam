using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record InferenceSelection(string Model, string? Effort)
{
    internal const string Id = "github-copilot";
    internal const string ProviderHeader = "X-NomNomCam-Inference-Provider";
    internal const string ModelHeader = "X-NomNomCam-Inference-Model";
    internal const string EffortHeader = "X-NomNomCam-Reasoning-Effort";

    internal static InferenceSelection? Read(IHeaderDictionary headers)
    {
        var provider = Single(ProviderHeader);
        var model = Single(ModelHeader);
        var effort = Single(EffortHeader);
        if (provider is null && model is null && effort is null)
            return null;
        if (provider != Id || !ValidModelId(model) || effort is not null && !KnownEffort(effort))
            throw Invalid();
        return new(model!, effort);

        string? Single(string name) => !headers.TryGetValue(name, out var values) ? null :
            values.Count == 1 && values[0] is { Length: > 0 and <= 120 } value ? value : throw Invalid();
    }

    internal static bool ValidModelId(string? value) => value is { Length: > 0 and <= 120 } &&
        char.IsAsciiLetterOrDigit(value[0]) &&
        value.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '_');

    internal static bool KnownEffort(string effort) => effort is "low" or "medium" or "high" or "xhigh" or "max";

    private static DiaryFailure Invalid() => new(400, "invalid_inference_selection",
        "Send no inference selection headers for local inference, or select github-copilot with one exact model ID and an optional reasoning effort.");
}
