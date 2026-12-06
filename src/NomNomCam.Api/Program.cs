using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.WebUtilities;
using NomNomCam.Api;
using NomNomCam.Core;

if (args is ["--health-probe"])
{
    var baseUrl = WebBundle.NormalizeBaseUrl(Environment.GetEnvironmentVariable("BASE_URL"));
    var prefix = baseUrl == "/" ? "" : baseUrl;
    using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false })
        { Timeout = TimeSpan.FromSeconds(2) };
    try
    {
        using var ready = await client.GetAsync($"http://127.0.0.1:8080{prefix}/health/ready");
        if (!ready.IsSuccessStatusCode) return 1;
        using var health = JsonDocument.Parse(await ready.Content.ReadAsStringAsync());
        return health.RootElement.TryGetProperty("status", out var state) && state.GetString() == "ready" ? 0 : 1;
    }
    catch (Exception exception) when (exception is HttpRequestException or OperationCanceledException or JsonException)
    {
        Console.Error.WriteLine("NomNomCam readiness probe could not reach the local service.");
        return 1;
    }
}

var builder = WebApplication.CreateBuilder(args);
var web = WebBundle.Load(
    Path.Combine(builder.Environment.ContentRootPath, "wwwroot"), builder.Configuration["BASE_URL"]);
var contractsDirectory = Path.Combine(builder.Environment.ContentRootPath, "contracts");
var fixture = JsonSerializer.Deserialize<RiceCorrectionFixture>(
    File.ReadAllText(Path.Combine(contractsDirectory, "rice-correction.v1.json")),
    new JsonSerializerOptions(JsonSerializerDefaults.Web)
    {
        NumberHandling = JsonNumberHandling.Strict,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    }) ?? throw new InvalidDataException("The bundled sample must be an object.");
SampleNutrition.Validate(fixture);

var openApi = File.ReadAllBytes(Path.Combine(contractsDirectory, "openapi.v1.json"));
JsonDocument.Parse(openApi).Dispose();
var app = builder.Build();

app.Use(async (context, next) =>
{
    context.Response.OnStarting(() =>
    {
        context.Response.Headers["X-Request-ID"] = context.TraceIdentifier;
        return Task.CompletedTask;
    });

    if (web.BasePath.Length > 0)
    {
        if (!context.Request.Path.StartsWithSegments(web.BasePath, StringComparison.Ordinal, out var remainder))
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        context.Request.PathBase = web.BasePath;
        context.Request.Path = remainder.HasValue ? remainder : new PathString("/");
    }

    await next(context);
});

app.UseExceptionHandler(branch => branch.Run(context =>
    IsApi(context.Request.Path) ? WriteApiProblem(context) : Task.CompletedTask));
app.UseStatusCodePages(page =>
    IsApi(page.HttpContext.Request.Path) ? WriteApiProblem(page.HttpContext) : Task.CompletedTask);
app.UseWhen(context => !IsApi(context.Request.Path), branch => branch.UseStaticFiles());
app.UseRouting();

app.MapGet("/health/live", () => Results.Json(new { status = "live" }));
app.MapGet("/health/ready", () => Results.Json(new { status = "ready" }));
app.MapGet("/api/v1/sample", () => Results.Json(fixture));
app.MapGet("/api/v1/openapi.json", () => Results.Bytes(openApi, "application/json"));

foreach (var route in new[] { "/", "/history", "/add-meal", "/sample" })
{
    app.MapMethods(route, [HttpMethods.Get, HttpMethods.Head], () => Results.File(web.IndexFile, "text/html; charset=utf-8"));
}

await app.RunAsync();
return 0;

static bool IsApi(PathString path) => path.StartsWithSegments("/api", StringComparison.OrdinalIgnoreCase);

static Task WriteApiProblem(HttpContext context)
{
    var status = context.Response.StatusCode;
    var code = status switch
    {
        StatusCodes.Status404NotFound => "not_found",
        StatusCodes.Status405MethodNotAllowed => "method_not_allowed",
        _ => "internal_error"
    };
    return Results.Json(
        new ApiProblemV1("about:blank", ReasonPhrases.GetReasonPhrase(status), status, code, context.TraceIdentifier),
        statusCode: status,
        contentType: "application/problem+json").ExecuteAsync(context);
}

internal sealed record ApiProblemV1(string Type, string Title, int Status, string Code, string RequestId);
