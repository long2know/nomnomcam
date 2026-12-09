using System.Globalization;
using System.Text.Json;

namespace NomNomCam.Api.Inference;

// Keep the generator grammar small. These strings are untrusted extraction evidence, not
// public edits: the independent schema, literal grounding and portion/bounds checks still run.
internal sealed record DescribedFoodRows(string[] Foods, string Dish, string Restaurant, string Locality)
{
    internal JsonElement Expand()
    {
        if (Foods.Length > 8 || Dish.Length > 160 || Restaurant.Length > 120 || Locality.Length > 120)
            throw Invalid();
        if (Foods.Length == 0)
            return JsonSerializer.SerializeToElement(new { kind = "clarify", reason = "foods" });
        var foods = Foods.Select(ReadRow).ToArray();
        var context = new Dictionary<string, string>(3);
        if (Dish.Length > 0) context.Add("dishName", Dish);
        if (Restaurant.Length > 0) context.Add("restaurantName", Restaurant);
        if (Locality.Length > 0) context.Add("locality", Locality);
        const string kind = "initialItems";
        return context.Count > 0 ? JsonSerializer.SerializeToElement(new { kind, foods, context }, ProposalContracts.StrictJson) :
            JsonSerializer.SerializeToElement(new { kind, foods }, ProposalContracts.StrictJson);
    }

    private static ModelFood ReadRow(string row)
    {
        if (row is not { Length: > 0 and <= 360 } || row.Any(char.IsControl) ||
            row.Split('|', StringSplitOptions.TrimEntries) is not [var name, var amount, var basis, var low, var high] ||
            name.Length is 0 or > 120 || amount.Length is 0 or > 50)
            throw Invalid();
        basis = basis.ToLowerInvariant();
        var assumption = basis switch
        {
            "item" or "single item" => "single item", "side" or "side portion" => "side portion",
            "dip" or "small condiment portion" => "small condiment portion", "portion" or "typical portion" => "typical portion",
            "bowl" or "glass" or "slice" => basis, "stated" or "unknown" or "skipped" => null,
            _ => throw Invalid()
        };
        PhotoNutrientBounds? bounds = null;
        if (low != "-" || high != "-")
        {
            if (basis is "skipped" or "unknown") throw Invalid();
            bounds = new(Vector(low), Vector(high));
        }
        return new(name, amount == "-" ? null : amount, basis == "skipped" ? false : null, assumption, bounds);
    }

    private static decimal[] Vector(string text)
    {
        if (text.StartsWith('[') && text.EndsWith(']')) text = text[1..^1];
        var fields = text.Split(',', StringSplitOptions.TrimEntries);
        if (fields.Length != 4) throw Invalid();
        return fields.Select(field => field.Length is > 0 and <= 12 &&
            decimal.TryParse(field, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var value) ? value : throw Invalid()).ToArray();
    }

    private static InferenceFailure Invalid() => InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);
}
