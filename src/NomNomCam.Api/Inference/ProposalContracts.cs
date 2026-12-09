using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Json.Schema;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record PhotoProposalV1(PhotoGroup[] Groups, string[] Assumptions, string[] Questions);
internal sealed record PhotoGroup(string Label, PhotoComponent[] Components);
internal sealed record PhotoComponent(string Name, string Preparation, string Placement, string Role, PhotoPortion Portion,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PhotoNutrientBounds? NutritionEstimate = null)
{
    internal string? NutritionEstimateStatus { get; init; }
}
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
        [InferenceRoute.InterpretMeal] = Dialogue,
        [InferenceRoute.DescribeMeal] = Intake,
        [InferenceRoute.RefineMeal] = Conversation,
        [InferenceRoute.ReviewContextPortion] = Conversation,
        [InferenceRoute.ReadMenuPhoto] = Load("menu-extraction.v1"),
        [InferenceRoute.SuggestFoodAliases] = Load("food-aliases.v1"),
        [InferenceRoute.ReadRecipePhoto] = Recipe,
        [InferenceRoute.ReadRecipeText] = Recipe
    };
    private static readonly Contract Recipe = Load("recipe-extraction.v1");
    private static readonly Contract Dialogue = Load("meal-dialogue.v1");
    private static readonly Contract Intake = Load("meal-intake.v1");
    private static readonly Contract IntakeRows = Load("described-food-rows.v1");
    private static readonly Contract ContextPortion = Load("context-portion.v1");
    private static readonly Contract Conversation = ConversationContract();

    // One generation can choose a grounded existing dialogue act OR a metadata-only change.
    // Compose the actual dialogue schema so its constraints cannot drift between the two routes.
    private static Contract ConversationContract()
    {
        var root = JsonNode.Parse(Dialogue.Format.GetRawText())!.AsObject();
        root["title"] = "MealConversationV1";
        var defs = root["$defs"]!.AsObject();
        var choices = root["oneOf"]!.AsArray();
        foreach (var key in new[] { "context", "clarification" })
            defs[key] = JsonNode.Parse(Intake.Format.GetProperty("$defs").GetProperty(key).GetRawText());
        choices.Add(JsonNode.Parse("""{"$ref":"#/$defs/clarification"}"""));
        choices.Add(JsonNode.Parse("""
            {"type":"object","additionalProperties":false,"required":["kind","context"],
             "properties":{"kind":{"const":"mealContext"},"context":{"$ref":"#/$defs/context"},
                "portionClause":{"type":"string","minLength":1,"maxLength":240}}}
            """));
        choices.Add(JsonNode.Parse("""
            {"type":"object","additionalProperties":false,"required":["kind","field"],
             "properties":{"kind":{"const":"contextFact"},"field":{"enum":["dishName","restaurantName","locality"]}}}
            """));
        choices.Add(JsonNode.Parse("""
            {"type":"object","additionalProperties":false,"required":["kind","row","targetText","valueText"],
             "properties":{"kind":{"enum":["include","exclude","removeItem"]},"row":{"$ref":"#/$defs/handle"},
             "targetText":{"$ref":"#/$defs/evidence"},"valueText":{"const":""}}}
            """));
        return new("meal-conversation.v1", JsonSerializer.SerializeToElement(root), JsonSchema.FromText(root.ToJsonString()));
    }

    internal string Version(InferenceRoute route) => schemas[route].Version;
    internal JsonElement Format(InferenceRoute route) => route switch
    {
        InferenceRoute.DescribeMeal => IntakeRows.Format,
        InferenceRoute.ReviewContextPortion => ContextPortion.Format,
        _ => schemas[route].Format
    };
    internal JsonElement DialogueFormat(MealTurn turn) => turn.Identification is { } stated
        ? IdentificationSchema(stated) : Dialogue.Format;

    private static JsonElement IdentificationSchema(StatedIdentification stated)
    {
        var schema = Dialogue.Format;
        var fields = schema.GetProperty("$defs");
        var evidence = fields.GetProperty("evidence");
        var required = new[] { "kind", "row", "targetText", "valueText" };
        return JsonSerializer.SerializeToElement(new
        {
            title = schema.GetProperty("title"), oneOf = new object[]
            {
                new { type = "object", additionalProperties = false, required, properties = new
                {
                    kind = new { @const = "replaceFood" }, row = new { @const = stated.Handle },
                    targetText = new { @const = stated.Subject }, valueText = new { @const = stated.Food }
                } },
                new { type = "object", additionalProperties = false, required, properties = new
                {
                    kind = new { @enum = new[] { "askTarget", "askFood", "askChange" } },
                    row = fields.GetProperty("handle"), targetText = evidence, valueText = new { @const = "" }
                } }
            }
        });
    }

    internal T Read<T>(InferenceRoute route, string output)
    {
        var maxBytes = route switch
        {
            InferenceRoute.DescribeMeal or InferenceRoute.RefineMeal => 8 * 1024,
            InferenceRoute.ReviewContextPortion => 2 * 1024,
            InferenceRoute.ReviewComparison or InferenceRoute.InterpretMeal => 2 * 1024,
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
            var root = json.RootElement;
            List<(int Group, int Row)> invalid = [];
            if (route == InferenceRoute.AnalyzePhoto)
                root = WithoutInvalidEstimates(root, invalid);
            if (route == InferenceRoute.DescribeMeal)
            {
                if (!IntakeRows.Schema.Evaluate(root).IsValid || root.Deserialize<DescribedFoodRows>(StrictJson) is not { } rows)
                    throw InferenceFailure.InvalidOutput(stage);
                root = rows.Expand();
            }
            if (route == InferenceRoute.ReviewContextPortion)
            {
                if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("kind", out var kind) || kind.ValueKind != JsonValueKind.String ||
                    !kind.ValueEquals("mealContext") && !kind.ValueEquals("clarify")) throw InferenceFailure.InvalidOutput(stage);
                if (root.TryGetProperty("context", out var context) && context.ValueKind == JsonValueKind.Object &&
                    !context.EnumerateObject().Any() && ContextPortion.Schema.Evaluate(root).IsValid)
                    root = JsonSerializer.SerializeToElement(new { kind = "clarify", reason = "separateChanges" });
            }
            if (schemas[route].Schema.Evaluate(root).IsValid && root.Deserialize<T>(StrictJson) is { } proposal)
            {
                if (proposal is PhotoProposalV1 photo)
                    foreach (var (group, row) in invalid)
                    {
                        var components = photo.Groups[group].Components;
                        components[row] = components[row] with { NutritionEstimateStatus = "invalid" };
                    }
                return proposal;
            }
        }
        catch (JsonException)
        {
            throw InferenceFailure.InvalidOutput(stage);
        }
        throw InferenceFailure.InvalidOutput(stage);
    }

    private static JsonElement WithoutInvalidEstimates(JsonElement root, List<(int, int)> invalid)
    {
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("groups", out var groups) ||
            groups.ValueKind != JsonValueKind.Array || groups.GetArrayLength() > 6)
            return root;
        JsonNode? repaired = null;
        for (var g = 0; g < groups.GetArrayLength(); g++)
        {
            if (groups[g].ValueKind != JsonValueKind.Object || !groups[g].TryGetProperty("components", out var rows) ||
                rows.ValueKind != JsonValueKind.Array || rows.GetArrayLength() > 4)
                continue;
            for (var r = 0; r < rows.GetArrayLength(); r++)
            {
                var row = rows[r];
                if (row.ValueKind != JsonValueKind.Object || !row.TryGetProperty("nutritionEstimate", out var value) ||
                    value.ValueKind == JsonValueKind.Null || !row.TryGetProperty("portion", out var portion))
                    continue;
                try
                {
                    if (value.Deserialize<PhotoNutrientBounds>(StrictJson) is { } bounds &&
                        portion.Deserialize<PhotoPortion>(StrictJson) is { } amount && bounds.ValidFor(amount))
                        continue;
                }
                catch (JsonException) { } // Only the optional estimate is recoverable; the outer schema still runs.
                repaired ??= JsonNode.Parse(root.GetRawText())!;
                repaired["groups"]![g]!["components"]![r]!.AsObject().Remove("nutritionEstimate");
                invalid.Add((g, r));
            }
        }
        return repaired is null ? root : JsonSerializer.SerializeToElement(repaired);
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
