using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record ResearchServing(decimal Size, string Unit, decimal? CaloriesKcal, decimal? ProteinG,
    decimal? CarbsG, decimal? FatG);
internal sealed record FoodReference(int Id, string Name, string Kind, string? Brand, string SourceUrl,
    ResearchServing? Serving);

internal sealed class FoodResearchSource(IConfiguration config, IHttpClientFactory clients)
{
    internal const string ClientName = "FoodResearch.USDA";
    internal const int MaxReferences = 3;
    private const string Api = "https://api.nal.usda.gov/fdc/v1/";
    private readonly string? apiKey = bool.TryParse(config["NomNomCam:CopilotFoodResearch:Enabled"], out var on) && on &&
        config["NomNomCam:CopilotFoodResearch:FdcApiKey"] is { Length: > 0 and <= 128 } key &&
        key.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-') ? key : null;
    internal bool Configured => apiKey is not null;

    internal async Task<FoodReference[]> Find(string query, CancellationToken ct)
    {
        if (!Configured) throw Unavailable();
        using var client = clients.CreateClient(ClientName);
        using var search = await Read(client, "foods/search", new { query, pageSize = MaxReferences,
            dataType = new[] { "Branded", "Survey (FNDDS)", "Foundation", "SR Legacy" } }, ct);
        if (search.RootElement.ValueKind != JsonValueKind.Object || !search.RootElement.TryGetProperty("foods", out var foods) ||
            foods.ValueKind != JsonValueKind.Array || foods.GetArrayLength() > MaxReferences) throw Unavailable();
        var ids = foods.EnumerateArray().Select(item => Id(item) ?? throw Unavailable()).ToArray();
        if (ids.Distinct().Count() != ids.Length) throw Unavailable();
        if (ids.Length == 0) return [];

        using var details = await Read(client, "foods", new { fdcIds = ids, format = "full", nutrients = new[] { 203, 204, 205, 208 } }, ct);
        if (details.RootElement.ValueKind != JsonValueKind.Array || details.RootElement.GetArrayLength() > ids.Length)
            throw Unavailable();
        var references = new Dictionary<int, FoodReference>();
        var expected = ids.ToHashSet();
        foreach (var row in details.RootElement.EnumerateArray())
        {
            if (Id(row) is not { } id || !expected.Remove(id)) throw Unavailable();
            var kind = String(row, "dataType") switch
            {
                "Branded" => "branded", "Survey (FNDDS)" => "dish", "Foundation" or "SR Legacy" => "reference", _ => null
            };
            if (kind is null || Label(row, "description", 160) is not { } name) continue;
            var brand = kind == "branded" ? Label(row, "brandName", 80) ?? Label(row, "brandOwner", 80) : null;
            // Use the documented public detail endpoint. Never expose the operator's key or accept upstream URLs.
            var source = FormattableString.Invariant($"{Api}food/{id}?api_key=DEMO_KEY");
            references.Add(id, new(id, name, kind, brand, source, kind == "branded" ? Serving(row) : null));
        }
        return ids.Where(references.ContainsKey).Select(id => references[id]).ToArray();
    }

    private async Task<JsonDocument> Read(HttpClient client, string path, object payload, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, Api + path) { Content = JsonContent.Create(payload) };
        request.Headers.Add("X-Api-Key", apiKey);
        try
        {
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            const int maxBytes = 512 * 1024;
            if (response.StatusCode != HttpStatusCode.OK ||
                response.Content.Headers.ContentType?.MediaType != "application/json" || response.Content.Headers.ContentLength > maxBytes)
                throw Unavailable();
            using var body = await response.Content.ReadAsStreamAsync(ct);
            using var bytes = new MemoryStream();
            if (!await BoundedRead.Copy(body, bytes, maxBytes, ct)) throw Unavailable();
            return JsonDocument.Parse(bytes.GetBuffer().AsMemory(0, (int)bytes.Length),
                new JsonDocumentOptions { MaxDepth = 28, AllowDuplicateProperties = false });
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or JsonException)
        {
            throw Unavailable();
        }
    }

    private static ResearchServing? Serving(JsonElement row)
    {
        var size = Number(row, "servingSize", 10000);
        var unit = String(row, "servingSizeUnit")?.ToLowerInvariant() switch { "g" or "grm" => "g", "ml" or "mlt" => "mL", _ => null };
        if (unit is null || size is not > 0) return null;
        // foodNutrients is NOT the package label per serving. Missing label values stay unknown, never zero.
        row.TryGetProperty("labelNutrients", out var label);
        decimal? Nutrient(string key, int max) => label.ValueKind == JsonValueKind.Object && label.TryGetProperty(key, out var item)
            ? Number(item, "value", max) : null;
        return new(size.Value, unit, Nutrient("calories", 100000), Nutrient("protein", 10000),
            Nutrient("carbohydrates", 10000), Nutrient("fat", 10000));
    }

    private static int? Id(JsonElement item) => item.ValueKind == JsonValueKind.Object && item.TryGetProperty("fdcId", out var id) &&
        id.ValueKind == JsonValueKind.Number && id.TryGetInt32(out var value) && value > 0 ? value : null;
    private static string? String(JsonElement item, string key) => item.ValueKind == JsonValueKind.Object &&
        item.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
    private static decimal? Number(JsonElement item, string key, int max) => item.ValueKind == JsonValueKind.Object &&
        item.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.Number &&
        field.TryGetDecimal(out var n) && n >= 0 && n <= max ? n : null;
    private static string? Label(JsonElement row, string key, int max) => String(row, key)?.Trim() is { Length: > 0 } text &&
        text.Length <= max && text.Any(char.IsLetter) && text.All(c => char.IsLetterOrDigit(c) || " -,'’&().%/".Contains(c)) &&
        !text.Contains("//", StringComparison.Ordinal) ? text : null;
    internal static DiaryFailure Unavailable() => new(503, "food_reference_unavailable",
        "USDA food references are unavailable. Use local food search instead.");
}
