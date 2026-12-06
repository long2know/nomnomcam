using Microsoft.AspNetCore.WebUtilities;

namespace NomNomCam.Api;

internal static class ApiProblems
{
    internal static bool IsApi(PathString path) => path.StartsWithSegments("/api", StringComparison.OrdinalIgnoreCase);

    internal static IResult Create(HttpContext context, int status, string? code = null) =>
        Results.Json(
            new ApiProblemV1("about:blank", ReasonPhrases.GetReasonPhrase(status), status, code ?? StatusCode(status),
                context.TraceIdentifier),
            statusCode: status,
            contentType: "application/problem+json");

    internal static Task WriteAsync(HttpContext context) => Create(context, context.Response.StatusCode).ExecuteAsync(context);

    private static string StatusCode(int status) => status switch
    {
        StatusCodes.Status400BadRequest => "invalid_request",
        StatusCodes.Status401Unauthorized => "authentication_required",
        StatusCodes.Status403Forbidden => "forbidden",
        StatusCodes.Status404NotFound => "not_found",
        StatusCodes.Status405MethodNotAllowed => "method_not_allowed",
        StatusCodes.Status413PayloadTooLarge => "request_too_large",
        StatusCodes.Status415UnsupportedMediaType => "unsupported_media_type",
        StatusCodes.Status429TooManyRequests => "rate_limited",
        StatusCodes.Status503ServiceUnavailable => "storage_unavailable",
        _ => "internal_error"
    };

    private sealed record ApiProblemV1(string Type, string Title, int Status, string Code, string RequestId);
}
