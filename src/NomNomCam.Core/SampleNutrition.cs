namespace NomNomCam.Core;

public readonly record struct Nutrition(long KcalMilli, long CarbsMg, long ProteinMg, long FatMg)
{
    public Nutrition Scale(decimal quantity) =>
        new(Scale(KcalMilli, quantity), Scale(CarbsMg, quantity),
            Scale(ProteinMg, quantity), Scale(FatMg, quantity));

    public static Nutrition operator +(Nutrition left, Nutrition right) =>
        new(checked(left.KcalMilli + right.KcalMilli), checked(left.CarbsMg + right.CarbsMg),
            checked(left.ProteinMg + right.ProteinMg), checked(left.FatMg + right.FatMg));

    public static Nutrition operator -(Nutrition left, Nutrition right) =>
        new(checked(left.KcalMilli - right.KcalMilli), checked(left.CarbsMg - right.CarbsMg),
            checked(left.ProteinMg - right.ProteinMg), checked(left.FatMg - right.FatMg));

    internal bool IsNonNegative() => KcalMilli >= 0 && CarbsMg >= 0 && ProteinMg >= 0 && FatMg >= 0;

    private static long Scale(long value, decimal quantity) =>
        (long)decimal.Round(value * quantity, 0, MidpointRounding.AwayFromZero);
}

public sealed record SampleComponent(string Id, string Name, decimal Quantity, string Unit, Nutrition PerUnit)
{
    public Nutrition Amount() => PerUnit.Scale(Quantity);
}

public sealed record SetPortion(string Kind, string ItemId, decimal Quantity, string Unit);

public sealed record SampleCorrection(int BaseRevision, IReadOnlyList<SetPortion> Operations);

public sealed record RiceCorrectionFixture(
    string Title,
    IReadOnlyList<SampleComponent> Components,
    SampleCorrection Correction,
    Nutrition ExpectedReduction);

public static class SampleNutrition
{
    public static Nutrition Total(IEnumerable<SampleComponent> components)
    {
        Nutrition total = default;
        foreach (var component in components)
        {
            total += component.Amount();
        }
        return total;
    }

    public static SampleComponent[] Apply(
        IReadOnlyList<SampleComponent> components, SampleCorrection correction)
    {
        var byId = components.ToDictionary(component => component.Id, StringComparer.Ordinal);
        foreach (var operation in correction.Operations)
        {
            if (operation is null || operation.Kind != "setPortion" || operation.Quantity <= 0 ||
                string.IsNullOrWhiteSpace(operation.ItemId) ||
                !byId.TryGetValue(operation.ItemId, out var component) || operation.Unit != component.Unit)
            {
                throw new InvalidDataException("Sample corrections must change the portion of a known item in its original unit.");
            }

            byId[component.Id] = component with { Quantity = operation.Quantity };
        }

        return components.Select(component => byId[component.Id]).ToArray();
    }

    public static void Validate(RiceCorrectionFixture fixture)
    {
        if (string.IsNullOrWhiteSpace(fixture.Title) || fixture.Components.Count == 0 ||
            fixture.Components.Any(component => component is null || string.IsNullOrWhiteSpace(component.Id) ||
                string.IsNullOrWhiteSpace(component.Name) || string.IsNullOrWhiteSpace(component.Unit) ||
                component.Quantity <= 0 || !component.PerUnit.IsNonNegative()) ||
            fixture.Correction.BaseRevision < 1 || fixture.Correction.Operations.Count == 0 ||
            !fixture.ExpectedReduction.IsNonNegative())
        {
            throw new InvalidDataException("The bundled sample contains invalid meal or correction data.");
        }

        if (Total(fixture.Components) - Total(Apply(fixture.Components, fixture.Correction)) != fixture.ExpectedReduction)
        {
            throw new InvalidDataException("The bundled sample does not produce its expected nutrition reduction.");
        }
    }
}
