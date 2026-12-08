using System.Globalization;

namespace NomNomCam.Core.Diary;

internal static class FnddsCatalog
{
    private const string ResourceName = "NomNomCam.Core.Diary.fndds-2021-2023.tsv";
    private const string SourceUrl =
        "https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_survey_food_json_2024-10-31.zip";
    private static readonly DateOnly PublishedOn = new(2024, 10, 31);
    private static readonly IReadOnlyList<FoodServing> Servings =
        Array.AsReadOnly([new FoodServing("g", "Gram of this USDA reference food", 1000)]);

    internal static IEnumerable<FoodSnapshot> Read()
    {
        using var stream = typeof(FnddsCatalog).Assembly.GetManifestResourceStream(ResourceName)
            ?? throw new InvalidOperationException($"Missing embedded catalog {ResourceName}.");
        using var reader = new StreamReader(stream);
        while (reader.ReadLine() is { } line)
        {
            var fields = line.Split('\t');
            var id = fields[0];
            var nutrition = new Nutrition(Amount(fields[2]), Amount(fields[3]), Amount(fields[4]), Amount(fields[5]));
            // USDA provides no separate preparation field; keep its description verbatim.
            yield return new FoodSnapshot($"fdc-{id}", 1, fields[1], "", nutrition, Servings,
                new("USDA Agricultural Research Service", "FoodData Central FNDDS 2021–2023", PublishedOn, SourceUrl));
        }
    }

    private static long Amount(string field) => long.Parse(field, NumberStyles.None, CultureInfo.InvariantCulture);
}
