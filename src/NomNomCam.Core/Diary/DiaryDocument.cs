using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace NomNomCam.Core.Diary;

public sealed record Portion(decimal Quantity, string Unit);

public sealed record NutritionFields(
    long? KcalMilli = null, long? CarbsMg = null, long? ProteinMg = null, long? FatMg = null)
{
    public bool HasKnownValue() => KcalMilli.HasValue || CarbsMg.HasValue || ProteinMg.HasValue || FatMg.HasValue;
    public bool IsComplete() => KcalMilli.HasValue && CarbsMg.HasValue && ProteinMg.HasValue && FatMg.HasValue;

    internal static NutritionFields KnownSubtotal(IEnumerable<NutritionFields> rows)
    {
        long? energy = null, carbs = null, protein = null, fat = null;
        foreach (var row in rows)
        {
            energy = Add(energy, row.KcalMilli);
            carbs = Add(carbs, row.CarbsMg);
            protein = Add(protein, row.ProteinMg);
            fat = Add(fat, row.FatMg);
        }
        return new(energy, carbs, protein, fat);

        static long? Add(long? left, long? right) => left is null ? right : right is null ? left : checked(left + right);
    }

    public static NutritionFields From(Nutrition value) =>
        new(value.KcalMilli, value.CarbsMg, value.ProteinMg, value.FatMg);

    public static NutritionFields operator +(NutritionFields left, NutritionFields right) =>
        new(checked(left.KcalMilli + right.KcalMilli), checked(left.CarbsMg + right.CarbsMg),
            checked(left.ProteinMg + right.ProteinMg), checked(left.FatMg + right.FatMg));

    internal NutritionFields Scale(decimal quantity) =>
        new(Scale(KcalMilli, quantity), Scale(CarbsMg, quantity), Scale(ProteinMg, quantity), Scale(FatMg, quantity));

    private static long? Scale(long? value, decimal quantity) => value is long known
        ? (long)decimal.Round(known * quantity, 0, MidpointRounding.AwayFromZero)
        : null;

    internal bool IsBounded() => IsBounded(KcalMilli) && IsBounded(CarbsMg) &&
        IsBounded(ProteinMg) && IsBounded(FatMg);

    private static bool IsBounded(long? value) => value is null or (>= 0 and <= 100_000_000);
}

public sealed record DiaryItemInput(
    bool Included, Portion Portion,
    string? Id = null, string? Name = null, string? FoodId = null, int? FoodVersion = null,
    NutritionFields? ManualPerUnit = null, string? GroupId = null, string? GroupRole = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Preparation = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PhotoEstimateBasis? EstimateBasis = null);

public sealed partial record PublicVenueRef(string PlaceId, string Label, string Locality)
{
    public static bool IsValidPlaceId(string? value) => value is { Length: <= 31 } && PlaceIdPattern().IsMatch(value);

    [GeneratedRegex(@"\Aosm:(node|way|relation):[1-9][0-9]{0,17}\z")]
    private static partial Regex PlaceIdPattern();
}

public sealed record MealMetadata(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DishName = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? RestaurantName = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Description = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Locality = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PublicVenueRef? Venue = null)
{
    public MealMetadata WithoutStaleVenue(MealMetadata? basis) =>
        Venue is not null && basis is not null && Venue == basis.Venue &&
        (!SameText(RestaurantName, basis.RestaurantName) || !SameText(Locality, basis.Locality))
            ? this with { Venue = null } : this;

    private static bool SameText(string? a, string? b) =>
        string.Equals(a?.Trim() ?? "", b?.Trim() ?? "", StringComparison.OrdinalIgnoreCase);
}

public sealed record DiaryDocumentInput(
    string Title, string EatenAtUtc, DateOnly DiaryDate, IReadOnlyList<DiaryItemInput> Items,
    IReadOnlyList<string>? Assumptions = null, IReadOnlyList<string>? Questions = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] MealMetadata? Metadata = null);

public sealed record FieldOrigin(string Kind, bool Pinned)
{
    public static readonly FieldOrigin Estimated = new("estimated", false);
    internal static readonly FieldOrigin Manual = new("manual", true);
    internal static readonly FieldOrigin Catalog = new("catalog", false);
    internal static readonly FieldOrigin Unknown = new("unknown", false);
}

public sealed record ItemOrigins(
    FieldOrigin Name, FieldOrigin Portion, FieldOrigin Included, FieldOrigin Group,
    FieldOrigin KcalMilli, FieldOrigin CarbsMg, FieldOrigin ProteinMg, FieldOrigin FatMg);

public sealed record DiaryItem(
    string Id, string Name, bool Included, Portion Portion, long? WeightMg,
    string? GroupId, string? GroupRole, FoodSnapshot? Food, NutritionFields? ManualPerUnit,
    NutritionFields Nutrition, ItemOrigins Origins,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Preparation = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PhotoEstimateBasis? EstimateBasis = null)
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public NutritionRange? NutritionEstimate => EstimateBasis?.Project(Portion, ManualPerUnit?.Scale(Portion.Quantity) ?? new());
}

public sealed record DiaryDocument(
    string Title, DateTimeOffset EatenAtUtc, string EntryTimeZone, DateOnly DiaryDate,
    IReadOnlyList<DiaryItem> Items, IReadOnlyList<string> Assumptions, IReadOnlyList<string> Questions,
    NutritionFields Totals,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] MealMetadata? Metadata = null)
{
    public NutritionCoverage NutritionCoverage => NutritionCoverage.From(Items);

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public NutritionFields? KnownSubtotal => Totals.IsComplete() ? null :
        NutritionFields.KnownSubtotal(Items.Where(item => item.Included).Select(item => item.Nutrition));
}

public sealed class DiaryValidationException(string message) : Exception(message);

public static class DiaryEditor
{
    public static DiaryDocument Save(DiaryDocumentInput input, string timeZoneId, DiaryDocument? previous = null) =>
        Save(input, timeZoneId, previous, trustedProposal: false);

    // Only the proposal author or verifier may introduce an estimate. Ordinary writes can carry forward
    // a matching saved row's basis, never one supplied in the request.
    public static DiaryDocument SaveProposal(DiaryDocumentInput input, DiaryDocument basis) =>
        Save(input, basis.EntryTimeZone, basis, trustedProposal: true);

    private static DiaryDocument Save(DiaryDocumentInput input, string timeZoneId, DiaryDocument? previous, bool trustedProposal)
    {
        var zoneId = previous?.EntryTimeZone ?? timeZoneId;
        if (!DiaryCalendar.TryFindZone(zoneId, out var zone))
        {
            throw new DiaryValidationException("The diary entry requires a valid IANA time zone.");
        }

        var instant = DiaryCalendar.ParseUtc(input.EatenAtUtc);
        if (DiaryCalendar.DateAt(instant, zone) != input.DiaryDate)
        {
            throw new DiaryValidationException("diaryDate must match eatenAtUtc in the entry time zone.");
        }

        if (input.Items is null || input.Items.Count > 100)
        {
            throw new DiaryValidationException("A draft accepts at most 100 items.");
        }

        var existing = previous?.Items.ToDictionary(item => item.Id, StringComparer.Ordinal);
        var usedIds = new HashSet<string>(StringComparer.Ordinal);
        var items = new List<DiaryItem>(input.Items.Count);
        var totals = new NutritionFields(0, 0, 0, 0);
        foreach (var item in input.Items)
        {
            if (item is null)
            {
                throw new DiaryValidationException("Items cannot be null.");
            }

            DiaryItem? before = null;
            if (item.Id is not null &&
                (existing is null || !existing.TryGetValue(item.Id, out before) || !usedIds.Add(item.Id)))
            {
                throw new DiaryValidationException("An item ID must belong to this draft and only appear once.");
            }

            var saved = SaveItem(item, before, trustedProposal);
            items.Add(saved);
            if (saved.Included)
            {
                totals += saved.Nutrition;
            }
        }

        foreach (var group in items.Where(item => item.GroupId is not null).GroupBy(item => item.GroupId))
        {
            if (group.Count(item => item.GroupRole == "whole") > 1 ||
                group.Any(item => item.Included && item.GroupRole == "whole") &&
                group.Any(item => item.Included && item.GroupRole == "component"))
            {
                throw new DiaryValidationException("A group can include the whole dish or its components, not both.");
            }
        }

        return new DiaryDocument(RequiredText(input.Title, 120), instant, zoneId, input.DiaryDate, items.ToArray(),
            SaveNotes(input.Assumptions), SaveNotes(input.Questions), totals,
            input.Metadata is null ? previous?.Metadata : SaveMetadata(input.Metadata, previous?.Metadata, trustedProposal));
    }

    public static NutritionFields ConfirmedTotals(DiaryDocument document)
    {
        if (!document.Items.Any(item => item.Included))
        {
            throw new DiaryValidationException("At least one item must be included to confirm a meal.");
        }

        foreach (var item in document.Items.Where(item => item.Included))
            ValidateUnmeasuredPortion(item.Portion.Quantity, item.Portion.Unit);
        return document.Totals;
    }

    internal static DiaryItem SaveItem(DiaryItemInput item, DiaryItem? before, bool trustedProposal = false)
    {
        if (item.Portion is not { Quantity: > 0 and <= 10000 } portion ||
            decimal.Round(portion.Quantity, 3) != portion.Quantity)
        {
            throw new DiaryValidationException("Portion quantity must be positive, at most 10000, with up to 3 decimal places.");
        }

        var unit = RequiredText(portion.Unit, 32);
        ValidateUnmeasuredPortion(portion.Quantity, unit);
        if (item.GroupId is not null || item.GroupRole is not null)
        {
            if (item.GroupId is not { Length: > 0 and <= 64 } group ||
                group.Any(character => !char.IsAsciiLetterOrDigit(character) && character is not ('.' or '-' or '_')) ||
                item.GroupRole is not ("whole" or "component"))
            {
                throw new DiaryValidationException("Grouped items require a group ID and a whole or component role.");
            }
        }

        FoodSnapshot? food = null;
        NutritionFields? manual = null;
        PhotoEstimateBasis? basis = null;
        long? weight = null;
        NutritionFields nutrition;
        string name;
        string? preparation = null;
        if (item.FoodId is not null || item.FoodVersion is not null)
        {
            if (item.FoodId is not { Length: > 0 and <= 64 } foodId || item.FoodVersion is not > 0 ||
                item.ManualPerUnit is not null || item.Name is not null || item.Preparation is not null)
            {
                throw new DiaryValidationException("Catalog items require foodId and foodVersion, without manual nutrition or name.");
            }

            var version = item.FoodVersion.Value;
            food = before?.Food is { } saved && saved.FoodId == foodId && saved.Version == version
                ? saved
                : foodId.StartsWith(RestaurantCatalog.IdPrefix, StringComparison.Ordinal)
                    ? RestaurantCatalog.Find(foodId, version)
                    : FoodCatalog.Find(foodId, version);
            if (food is null)
            {
                throw new DiaryValidationException("Select a known catalog food version and one of its documented units.");
            }

            name = food.Name;
            var measured = MeasureReference(food, portion with { Unit = unit });
            weight = measured.WeightMg;
            nutrition = NutritionFields.From(measured.Nutrition);
        }
        else
        {
            name = RequiredText(item.Name, 160);
            preparation = item.Preparation is not null ? RequiredText(item.Preparation, 80) :
                before?.Name == name ? before.Preparation : null;
            manual = item.ManualPerUnit ?? new NutritionFields();
            if (!manual.IsBounded())
            {
                throw new DiaryValidationException("Manual energy and macronutrients must be nonnegative and within range.");
            }

            weight = unit == "g" ? RoundWeight(portion.Quantity, 1000) : null;
            nutrition = manual.Scale(portion.Quantity);
            if (nutrition is not { KcalMilli: not null, CarbsMg: not null, ProteinMg: not null, FatMg: not null })
            {
                var candidate = trustedProposal ? item.EstimateBasis :
                    before?.Name == name && before.Preparation == preparation ? before.EstimateBasis : null;
                if (candidate?.Project(portion with { Unit = unit }, nutrition) is { } range)
                {
                    basis = candidate;
                    nutrition = NutritionFields.From(range.Midpoint());
                }
            }
        }

        var origins = new ItemOrigins(KeepEstimate(before?.Origins.Name,
                before?.Name == name && before.Preparation == preparation &&
                before.Food?.FoodId == food?.FoodId && before.Food?.Version == food?.Version,
                food is null ? FieldOrigin.Manual : FieldOrigin.Catalog),
            KeepEstimate(before?.Origins.Portion, before?.Portion == new Portion(portion.Quantity, unit), FieldOrigin.Manual),
            KeepEstimate(before?.Origins.Included, before?.Included == item.Included, FieldOrigin.Manual),
            KeepEstimate(before?.Origins.Group, before?.GroupId == item.GroupId && before?.GroupRole == item.GroupRole, FieldOrigin.Manual),
            Origin(manual?.KcalMilli), Origin(manual?.CarbsMg), Origin(manual?.ProteinMg), Origin(manual?.FatMg));
        return new DiaryItem(before?.Id ?? Guid.NewGuid().ToString("D"), name, item.Included, new(portion.Quantity, unit),
            weight, item.GroupId, item.GroupRole, food, manual, nutrition, origins, preparation, basis);

        FieldOrigin Origin(long? entered) => food is not null ? FieldOrigin.Catalog : entered is not null ?
            FieldOrigin.Manual : basis is not null ? FieldOrigin.Estimated : FieldOrigin.Unknown;
    }

    public static (long? WeightMg, Nutrition Nutrition) MeasureReference(FoodSnapshot food, Portion portion)
    {
        if (food.Servings.FirstOrDefault(serving => serving.Unit == portion.Unit) is not { } serving)
            throw new DiaryValidationException("Select a known catalog food version and one of its documented units.");
        if (food.NutritionPerServing is { } perServing && food.Per100Grams is null &&
            portion.Unit == RestaurantCatalog.ServingUnit && serving.MilligramsPerUnit is null)
            return (null, perServing.Scale(portion.Quantity));
        if (food.Per100Grams is not { } per100Grams || serving.MilligramsPerUnit is not long milligramsPerUnit)
            throw new DiaryValidationException("The selected food version does not document nutrition for that unit.");

        var weight = RoundWeight(portion.Quantity, milligramsPerUnit);
        // Scale a manufacturer's published serving directly, not the rounded per-100 g display.
        return (weight, food.NutritionPerServing is { } label && food.NutritionServingWeightMg is > 0 and var labelWeight
            ? label.Scale(weight / (decimal)labelWeight) : per100Grams.Scale(weight / 100000m));
    }

    private static FieldOrigin KeepEstimate(FieldOrigin? before, bool unchanged, FieldOrigin next) =>
        unchanged && before == FieldOrigin.Estimated ? FieldOrigin.Estimated : next;

    private static long RoundWeight(decimal quantity, long milligramsPerUnit) =>
        (long)decimal.Round(quantity * milligramsPerUnit, 0, MidpointRounding.AwayFromZero);

    private static void ValidateUnmeasuredPortion(decimal quantity, string unit)
    {
        if (unit == "unspecified" && quantity != 1)
            throw new DiaryValidationException("An unmeasured amount uses quantity 1 and unit unspecified.");
    }

    private static string[] SaveNotes(IReadOnlyList<string>? notes)
    {
        if (notes is { Count: > 12 })
        {
            throw new DiaryValidationException("Provide at most 12 assumptions and 12 questions.");
        }

        return notes?.Select(note => RequiredText(note, 200)).ToArray() ?? [];
    }

    private static MealMetadata? SaveMetadata(MealMetadata metadata, MealMetadata? previous, bool trustedProposal)
    {
        if (!trustedProposal)
        {
            if (metadata.Venue is not null && metadata.Venue != previous?.Venue)
                throw new DiaryValidationException("Select the venue from the local public catalog.");
            metadata = metadata.WithoutStaleVenue(previous);
        }

        var dishName = OptionalText(metadata.DishName, 160);
        var restaurantName = OptionalText(metadata.RestaurantName, 120);
        var description = OptionalText(metadata.Description, 240);
        var locality = OptionalText(metadata.Locality, 120);
        var venue = metadata.Venue;
        if (venue is not null)
        {
            if (!PublicVenueRef.IsValidPlaceId(venue.PlaceId))
                throw new DiaryValidationException("Select a valid public venue reference.");
            venue = venue with { Label = RequiredText(venue.Label, 160), Locality = RequiredText(venue.Locality, 120) };
        }
        return dishName is null && restaurantName is null && description is null && locality is null && venue is null
            ? null : new(dishName, restaurantName, description, locality, venue);
    }

    private static string? OptionalText(string? value, int maxLength) =>
        string.IsNullOrWhiteSpace(value) ? null : RequiredText(value, maxLength);

    private static string RequiredText(string? value, int maxLength)
    {
        var text = value?.Trim();
        return string.IsNullOrEmpty(text) || text.Length > maxLength || text.Any(char.IsControl)
            ? throw new DiaryValidationException($"Provide non-blank text no longer than {maxLength} characters.")
            : text;
    }
}
