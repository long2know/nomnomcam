using System.Text.Json;
using System.Text.Json.Serialization;
using Json.Schema;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record PhotoProposalV1(PhotoGroup[] Groups, string[] Assumptions, string[] Questions);
internal sealed record PhotoGroup(string Label, PhotoComponent[] Components);
internal sealed record PhotoComponent(string Name, string Preparation, string Placement, string Role, PhotoPortion Portion);
internal sealed record PhotoPortion(decimal Quantity, string Unit,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PortionRange? Range = null);
internal sealed record PortionRange(decimal Min, decimal Max);

internal sealed record EditProposalV1(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Question = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] EditOperation[]? Operations = null);
internal sealed record EditOperation(string Kind,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ItemId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Portion? Portion = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] CandidateFood? Food = null);
internal sealed record CandidateFood(string Name, string Preparation);

internal sealed class ProposalContracts
{
    internal const int MaxProposalBytes = 24 * 1024;
    internal static readonly JsonSerializerOptions StrictJson = new(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = false,
        NumberHandling = JsonNumberHandling.Strict,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false,
        MaxDepth = 20
    };

    private readonly Dictionary<InferenceRoute, Contract> schemas = new()
    {
        [InferenceRoute.AnalyzePhoto] = Load("photo-proposal.v1"),
        [InferenceRoute.ReviewComparison] = Load("comparison-review.v1"),
        [InferenceRoute.ProposeEdit] = Load("edit-proposal.v1"),
        [InferenceRoute.ReadMenuPhoto] = Load("menu-extraction.v1"),
        [InferenceRoute.SuggestFoodAliases] = Load("food-aliases.v1"),
        [InferenceRoute.ReadRecipePhoto] = Recipe,
        [InferenceRoute.ReadRecipeText] = Recipe
    };
    private static readonly Contract Recipe = Load("recipe-extraction.v1");

    internal string Version(InferenceRoute route) => schemas[route].Version;
    internal JsonElement Format(InferenceRoute route) => schemas[route].Format;

    internal T Read<T>(InferenceRoute route, string output)
    {
        var maxBytes = route switch
        {
            InferenceRoute.ReviewComparison => 2 * 1024,
            InferenceRoute.ReadMenuPhoto => 4 * 1024,
            InferenceRoute.SuggestFoodAliases => 1024,
            InferenceRoute.ReadRecipePhoto or InferenceRoute.ReadRecipeText => 12 * 1024,
            _ => MaxProposalBytes
        };
        if (System.Text.Encoding.UTF8.GetByteCount(output) > maxBytes)
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.ProposalLimit);
        var stage = InferenceOutputStage.ProposalJson;
        try
        {
            using var json = JsonDocument.Parse(output, new JsonDocumentOptions { MaxDepth = 20, AllowDuplicateProperties = false });
            stage = InferenceOutputStage.Schema;
            if (schemas[route].Schema.Evaluate(json.RootElement).IsValid &&
                json.RootElement.Deserialize<T>(StrictJson) is { } proposal)
                return proposal;
        }
        catch (JsonException)
        {
            throw InferenceFailure.InvalidOutput(stage);
        }
        throw InferenceFailure.InvalidOutput(stage);
    }

    private static Contract Load(string resource)
    {
        using var stream = typeof(ProposalContracts).Assembly.GetManifestResourceStream(resource)
            ?? throw new InvalidOperationException("The bundled proposal schema is missing.");
        using var reader = new StreamReader(stream);
        var json = reader.ReadToEnd();
        using var document = JsonDocument.Parse(json);
        return new(resource, document.RootElement.Clone(), JsonSchema.FromText(json));
    }

    private sealed record Contract(string Version, JsonElement Format, JsonSchema Schema);
}
