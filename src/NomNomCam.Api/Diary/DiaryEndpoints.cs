using System.Globalization;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Diary;

public static class DiaryEndpoints
{
    internal const int MaxBodyBytes = 256 * 1024;
    private static readonly JsonSerializerOptions InputJson = new(JsonSerializerDefaults.Web)
    {
        NumberHandling = JsonNumberHandling.Strict,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };

    public static RouteGroupBuilder MapDiaryEndpoints(this IEndpointRouteBuilder app)
    {
        var diary = app.MapGroup("/api/v1").RequireAuthorization();
        diary.MapGet("/foods", (Delegate)((HttpContext http) => Search(http, references: false)));
        diary.MapGet("/foods/references", (Delegate)((HttpContext http) => Search(http, references: true)));
        diary.MapGet("/foods/barcode", (Delegate)Barcode);
        diary.MapPost("/restaurants/lookup", (Delegate)LookupRestaurant);
        diary.MapGet("/drafts", ListDrafts);
        diary.MapPost("/drafts", CreateDraft);
        diary.MapGet("/drafts/{draftId}", GetDraft);
        diary.MapPatch("/drafts/{draftId}", UpdateDraft);
        diary.MapDelete("/drafts/{draftId}", DiscardDraft);
        diary.MapPost("/drafts/{draftId}/confirm", ConfirmDraft);
        diary.MapGet("/diary", GetDiary);
        diary.MapGet("/meals", GetHistory);
        diary.MapPost("/meals/photo-matches", MatchMealPhoto);
        diary.MapGet("/meals/{mealId}", GetMeal);
        diary.MapGet("/meals/{mealId}/photo", GetMealPhoto);
        diary.MapPut("/meals/{mealId}/photo", PutMealPhoto);
        diary.MapDelete("/meals/{mealId}/photo", DeleteMealPhoto);
        diary.MapGet("/meals/{mealId}/similar", GetSimilarMeals);
        diary.MapPost("/meals/{mealId}/edit-draft", OpenCorrection);
        diary.MapPost("/meals/{mealId}/repeat-draft", OpenRepeat);
        diary.MapDelete("/meals/{mealId}", DeleteMeal);
        return diary;
    }

    private static Task<IResult> Search(HttpContext http, bool references) => Handle(http, (_, _) =>
    {
        OnlyQuery(http, "query", "limit");
        var query = Query(http, "query") ?? "";
        if (query.Length > 120)
        {
            throw new DiaryFailure(400, "invalid_request", "query must not exceed 120 characters.");
        }

        var limit = Limit(http, 30);
        return Task.FromResult(references
            ? Results.Ok(new { matches = FoodReferenceSearch.Search(query, limit) })
            : Results.Ok(new { foods = FoodCatalog.Search(query, limit) }));
    });

    private static Task<IResult> Barcode(HttpContext http) => Handle(http, (_, _) =>
    {
        OnlyQuery(http, "code");
        if (!Gtin.TryNormalize(Query(http, "code"), out var gtin))
            throw new DiaryFailure(400, "invalid_barcode", "Supply a GTIN-8, UPC-A, EAN-13, or GTIN-14 with a valid check digit.");

        return Task.FromResult(Results.Ok(new { gtin, match = BrandedFoodCatalog.FindByGtin(gtin) }));
    });

    private const string StateCode = "AL|AK|AZ|AR|CA|CO|CT|DC|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|" +
        "MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY";

    private static Task<IResult> LookupRestaurant(HttpContext http) => Handle(http, async (_, ct) =>
    {
        OnlyQuery(http);
        var input = await ReadBody<RestaurantLookupInput>(http, ct, maxBodyBytes: 4096);
        var restaurant = input.Restaurant;
        var dish = input.Dish;
        const RegexOptions options = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;
        if (input.Query is { Length: > 0 and <= 246 } query && restaurant is null && dish is null &&
            !query.Any(char.IsControl) &&
            Regex.Split(query.Trim(), @"\s+from\s+", options) is [var dishPart, var restaurantPart])
        {
            // Only a trailing city and state qualify. “In-N-Out” and embedded “in” belong to the chain.
            var located = Regex.Match(restaurantPart,
                @"\A(.+)\s+in\s+(\p{L}[\p{L}\p{M}.'’ -]*(?:,\s*|\s+)(?:" + StateCode + @"))\.?\z", options);
            if (located.Groups[2].Length > 120) throw InvalidRestaurantLookup();
            restaurant = located.Success ? located.Groups[1].Value.TrimEnd() : restaurantPart;
            dish = Regex.Replace(dishPart, @"\A(?:I|we)\s+(?:had|ate|ordered)\s+(?:(?:the|an?)\s+)?", "", options);
        }
        else if (input.Query is not null)
        {
            throw InvalidRestaurantLookup();
        }
        if (!ValidRestaurantText(restaurant) || !ValidRestaurantText(dish))
            throw InvalidRestaurantLookup();

        return Results.Ok(RestaurantCatalog.Search(restaurant!, dish!));
    });

    private static bool ValidRestaurantText(string? value) =>
        value is { Length: > 0 and <= 120 } && !value.Any(char.IsControl) && value.Any(char.IsLetterOrDigit);

    private static DiaryFailure InvalidRestaurantLookup() => new(400, "invalid_request",
        "Enter a restaurant and dish (up to 120 characters each), or write “dish from restaurant”.");

    private static Task<IResult> ListDrafts(HttpContext http, DiaryStore store) => Handle(http, async (owner, ct) =>
    {
        OnlyQuery(http, "cursor", "limit");
        var cursor = DraftPosition.Decode(Query(http, "cursor"), owner);
        return Results.Ok(await store.ListDraftsAsync(owner, cursor, Limit(http, 50), ct));
    });

    private static Task<IResult> CreateDraft(HttpContext http, DiaryStore store) => Handle(http, async (owner, ct) =>
    {
        var (zoneId, _) = AccountZone(http);
        var input = await ReadBody<DiaryDocumentInput>(http, ct);
        return CreatedDraft(http, await store.CreateDraftAsync(owner, input, zoneId, ct));
    });

    private static Task<IResult> GetDraft(HttpContext http, string draftId, DiaryStore store) => Handle(http,
        async (owner, ct) => Results.Ok(await store.GetDraftAsync(owner, ResourceId(draftId), ct)));

    private static Task<IResult> UpdateDraft(HttpContext http, string draftId, DiaryStore store) => Handle(http,
        async (owner, ct) =>
        {
            var input = await ReadBody<UpdateDraftInput>(http, ct);
            var id = ResourceId(draftId);
            var revision = Positive(input.ExpectedRevision, "expectedRevision");
            Func<DiaryDocument, DiaryDocument>? accept = input.ProposalToken is { } token
                ? prior => (http.RequestServices.GetService<ProposalProof>() ?? throw ProposalProof.Invalid())
                    .Apply(token, owner, id, revision, input.Document, prior)
                : null;
            return Results.Ok(await store.UpdateDraftAsync(owner, id, revision, input.Document, ct, accept));
        });

    private static Task<IResult> DiscardDraft(HttpContext http, string draftId, DiaryStore store) => Handle(http,
        async (owner, ct) =>
        {
            await store.DiscardDraftAsync(owner, ResourceId(draftId), IntegerQuery(http, "expectedRevision"), ct);
            return Results.NoContent();
        });

    private static Task<IResult> ConfirmDraft(HttpContext http, string draftId, DiaryStore store, PhotoMatchIndex matches) => Handle(http,
        async (owner, ct) =>
        {
            var header = http.Request.Headers["Idempotency-Key"];
            if (header.Count != 1 || header[0] is not { Length: > 0 and <= 128 } key ||
                key.Any(character => !char.IsAsciiLetterOrDigit(character) && character is not ('.' or '-' or '_' or ':')))
            {
                throw new DiaryFailure(400, "invalid_idempotency_key",
                    "Supply a single Idempotency-Key with 1–128 ASCII letters, digits, or .-_: characters.");
            }

            if (http.Request.HasFormContentType)
            {
                var id = ResourceId(draftId);
                var (revision, jpeg) = await ReadKeptPhotoAsync(http.Request, withRevision: true, ct);
                var photo = await matches.PrepareKeptPhotoAsync(jpeg, ct);
                return Results.Ok(await store.ConfirmAsync(owner, id, revision, key, ct, photo));
            }

            var input = await ReadBody<ConfirmDraftInput>(http, ct);
            return Results.Ok(await store.ConfirmAsync(owner, ResourceId(draftId),
                Positive(input.ExpectedRevision, "expectedRevision"), key, ct));
        });

    private static Task<IResult> GetDiary(HttpContext http, DiaryStore store) => Handle(http, async (owner, ct) =>
    {
        OnlyQuery(http, "date", "limit");
        var (zoneId, zone) = AccountZone(http);
        return Results.Ok(await store.DayAsync(owner, DateQuery(http, "date"), zoneId, zone, Limit(http, 50), ct));
    });

    private static Task<IResult> GetHistory(HttpContext http, DiaryStore store) => Handle(http, async (owner, ct) =>
    {
        OnlyQuery(http, "from", "to", "query", "cursor", "limit");
        var range = new DiaryDateRange(DateQuery(http, "from"), DateQuery(http, "to"));
        if (range.From > range.To)
        {
            throw new DiaryFailure(400, "invalid_request", "from must not be after to.");
        }

        var query = SavedDishQuery.Parse(Query(http, "query"), owner);
        var cursor = HistoryPosition.Decode(Query(http, "cursor"), range, query?.CursorScope);
        return Results.Ok(await store.HistoryAsync(owner, range, query, cursor, Limit(http, 50), ct));
    });

    private static Task<IResult> GetMeal(HttpContext http, string mealId, DiaryStore store) => Handle(http,
        async (owner, ct) => Results.Ok(await store.GetMealAsync(owner, ResourceId(mealId), ct)));

    private static Task<IResult> GetMealPhoto(HttpContext http, string mealId, DiaryStore store) => Handle(http,
        async (owner, ct) =>
        {
            var jpeg = await store.GetPhotoAsync(owner, ResourceId(mealId), ct);
            http.Response.Headers.XContentTypeOptions = "nosniff";
            return Results.Bytes(jpeg, "image/jpeg");
        });

    private static Task<IResult> PutMealPhoto(HttpContext http, string mealId, DiaryStore store, PhotoMatchIndex matches) => Handle(http,
        async (owner, ct) =>
        {
            var id = ResourceId(mealId);
            await store.RequireMealAsync(owner, id, ct);
            OnlyQuery(http);
            var (_, jpeg) = await ReadKeptPhotoAsync(http.Request, withRevision: false, ct);
            var photo = await matches.PrepareKeptPhotoAsync(jpeg, ct);
            // Recheck the meal under the same writer lock as attachment; it may have been deleted during upload.
            await store.PutPhotoAsync(owner, id, photo, ct);
            return Results.NoContent();
        });

    private static Task<IResult> DeleteMealPhoto(HttpContext http, string mealId, DiaryStore store) => Handle(http,
        async (owner, ct) =>
        {
            await store.DeletePhotoAsync(owner, ResourceId(mealId), ct);
            return Results.NoContent();
        });

    private static Task<IResult> MatchMealPhoto(HttpContext http, PhotoMatchIndex matches) => Handle(http,
        async (owner, ct) =>
        {
            OnlyQuery(http);
            var (_, jpeg) = await ReadKeptPhotoAsync(http.Request, withRevision: false, ct);
            return Results.Ok(new { candidates = await matches.FindAsync(owner, jpeg, ct) });
        });

    private static async Task<(int Revision, byte[] Jpeg)> ReadKeptPhotoAsync(HttpRequest request, bool withRevision,
        CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            using var upload = await (withRevision
                ? PhotoUpload.Read(request, deadline.Token) : PhotoUpload.ReadSingleImage(request, deadline.Token));
            return (withRevision ? upload.BaseRevision : 0, upload.Sanitize(deadline.Token, MealPhotoRow.MaxJpegBytes));
        }
        catch (BadHttpRequestException error) when (error.StatusCode == 408)
        {
            throw SlowPhotoUpload();
        }
        catch (Exception error) when (!ct.IsCancellationRequested && deadline.IsCancellationRequested &&
            error is OperationCanceledException or IOException)
        {
            throw SlowPhotoUpload();
        }
    }

    private static DiaryFailure SlowPhotoUpload() => new(408, "photo_upload_timeout", "Sending or processing the photo took too long.");

    private static Task<IResult> GetSimilarMeals(HttpContext http, string mealId, DiaryStore store) => Handle(http,
        async (owner, ct) =>
        {
            OnlyQuery(http);
            var meals = await store.SimilarAsync(owner, ResourceId(mealId), ct);
            return Results.Ok(new { meals });
        });

    private static Task<IResult> OpenCorrection(HttpContext http, string mealId, DiaryStore store) => Handle(http,
        async (owner, ct) =>
        {
            var input = await ReadBody<CorrectionInput>(http, ct);
            return CreatedDraft(http, await store.OpenCorrectionAsync(owner, ResourceId(mealId),
                Positive(input.ExpectedVersion, "expectedVersion"), ct));
        });

    private static Task<IResult> OpenRepeat(HttpContext http, string mealId, DiaryStore store) => Handle(http,
        async (owner, ct) =>
        {
            var (zoneId, zone) = AccountZone(http);
            var input = await ReadBody<RepeatInput>(http, ct);
            return CreatedDraft(http, await store.OpenRepeatAsync(owner, ResourceId(mealId),
                Positive(input.ExpectedVersion, "expectedVersion"), zoneId, zone, ct));
        });

    private static Task<IResult> DeleteMeal(HttpContext http, string mealId, DiaryStore store) => Handle(http,
        async (owner, ct) =>
        {
            await store.DeleteMealAsync(owner, ResourceId(mealId), IntegerQuery(http, "expectedVersion"), ct);
            return Results.NoContent();
        });

    internal static async Task<IResult> Handle(HttpContext http, Func<string, CancellationToken, Task<IResult>> action)
    {
        http.Response.Headers.CacheControl = "private, no-store";
        var owner = http.User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (http.User.Identity?.IsAuthenticated != true || !Guid.TryParseExact(owner, "D", out var account) ||
            owner != account.ToString("D"))
        {
            return Problem(http, new DiaryFailure(401, "authentication_required"));
        }

        try
        {
            return await action(owner, http.RequestAborted);
        }
        catch (DiaryFailure error)
        {
            return Problem(http, error);
        }
        catch (DiaryValidationException error)
        {
            return Problem(http, new DiaryFailure(422, "invalid_diary", error.Message));
        }
        catch (Exception error) when (error is SqliteException { SqliteErrorCode: 5 or 6 } ||
            error is DbUpdateException { InnerException: SqliteException { SqliteErrorCode: 5 or 6 } })
        {
            http.Response.Headers.RetryAfter = "1";
            return Problem(http, new DiaryFailure(503, "diary_busy"));
        }
    }

    private static IResult Problem(HttpContext http, DiaryFailure error) =>
        Results.Problem(type: error.ProblemType ?? "about:blank", title: ReasonPhrases.GetReasonPhrase(error.Status),
            statusCode: error.Status, detail: error.Detail, extensions: new Dictionary<string, object?>
            {
                ["code"] = error.Code,
                ["requestId"] = http.TraceIdentifier
            });

    private static IResult CreatedDraft(HttpContext http, Draft draft) =>
        Results.Created($"{http.Request.PathBase}/api/v1/drafts/{draft.DraftId}", draft);

    private static (string Id, TimeZoneInfo Zone) AccountZone(HttpContext http)
    {
        var zoneId = http.User.FindFirstValue(IdentityClaims.TimeZone);
        return DiaryCalendar.TryFindZone(zoneId, out var zone)
            ? (zoneId!, zone)
            : throw new DiaryFailure(401, "authentication_required");
    }

    internal static string ResourceId(string id) => Guid.TryParseExact(id, "D", out var parsed)
        ? parsed.ToString("D") : throw DiaryFailure.NotFound();

    private static int Limit(HttpContext http, int max)
    {
        var limit = IntegerQuery(http, "limit", 20);
        return limit <= max ? limit : throw new DiaryFailure(400, "invalid_request", $"limit must not exceed {max}.");
    }

    private static string? Query(HttpContext http, string name)
    {
        if (!http.Request.Query.TryGetValue(name, out var values))
        {
            return null;
        }

        return values.Count == 1 ? values[0] :
            throw new DiaryFailure(400, "invalid_request", $"Supply only one {name} parameter.");
    }

    private static void OnlyQuery(HttpContext http, params string[] names)
    {
        if (http.Request.Query.Keys.Any(key => !names.Contains(key, StringComparer.OrdinalIgnoreCase)))
        {
            throw new DiaryFailure(400, "invalid_request", "Unsupported query parameter.");
        }
    }

    private static DateOnly? DateQuery(HttpContext http, string name)
    {
        var value = Query(http, name);
        return value is null ? null : DateOnly.TryParseExact(value, "yyyy-MM-dd", CultureInfo.InvariantCulture,
            DateTimeStyles.None, out var date) ? date : throw new DiaryFailure(400, "invalid_request", $"{name} must be YYYY-MM-DD.");
    }

    private static int IntegerQuery(HttpContext http, string name, int? defaultValue = null)
    {
        var value = Query(http, name);
        return value is null && defaultValue.HasValue
            ? defaultValue.Value
            : Positive(int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var number) ? number : 0,
                name);
    }

    private static int Positive(int value, string name) =>
        value > 0 ? value : throw new DiaryFailure(400, "invalid_request", $"{name} must be a positive integer.");

    private static async Task<T> ReadBody<T>(HttpContext http, CancellationToken ct, int maxBodyBytes = MaxBodyBytes) where T : class
    {
        if (!http.Request.HasJsonContentType())
        {
            throw new DiaryFailure(415, "unsupported_media_type");
        }

        if (http.Request.ContentLength > maxBodyBytes)
        {
            throw new DiaryFailure(413, "request_too_large");
        }

        var size = http.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (size is { IsReadOnly: false } && (size.MaxRequestBodySize is null || size.MaxRequestBodySize > maxBodyBytes))
        {
            size.MaxRequestBodySize = maxBodyBytes;
        }

        try
        {
            return await http.Request.ReadFromJsonAsync<T>(InputJson, ct) ??
                throw new DiaryFailure(400, "invalid_request");
        }
        catch (JsonException)
        {
            throw new DiaryFailure(400, "invalid_request", "The JSON body does not match the request schema.");
        }
        catch (BadHttpRequestException error) when (error.StatusCode == 413)
        {
            throw new DiaryFailure(413, "request_too_large");
        }
    }

    private sealed record RestaurantLookupInput(string? Restaurant = null, string? Dish = null, string? Query = null);
    private sealed record UpdateDraftInput(int ExpectedRevision, DiaryDocumentInput Document, string? ProposalToken = null);
    private sealed record ConfirmDraftInput(int ExpectedRevision);
    private sealed record CorrectionInput(int ExpectedVersion);
    private sealed record RepeatInput(int ExpectedVersion);
}
