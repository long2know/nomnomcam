using NomNomCam.Core.Diary;

namespace NomNomCam.Core.Recipes;

public sealed record RecipeReviewInputV1(decimal? PortionsMade, decimal? PortionsEaten, RecipeMeasureV1[] Ingredients);
public sealed record RecipeMeasureV1(string Name, decimal? Quantity, string? Unit, string? FoodId = null,
    int? FoodVersion = null, NutritionFields? ManualPerUnit = null);
public sealed record RecipeReviewV1(RecipeReviewRowV1[] Rows, NutritionFields Whole, NutritionFields Eaten, bool ReadyToUse);
public sealed record RecipeReviewRowV1(string Name, FoodSnapshot? Food, RecipeNutritionV1 Whole, RecipeNutritionV1 Eaten,
    DiaryItemInput? Item, string? Issue);
public sealed record RecipeNutritionV1(long? WeightMg, NutritionFields Nutrition);

public static class RecipePortions
{
    public const int MaxIngredients = 20;
    public const int MaxQuantity = 10_000;
    private static readonly RecipeNutritionV1 Unknown = new(null, new());

    public static RecipeReviewV1 Review(RecipeReviewInputV1 input, CancellationToken cancellation = default)
    {
        if (!ValidQuantity(input.PortionsMade) || !ValidQuantity(input.PortionsEaten) ||
            input.PortionsEaten > input.PortionsMade || input.Ingredients is not { Length: > 0 and <= MaxIngredients })
            throw InvalidReview();

        var share = input.PortionsMade is { } made && input.PortionsEaten is { } eaten ? eaten / made : (decimal?)null;
        var rows = new RecipeReviewRowV1[input.Ingredients.Length];
        var whole = new NutritionFields(0, 0, 0, 0);
        var consumed = whole;
        for (var i = 0; i < rows.Length; i++)
        {
            cancellation.ThrowIfCancellationRequested();
            var row = ReviewRow(input.Ingredients[i], share);
            rows[i] = row;
            whole += row.Whole.Nutrition;
            consumed += row.Eaten.Nutrition;
        }
        return new(rows, whole, consumed, rows.All(row => row.Item is not null));
    }

    private static RecipeReviewRowV1 ReviewRow(RecipeMeasureV1? row, decimal? share)
    {
        if (row is null || !PlainText(row.Name, 160) || !ValidQuantity(row.Quantity) ||
            row.Unit is not null && !PlainText(row.Unit, 32) ||
            row.ManualPerUnit is not null && !row.ManualPerUnit.IsBounded())
            throw InvalidReview();

        FoodSnapshot? food = null;
        if (row.FoodId is not null || row.FoodVersion is not null)
        {
            if (row.FoodId is not { Length: > 0 and <= 64 } id || row.FoodVersion is not > 0 ||
                row.ManualPerUnit is not null || RecipeIngredientCatalog.FindReference(id, row.FoodVersion.Value) is not { } found)
                throw InvalidReview();
            food = found;
        }

        var name = row.Name.Trim();
        if (row.Quantity is not { } quantity || row.Unit is not { } unit)
            return Incomplete("measure_ingredient");

        unit = unit.Trim();
        decimal wholeQuantity;
        if (food is null)
            wholeQuantity = quantity;
        else
        {
            // Convert actual mass or this particular reference's documented serving to grams.
            var unitMg = unit switch
            {
                "g" => 1000m, "kg" => 1_000_000m, "mg" => 1m,
                "oz" => 28_349.523125m, "lb" => 453_592.37m,
                _ => food.Servings.FirstOrDefault(serving => serving.Unit == unit)?.MilligramsPerUnit ?? 0
            };
            if (unitMg <= 0)
                return Incomplete("unsupported_unit");
            wholeQuantity = quantity * unitMg / 1000m;
            unit = "g";
        }

        if (wholeQuantity > MaxQuantity || Round(wholeQuantity) == 0)
            return Incomplete("measure_out_of_range");
        var whole = Read(Item(Round(wholeQuantity)));
        if (share is null)
            return new(name, food, whole, Unknown, null, null);

        var eatenQuantity = Round(wholeQuantity * share.Value);
        if (eatenQuantity == 0)
            return new(name, food, whole, Unknown, null, "share_too_small");

        var item = Item(eatenQuantity);
        return new(name, food, whole, Read(item), item, null);

        DiaryItemInput Item(decimal amount) => food is null
            ? new(true, new(amount, unit), Name: name, ManualPerUnit: row.ManualPerUnit)
            : new(true, new(amount, unit), FoodId: food.FoodId, FoodVersion: food.Version);

        RecipeReviewRowV1 Incomplete(string issue) => new(name, food, Unknown, Unknown, null, issue);
    }

    private static RecipeNutritionV1 Read(DiaryItemInput input)
    {
        var item = DiaryEditor.SaveItem(input, null);
        return new(item.WeightMg, item.Nutrition);
    }

    private static decimal Round(decimal quantity) => decimal.Round(quantity, 3, MidpointRounding.AwayFromZero);

    private static bool ValidQuantity(decimal? value) =>
        value is null || value is > 0 and <= MaxQuantity && Round(value.Value) == value;

    private static bool PlainText(string? value, int maxLength) => value is { Length: > 0 } && value.Length <= maxLength &&
        !string.IsNullOrWhiteSpace(value) && !value.Any(c => char.IsControl(c) || c is '<' or '>');

    private static DiaryValidationException InvalidReview() => new(
        "Enter one to 20 ingredients, positive quantities with up to 3 decimal places and an eaten portion no larger than the batch. Use a valid USDA reference or manual nutrition, not both.");
}
