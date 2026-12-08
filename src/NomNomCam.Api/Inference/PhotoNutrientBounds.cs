using NomNomCam.Core;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record PhotoNutrientBounds(decimal[] Low, decimal[] High)
{
    internal bool ValidFor(PhotoPortion portion)
    {
        if (Low is not { Length: 4 } || High is not { Length: 4 })
            return false;
        for (var i = 0; i < 4; i++)
            if (Low[i] < 0 || Low[i] > High[i] ||
                High[i] > (i == 0 ? PhotoEstimateBasis.MaxKcal : PhotoEstimateBasis.MaxMacroGrams) ||
                decimal.Round(Low[i], 3) != Low[i] || decimal.Round(High[i], 3) != High[i])
                return false;
        // Even the low protein/fat bound must fit the energy range. Leave room for rounding,
        // food-specific factors, fiber and alcohol; don't calculate the calories from the macros.
        if (3 * Low[2] + 7 * Low[3] > High[0] * 1.25m + 5)
            return false;
        // A gram portion gives a physical ceiling, not a density for a spoon, a cup or a piece.
        if (portion.Unit != "g")
            return true;
        var grams = Math.Clamp(portion.Range?.Max ?? portion.Quantity, 0, 10000);
        return Low[1] + Low[2] + Low[3] <= grams * 1.05m + 1 &&
            High.Skip(1).All(value => value <= grams * 1.1m + 1) && High[0] <= grams * 10 + 5;
    }

    internal PhotoEstimateBasis At(PhotoPortion portion) => new((int)(portion.Quantity * 1000), portion.Unit,
        Milli(Low), Milli(High));

    private static Nutrition Milli(decimal[] values) =>
        new((long)(values[0] * 1000), (long)(values[1] * 1000), (long)(values[2] * 1000), (long)(values[3] * 1000));
}
