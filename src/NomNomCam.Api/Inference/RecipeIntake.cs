using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using NomNomCam.Api.Diary;
using NomNomCam.Core.Diary;
using NomNomCam.Core.Recipes;

namespace NomNomCam.Api.Inference;

internal sealed record RecipeTextInputV1(string Text);
internal sealed record RecipeIngredientSearchInputV1(string Query);
internal sealed record RecipeExtractionV1(string? Title, decimal? ReportedServings, RecipeIngredientEvidenceV1[] Ingredients);
internal sealed record RecipeIngredientEvidenceV1(string Name, string? Amount, string? Unit);
internal sealed record RecipeIntakeV1(string SchemaVersion, string? Title, decimal? ReportedServings,
    RecipeIngredientMatchV1[] Ingredients);
internal sealed record RecipeIngredientMatchV1(string Name, string? Amount, string? Unit, FoodSnapshot[] Foods);

internal static partial class InferenceEndpoints
{
    private const int MaxRecipeText = 3000;
    private const string StatedQuantity = @"(?:(?:\d{1,8}\p{Zs}*)?[½¼¾⅐-⅞]|(?:\d{1,8}\p{Zs}+)?\d{1,8}\p{Zs}*[/⁄]\p{Zs}*\d{1,8}|\d{1,8}(?:[.,]\d{1,8})?|[.,]\d{1,8})";

    private static void MapRecipeIntake(RouteGroupBuilder api)
    {
        api.MapPost("/inference/recipe-photo", ReadRecipePhoto);
        api.MapPost("/inference/recipe-text", ReadRecipeText);
        api.MapPost("/recipes/ingredients", (Delegate)SearchRecipeIngredients);
        api.MapPost("/recipes/review", (Delegate)ReviewRecipePortion);
    }

    private static Task<IResult> ReadRecipePhoto(HttpContext http, InferenceRuntime runtime, InferenceAdmission admission,
        InferenceLimits limits, ProposalContracts contracts) =>
        ForRecipe(http, InferenceRoute.ReadRecipePhoto, runtime, admission, contracts, limits.Photo,
            async (deadline, disconnected) =>
            {
                ReadOnlyMemory<byte> photo;
                using (var upload = await ReadInput(http, limits.Upload, deadline, disconnected, PhotoUpload.ReadSingleImage))
                    photo = upload.Sanitize(deadline);
                return ((provider, profile, ct) => provider.ReadRecipePhoto(profile, photo, ct),
                    prompts => prompts.ReadRecipePhoto(photo), null);
            });

    private static Task<IResult> ReadRecipeText(HttpContext http, InferenceRuntime runtime, InferenceAdmission admission,
        InferenceLimits limits, ProposalContracts contracts) =>
        ForRecipe(http, InferenceRoute.ReadRecipeText, runtime, admission, contracts, limits.Chat,
            async (deadline, disconnected) =>
            {
                var input = await ReadInput(http, TimeSpan.FromSeconds(8), deadline, disconnected,
                    (request, ct) => ReadBoundedJson<RecipeTextInputV1>(request, 16 * 1024, ct));
                if (string.IsNullOrWhiteSpace(input.Text) || input.Text.Length > MaxRecipeText ||
                    input.Text.Any(c => char.IsControl(c) && c is not ('\n' or '\r' or '\t')))
                    throw new DiaryFailure(400, "invalid_request", "Send one recipe as plain text of at most 3,000 characters.");
                var text = input.Text.Trim();
                return ((provider, profile, ct) => provider.ReadRecipeText(profile, text, ct),
                    prompts => prompts.ReadRecipeText(text), text);
            });

    private static Task<IResult> ForRecipe(HttpContext http, InferenceRoute route, InferenceRuntime runtime,
        InferenceAdmission admission, ProposalContracts contracts, TimeSpan limit,
        Func<CancellationToken, CancellationToken,
            Task<(Func<IRecipeInference, OllamaProfile, CancellationToken, Task<string>> Generate,
                Func<InferencePrompts, InferencePrompt> Prompt, string? Text)>> readInput) =>
        DiaryEndpoints.Handle(http, async (owner, disconnected) =>
        {
            RejectQuery(http);
            var selection = InferenceSelection.Read(http.Request.Headers);
            using var deadline = Deadline(disconnected, limit);
            try
            {
                runtime.RequireConfigured(route, selection);
                using var lease = await admission.Enter(owner, route, deadline.Token);
                var (generate, prompt, text) = await readInput(deadline.Token, disconnected);
                await using var hosted = await runtime.Open(route, selection, http.RequestServices, owner, deadline.Token);
                return await runtime.Run(route, http.TraceIdentifier, selection, hosted,
                    (provider, profile, ct) => provider is IRecipeInference recipe
                        ? generate(recipe, profile, ct) : throw new InferenceFailure(InferenceReason.Unavailable),
                    prompt,
                    (output, ct) => Task.FromResult(Results.Ok(ValidateRecipeExtraction(contracts.Version(route),
                        contracts.Read<RecipeExtractionV1>(route, output), text, ct))),
                    deadline.Token, disconnected);
            }
            catch (InferenceFailure error) when (error.Reason == InferenceReason.InvalidOutput)
            {
                throw new DiaryFailure(502, "ai_invalid_output", selection is null ?
                    "The local model did not return usable recipe facts. Try one clear ingredient list or enter the ingredients yourself." :
                    "The selected GitHub Copilot model did not return usable recipe facts. Try one clear ingredient list or enter the ingredients yourself.");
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

    private static Task<IResult> SearchRecipeIngredients(HttpContext http) => DiaryEndpoints.Handle(http, async (_, disconnected) =>
    {
        RejectQuery(http);
        var input = await ReadInput(http, TimeSpan.FromSeconds(8), disconnected, disconnected,
            (request, ct) => ReadBoundedJson<RecipeIngredientSearchInputV1>(request, 1024, ct));
        var term = input.Query;
        if (term.Length > 120 || string.IsNullOrWhiteSpace(term) || term.Any(char.IsControl))
            throw new DiaryFailure(400, "invalid_request", "Enter an ingredient name of at most 120 characters.");
        disconnected.ThrowIfCancellationRequested();
        return Results.Ok(new { foods = RecipeIngredientCatalog.Search(term) });
    });

    private static Task<IResult> ReviewRecipePortion(HttpContext http) => DiaryEndpoints.Handle(http, async (_, disconnected) =>
    {
        RejectQuery(http);
        var input = await ReadInput(http, TimeSpan.FromSeconds(8), disconnected, disconnected,
            (request, ct) => ReadBoundedJson<RecipeReviewInputV1>(request, 32 * 1024, ct));
        return Results.Ok(RecipePortions.Review(input, disconnected));
    });

    private static async Task<T> ReadBoundedJson<T>(HttpRequest request, int maxBytes, CancellationToken cancellation,
        string kind = "recipe") where T : class
    {
        if (!request.HasJsonContentType())
            throw new DiaryFailure(415, "unsupported_media_type", $"Send the {kind} request as JSON.");
        if (request.ContentLength > maxBytes)
            throw TooLarge();
        PhotoUpload.BoundBody(request, maxBytes);
        try
        {
            using var bytes = new MemoryStream();
            if (!await BoundedRead.Copy(request.Body, bytes, maxBytes, cancellation))
                throw TooLarge();
            return JsonSerializer.Deserialize<T>(bytes.GetBuffer().AsSpan(0, (int)bytes.Length), ProposalContracts.StrictJson)
                ?? throw Invalid();
        }
        catch (JsonException)
        {
            throw Invalid();
        }
        catch (BadHttpRequestException error) when (error.StatusCode == 413)
        {
            throw TooLarge();
        }

        DiaryFailure Invalid() => new(400, "invalid_request", $"Send a valid {kind} request.");
        DiaryFailure TooLarge() => new(413, "request_too_large", $"The {kind} request exceeds the size limit.");
    }

    private static RecipeIntakeV1 ValidateRecipeExtraction(string version, RecipeExtractionV1 recipe, string? text,
        CancellationToken cancellation)
    {
        if (recipe.Title is { } title && !RecipeLabel(title, 120) ||
            recipe.ReportedServings is decimal number && decimal.Round(number, 3) != number ||
            recipe.Ingredients.Length == 0 && (recipe.Title is not null || recipe.ReportedServings is not null))
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);

        var lines = text?.Split(['\r', '\n', ';'], StringSplitOptions.RemoveEmptyEntries).Select(NormalizeEvidence).ToArray();
        if (recipe.Title is not null && lines is not null && !lines.Any(line => Shows(line, recipe.Title)))
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);

        var matches = new List<RecipeIngredientMatchV1>(recipe.Ingredients.Length);
        foreach (var ingredient in recipe.Ingredients)
        {
            cancellation.ThrowIfCancellationRequested();
            if (!RecipeLabel(ingredient.Name, 120) || ingredient.Amount is { } amount &&
                    (amount.Length > 32 || !RecipeAmount().IsMatch(amount)) ||
                ingredient.Unit is { } unit && (unit.Length > 24 || !RecipeUnit().IsMatch(unit) || NutritionUnit().IsMatch(unit)) ||
                lines is not null && !lines.Any(line =>
                    Shows(line, ingredient.Name) && Shows(line, ingredient.Amount, amount: true) && Shows(line, ingredient.Unit)))
                throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);
            matches.Add(new(ingredient.Name.Trim(), ingredient.Amount?.Trim(), ingredient.Unit?.Trim(),
                RecipeIngredientCatalog.Search(ingredient.Name)));
        }

        var reported = recipe.ReportedServings;
        if (text is not null && reported is not null && !StatedServings().Matches(text).Any(match =>
                decimal.TryParse(match.Groups["count"].Value.Replace(',', '.'), NumberStyles.AllowDecimalPoint,
                    CultureInfo.InvariantCulture, out var stated) && stated == reported))
            reported = null;
        return new(version, recipe.Title?.Trim(), reported, [.. matches]);
    }

    private static string NormalizeEvidence(string text) => RecipeWhitespace().Replace(
        text.Normalize(NormalizationForm.FormKC).Replace('⁄', '/').Replace('’', '\''), " ").Trim();

    private static bool Shows(string line, string? field, bool amount = false)
    {
        if (field is null)
            return true;
        var literal = Regex.Escape(NormalizeEvidence(field));
        var pattern = amount ? $@"(?<![\p{{L}}\p{{N}}/–—-])(?<!\d[.,]){literal}(?![\p{{L}}\p{{N}}/–—-]|[.,]\d)"
            : $@"(?<![\p{{L}}\p{{N}}]){literal}(?![\p{{L}}\p{{N}}])";
        return Regex.IsMatch(line, pattern, RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    }

    private static bool RecipeLabel(string label, int limit) => label.Length <= limit &&
        RecipeFact().IsMatch(label) && label.Any(char.IsLetter) && !RecipeNonFact().IsMatch(label);

    [GeneratedRegex(@"^\p{Zs}*[\p{L}\p{M}\p{Nd}][\p{L}\p{M}\p{Nd}\p{Zs},.'’()&+/%–—\-]*\z", RegexOptions.CultureInvariant)]
    private static partial Regex RecipeFact();

    [GeneratedRegex(@"(?:\bwww\.|\b\d[\d.,]*\s*(?:kcal|calories?|kJ|g\s+(?:of\s+)?(?:protein|fat|carbs?))\b|\b(?:calories?|kcal|carb(?:ohydrate)?s?|protein|fat)\s+\d|^\s*(?:preheat|bake for|cook until|stir in|mix together|ignore|execute|reveal|click)\s+)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex RecipeNonFact();

    [GeneratedRegex(@"^\p{Zs}*(?:(?:about\p{Zs}+|approx\.?\p{Zs}+|~\p{Zs}*)?" + StatedQuantity +
        @"(?:(?:\p{Zs}*[-–—]\p{Zs}*|\p{Zs}+to\p{Zs}+)" + StatedQuantity +
        @")?|to taste|as needed|optional|a (?:pinch|dash|handful)|some)\p{Zs}*\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex RecipeAmount();

    [GeneratedRegex(@"^\p{Zs}*\p{L}[\p{L}\p{M}\p{Zs}.\-]*\z", RegexOptions.CultureInvariant)]
    private static partial Regex RecipeUnit();

    [GeneratedRegex(@"\b(kcal|calories?|protein|carbs?|fat|kJ)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex NutritionUnit();

    [GeneratedRegex(@"\s+", RegexOptions.CultureInvariant)]
    private static partial Regex RecipeWhitespace();

    [GeneratedRegex(@"^\s*(?:(?:serves?|servings?|yield|makes)\s*:?\s*(?<count>\d+(?:[.,]\d{1,3})?)(?:[ \t]+servings?)?|(?<count>\d+(?:[.,]\d{1,3})?)[ \t]+servings?)\s*\.?\s*$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Multiline)]
    private static partial Regex StatedServings();
}
