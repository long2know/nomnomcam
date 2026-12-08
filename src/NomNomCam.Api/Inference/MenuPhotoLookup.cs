using System.Text;
using System.Text.RegularExpressions;
using NomNomCam.Api.Diary;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record MenuExtractionV1(string Name, string Description);
internal sealed record MenuPhotoLookupV1(string SchemaVersion, MenuExtractionV1? Item, FoodSnapshot[] Foods);

internal static partial class InferenceEndpoints
{
    private static Task<IResult> ReadMenuPhoto(HttpContext http, InferenceRuntime runtime, InferenceAdmission admission,
        InferenceLimits limits, ProposalContracts contracts) => DiaryEndpoints.Handle(http, async (owner, disconnected) =>
    {
        const InferenceRoute route = InferenceRoute.ReadMenuPhoto;
        RejectQuery(http);
        using var deadline = Deadline(disconnected, limits.Photo);
        try
        {
            runtime.RequireConfigured(route);
            using var lease = await admission.Enter(owner, route, deadline.Token);
            ReadOnlyMemory<byte> photo;
            using (var upload = await ReadInput(http, limits.Upload, deadline.Token, disconnected, PhotoUpload.ReadMenuImage))
                photo = upload.Sanitize(deadline.Token);
            return await runtime.Run(route, http.TraceIdentifier,
                (provider, profile, ct) => provider.ReadMenuPhoto(profile, photo, ct),
                (output, _) => Task.FromResult(Results.Ok(Lookup(contracts.Version(route),
                    contracts.Read<MenuExtractionV1>(route, output)))),
                deadline.Token, disconnected);
        }
        catch (InferenceFailure error) when (error.Reason == InferenceReason.InvalidOutput)
        {
            throw new DiaryFailure(502, "ai_invalid_output",
                "The local model did not return usable menu text. Try a clear photo of one item, or search for the food by name.");
        }
        catch (InferenceFailure error)
        {
            throw Problem(http, error.Reason);
        }
        catch (OperationCanceledException) when (!disconnected.IsCancellationRequested)
        {
            throw Problem(http, InferenceReason.Timeout);
        }
    });

    private static MenuPhotoLookupV1 Lookup(string version, MenuExtractionV1 extracted)
    {
        if (extracted is { Name: "", Description: "" })
            return new(version, null, []);

        var (name, description) = extracted;
        if (name.Length > 120 || description.Length > 240 || !name.EnumerateRunes().Any(Rune.IsLetter) ||
            !MenuText(name) || !MenuText(description))
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);

        name = name.Trim();
        return new(version, new(name, description.Trim()), FoodCatalog.Search(name, 6));
    }

    private static bool MenuText(string text) => !text.Any(c => char.IsControl(c) || c is '<' or '>' or '\u2028' or '\u2029') &&
        !NumericClaim().IsMatch(text);

    [GeneratedRegex(@"(?:\p{N}\s*(?:kcal|cal(?:ories)?|kJ|g|mg|kg|grams?|ounces?|oz|lbs?|ml|cups?|tbsp|tsp|portions?|servings?)\b|\b(?:calories|kcal|serves|servings?|portion(?: size)?)\s*[:=]?\s*\p{N})",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex NumericClaim();
}
