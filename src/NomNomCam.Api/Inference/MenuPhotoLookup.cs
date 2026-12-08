using System.Text;
using System.Text.RegularExpressions;
using NomNomCam.Api.Diary;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record MenuExtractionV1(string Name, string Description);
internal sealed record MenuPhotoLookupV1(string SchemaVersion, MenuExtractionV1? Item, FoodSnapshot[] Foods);

internal static partial class InferenceEndpoints
{
    private const string MenuWeightUnit = "kg|grams?|g|ounces?|oz|pounds?|lbs?";

    private static Task<IResult> ReadMenuPhoto(HttpContext http, InferenceRuntime runtime, InferenceAdmission admission,
        InferenceLimits limits, ProposalContracts contracts) => DiaryEndpoints.Handle(http, async (owner, disconnected) =>
    {
        const InferenceRoute route = InferenceRoute.ReadMenuPhoto;
        RejectQuery(http);
        var selection = InferenceSelection.Read(http.Request.Headers);
        using var deadline = Deadline(disconnected, limits.Photo);
        try
        {
            runtime.RequireConfigured(route, selection, owner);
            using var lease = await admission.Enter(owner, route, deadline.Token);
            await using var hosted = await runtime.Open(route, selection, http.RequestServices, owner, deadline.Token);
            ReadOnlyMemory<byte> photo;
            using (var upload = await ReadInput(http, limits.Upload, deadline.Token, disconnected, PhotoUpload.ReadSingleImage))
                photo = upload.Sanitize(deadline.Token);
            return await runtime.Run(route, http.TraceIdentifier, selection, hosted,
                (provider, profile, ct) => provider.ReadMenuPhoto(profile, photo, ct),
                prompts => prompts.ReadMenuPhoto(photo),
                (output, _) => Task.FromResult(Results.Ok(Lookup(contracts.Version(route),
                    contracts.Read<MenuExtractionV1>(route, output)))),
                deadline.Token, disconnected);
        }
        catch (InferenceFailure error) when (error.Reason == InferenceReason.InvalidOutput)
        {
            throw new DiaryFailure(502, "ai_invalid_output", selection is null ?
                "The local model did not return usable menu text. Try a clear photo of one item, or search for the food by name." :
                "The selected GitHub Copilot model did not return usable menu text. Try a clear photo of one item, or search for the food by name.");
        }
        catch (InferenceFailure error)
        {
            throw Problem(http, error.Reason, hosted: selection is not null);
        }
        catch (OperationCanceledException) when (!disconnected.IsCancellationRequested)
        {
            throw Problem(http, InferenceReason.Timeout, hosted: selection is not null);
        }
    });

    private static MenuPhotoLookupV1 Lookup(string version, MenuExtractionV1 extracted)
    {
        if (extracted is { Name: "", Description: "" })
            return new(version, null, []);

        var (printedName, description) = extracted;
        var name = LeadingMenuWeight().Replace(printedName, "", 1);
        if (printedName.Length > 120 || description.Length > 240 || !name.EnumerateRunes().Any(Rune.IsLetter) ||
            !MenuText(name) || !MenuText(description))
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);

        name = name.Trim();
        return new(version, new(name, description.Trim()), FoodReferenceSearch.Search(name, 6).Select(hit => hit.Food).ToArray());
    }

    private static bool MenuText(string text) => !text.Any(c => char.IsControl(c) || c is '<' or '>' or '\u2028' or '\u2029') &&
        !NumericClaim().IsMatch(text);

    [GeneratedRegex(@"\A\p{Zs}*\p{Nd}+(?:[.,]\p{Nd}+)?\p{Zs}*(?:[-\u2010\u2011]\p{Zs}*)?(?:" + MenuWeightUnit + @")\.?\p{Zs}+",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex LeadingMenuWeight();

    [GeneratedRegex(@"(?:\p{N}\s*(?:[-\u2010\u2011]\s*)?(?:kcal|cal(?:ories)?|kJ|mg|ml|cups?|tbsp|tsp|portions?|servings?|" + MenuWeightUnit +
        @")\b|\b(?:calories|kcal|serves|servings?|portion(?: size)?)\s*[:=]?\s*\p{N})",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex NumericClaim();
}
