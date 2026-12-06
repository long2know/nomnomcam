using System.Text.Json;
using NomNomCam.Core;
using Xunit;

namespace NomNomCam.Core.Tests;

public sealed class SampleNutritionTests
{
    [Fact]
    public void BundledCorrectionChangesOnlyRiceAndReducesAllFourTotals()
    {
        var fixture = LoadFixture();
        SampleNutrition.Validate(fixture);
        var before = fixture.Components.ToDictionary(component => component.Id);
        var after = SampleNutrition.Apply(fixture.Components, fixture.Correction).ToDictionary(component => component.Id);

        Assert.Equal(before.Keys.Order(), after.Keys.Order());
        Assert.Equal(7, fixture.Correction.BaseRevision);
        Assert.Equal("rice-1", Assert.Single(fixture.Correction.Operations).ItemId);
        Assert.Equal(1m, before["rice-1"].Quantity);
        Assert.Equal(new Nutrition(200000, 44000, 4000, 400), before["rice-1"].Amount());
        Assert.Equal(0.5m, after["rice-1"].Quantity);
        Assert.Equal("cup_cooked", after["rice-1"].Unit);
        Assert.Equal(new Nutrition(100000, 22000, 2000, 200), after["rice-1"].Amount());
        foreach (var id in new[] { "curry-1", "chutney-1" })
        {
            Assert.Equal(before[id], after[id]);
            Assert.Equal(before[id].Amount(), after[id].Amount());
        }

        var reduction = SampleNutrition.Total(before.Values) - SampleNutrition.Total(after.Values);
        Assert.Equal(new Nutrition(100000, 22000, 2000, 200), reduction);
        Assert.Equal(fixture.ExpectedReduction, reduction);
    }

    [Fact]
    public void FractionalAmountsRoundPerComponentBeforeAdding()
    {
        var amount = new Nutrition(13, 7, 5, 1);
        SampleComponent[] components =
        [
            new("first", "First", 0.5m, "cup", amount),
            new("second", "Second", 0.5m, "cup", amount)
        ];

        Assert.Equal(new Nutrition(14, 8, 6, 2), SampleNutrition.Total(components));
    }

    [Fact]
    public void BundledReductionMustMatchTheCalculatedTotals()
    {
        var fixture = LoadFixture();
        var incorrect = fixture with { ExpectedReduction = fixture.ExpectedReduction with { ProteinMg = 0 } };

        Assert.Throws<InvalidDataException>(() => SampleNutrition.Validate(incorrect));
    }

    [Theory]
    [InlineData("unknown", "cup_cooked")]
    [InlineData("rice-1", "tablespoon")]
    public void CorrectionMustTargetAKnownItemInItsOriginalUnit(string itemId, string unit)
    {
        var fixture = LoadFixture();
        var correction = new SampleCorrection(7, [new SetPortion("setPortion", itemId, 0.5m, unit)]);

        Assert.Throws<InvalidDataException>(() => SampleNutrition.Apply(fixture.Components, correction));
    }

    private static RiceCorrectionFixture LoadFixture() =>
        JsonSerializer.Deserialize<RiceCorrectionFixture>(
            File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "rice-correction.v1.json")),
            new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
}
