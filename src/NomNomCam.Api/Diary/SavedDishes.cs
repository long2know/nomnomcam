using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace NomNomCam.Api.Diary;

internal sealed record SavedDishQuery(string Terms, string CursorScope)
{
    public static SavedDishQuery? Parse(string? value, string owner)
    {
        if (value is { Length: > 120 })
            throw InvalidQuery();
        if (string.IsNullOrWhiteSpace(value))
            return null;

        var terms = SavedDishes.Normalize(value).Split(' ', StringSplitOptions.RemoveEmptyEntries)
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
        if (terms.Length is 0 or > 8)
            throw InvalidQuery();

        var canonical = string.Join(' ', terms);
        var scope = WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.UTF8.GetBytes($"{owner}|{canonical}")));
        return new(canonical, scope);
    }

    private static DiaryFailure InvalidQuery() => new(400, "invalid_search_query",
        "Search with 1–8 different words, up to 120 characters.");
}

internal static class SavedDishes
{
    public static IQueryable<MealRow> Search(DiaryDbContext db, SavedDishQuery query)
    {
        ((SqliteConnection)db.Database.GetDbConnection()).CreateFunction<string, string, bool>(
            "nomnomcam_dish_matches", Matches, isDeterministic: true);
        return db.Meals.FromSql($"""
            SELECT m.* FROM diary_meals AS m
            WHERE nomnomcam_dish_matches({query.Terms},
                m.title || ' ' ||
                coalesce(json_extract(m.document_json, '$.metadata.dishName'), '') || ' ' ||
                coalesce(json_extract(m.document_json, '$.metadata.restaurantName'), '') || ' ' ||
                coalesce(json_extract(m.document_json, '$.metadata.description'), '') || ' ' ||
                coalesce((
                    SELECT group_concat(
                        coalesce(json_extract(item.value, '$.name'), '') || ' ' ||
                        coalesce(json_extract(item.value, '$.food.restaurant'), '') || ' ' ||
                        coalesce(json_extract(item.value, '$.food.source.publisher'), '') || ' ' ||
                        coalesce(json_extract(item.value, '$.food.source.dataset'), ''), ' ')
                    FROM json_each(m.document_json, '$.items') AS item
                    WHERE json_extract(item.value, '$.included') = 1
                ), ' '))
            """);
    }

    public static IQueryable<MealRow> Similar(DiaryDbContext db, string key)
    {
        ((SqliteConnection)db.Database.GetDbConnection()).CreateFunction<string, string?>(
            "nomnomcam_dish_identity", RepeatKey, isDeterministic: true);
        return db.Meals.FromSql($"""
            SELECT m.* FROM diary_meals AS m
            WHERE nomnomcam_dish_identity(m.document_json) = {key}
            """);
    }

    public static string? RepeatKey(string snapshot)
    {
        using var document = JsonDocument.Parse(snapshot);
        var root = document.RootElement;
        var metadata = Property(root, "metadata");
        var dish = Normalize(Text(metadata, "dishName"));
        var namedDish = !IsGeneric(dish);
        if (!namedDish)
            dish = Normalize(Text(root, "title"));
        if (IsGeneric(dish))
            return null;

        var restaurant = Normalize(Text(metadata, "restaurantName"));
        var ingredients = new SortedSet<string>(StringComparer.Ordinal);
        var listings = new SortedSet<string>(StringComparer.Ordinal);
        string? singleFood = null;
        var count = 0;
        foreach (var item in root.GetProperty("items").EnumerateArray())
        {
            if (Property(item, "included").ValueKind != JsonValueKind.True)
                continue;

            count++;
            var food = Property(item, "food");
            if (Text(food, "foodId") is { Length: > 0 } id)
            {
                if (Text(item, "groupRole") != "component")
                    singleFood = id;
                ingredients.Add($"food:{id}");
                if (id.StartsWith("restaurant-", StringComparison.Ordinal) || Text(food, "restaurant") is { Length: > 0 })
                    listings.Add(id);
            }
            else if (Normalize(Text(item, "name")) is { Length: > 0 } name)
            {
                ingredients.Add($"name:{name}");
            }
        }

        // A chosen listing is stronger than display names and must not match a different listing.
        if (listings.Count != 0)
            return $"listings|{string.Join('|', listings)}";
        if (restaurant.Length != 0 && namedDish)
            return $"restaurant|{restaurant}|{dish}";
        if (count == 1 && singleFood is not null)
            return $"food|{restaurant}|{singleFood}";
        return ingredients.Count == 0 ? null : $"ingredients|{restaurant}|{dish}|{string.Join('|', ingredients)}";
    }

    internal static string Normalize(string? text)
    {
        if (string.IsNullOrEmpty(text))
            return "";

        var result = new StringBuilder(text.Length);
        var separate = false;
        Span<char> buffer = stackalloc char[2];
        foreach (var rune in text.Normalize(NormalizationForm.FormKD).EnumerateRunes())
        {
            if (Rune.IsLetterOrDigit(rune))
            {
                if (separate)
                    result.Append(' ');
                var written = Rune.ToLowerInvariant(rune).EncodeToUtf16(buffer);
                result.Append(buffer[..written]);
                separate = false;
            }
            else if (Rune.GetUnicodeCategory(rune) is not (UnicodeCategory.NonSpacingMark or
                UnicodeCategory.SpacingCombiningMark or UnicodeCategory.EnclosingMark))
            {
                separate = result.Length != 0;
            }
        }
        return result.ToString();
    }

    private static bool Matches(string terms, string text)
    {
        var words = Normalize(text).Split(' ').ToHashSet(StringComparer.Ordinal);
        return terms.Split(' ').All(words.Contains);
    }

    private static bool IsGeneric(string dish) => dish is "" or "meal" or "new meal" or "untitled meal" or
        "meal from photo" or "breakfast" or "lunch" or "dinner" or "snack";

    private static JsonElement Property(JsonElement value, string name) =>
        value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var property) ? property : default;

    private static string? Text(JsonElement value, string name) =>
        Property(value, name) is { ValueKind: JsonValueKind.String } text ? text.GetString() : null;
}
