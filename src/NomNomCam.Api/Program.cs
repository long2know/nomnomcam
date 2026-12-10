using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Data.Sqlite;
using NomNomCam.Api;
using NomNomCam.Api.Diary;
using NomNomCam.Api.FoodResearch;
using NomNomCam.Api.Identity;
using NomNomCam.Api.Inference;
using NomNomCam.Api.Storage;
using NomNomCam.Core;
using NomNomCam.Core.Diary;

if (args is ["--photo-encoder-probe"])
    return await PhotoEncoderProbe.RunAsync();

if (args is ["--copilot-runtime-probe"])
    return await CopilotRuntimeProbe.RunAsync();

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

if (args.Any(DeletionMaintenance.IsModeArgument))
    return await DeletionMaintenance.RunAsync(args);

var builder = WebApplication.CreateBuilder(args);
builder.Logging.AddFilter("Microsoft.AspNetCore.Hosting.Diagnostics", LogLevel.Warning);
builder.Logging.AddFilter("Microsoft.EntityFrameworkCore.Database.Command", LogLevel.Warning);
builder.Services.AddIdentityFoundation();
builder.Services.AddDiary(services => services.GetRequiredService<NomNomCamDatabase>().ConnectionString);
builder.Services.AddLocalInference();
builder.Services.AddSingleton(new Lazy<PublicVenueCatalog>(PublicVenueCatalog.Installed));
builder.Services.AddFoodResearch();
await using var app = builder.Build();
var web = WebBundle.Load(
    Path.Combine(app.Environment.ContentRootPath, "wwwroot"), app.Configuration["BASE_URL"]);
var contractsDirectory = Path.Combine(app.Environment.ContentRootPath, "contracts");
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
app.UseConfiguredProxy();
try
{
    await IdentityStorage.InitializeAsync(app.Services, app.Lifetime.ApplicationStopping);
    await app.Services.MigrateDiaryAsync(app.Lifetime.ApplicationStopping);
}
catch (NomNomCamStorageException exception)
{
    Console.Error.WriteLine(exception.Message);
    return 1;
}
catch (SqliteException exception)
{
    Console.Error.WriteLine($"NomNomCam could not initialize SQLite storage (error {exception.SqliteErrorCode}). Check data access and database integrity.");
    return 1;
}
catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
{
    Console.Error.WriteLine("NomNomCam could not initialize storage. Verify the app can read and write the mounted data and keyring.");
    return 1;
}

app.Use(async (context, next) =>
{
    context.Response.OnStarting(() =>
    {
        context.Response.Headers["X-Request-ID"] = context.TraceIdentifier;
        if (ApiProblems.IsApi(context.Request.Path))
            context.Response.Headers.CacheControl = "private, no-store";
        else if (context.Response.ContentType?.StartsWith("text/html", StringComparison.Ordinal) == true)
        {
            // A new image's SPA entry points to its own content-hashed bundle and build stamp.
            context.Response.Headers.CacheControl = "no-store";
            context.Response.Headers["X-DNS-Prefetch-Control"] = "off";
        }
        return Task.CompletedTask;
    });

    if (web.BasePath.Length > 0)
    {
        if (!context.Request.Path.StartsWithSegments(web.BasePath, StringComparison.Ordinal, out var remainder))
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            if (ApiProblems.IsApi(context.Request.Path))
                await ApiProblems.WriteAsync(context);
            return;
        }

        context.Request.PathBase = web.BasePath;
        context.Request.Path = remainder.HasValue ? remainder : new PathString("/");
    }

    await next(context);
});

app.UseExceptionHandler(new ExceptionHandlerOptions
{
    StatusCodeSelector = exception => exception is BadHttpRequestException badRequest
        ? badRequest.StatusCode : StatusCodes.Status500InternalServerError,
    SuppressDiagnosticsCallback = _ => true,
    ExceptionHandler = context =>
    {
        if (context.Response.StatusCode == StatusCodes.Status500InternalServerError)
            app.Logger.LogError("NomNomCam request failed (request {RequestId}).", context.TraceIdentifier);
        return ApiProblems.IsApi(context.Request.Path) ? ApiProblems.WriteAsync(context) : Task.CompletedTask;
    }
});
app.UseStatusCodePages(page =>
    ApiProblems.IsApi(page.HttpContext.Request.Path) ? ApiProblems.WriteAsync(page.HttpContext) : Task.CompletedTask);
app.UseWhen(context => !ApiProblems.IsApi(context.Request.Path), branch => branch.UseStaticFiles());
app.UseRouting();
app.UseAuthentication();
app.Use(IdentitySecurity.ValidateApiWriteAsync);
app.UseAuthorization();
app.Use(InferenceSelection.RestrictAzure);

app.MapGet("/health/live", () => Results.Json(new { status = "live" }));
app.MapGet("/health/ready", async (IdentityDbContext db, CancellationToken cancellationToken) =>
    await IdentityStorage.IsReadyAsync(db, cancellationToken)
        ? Results.Json(new { status = "ready" })
        : Results.Json(new { status = "not_ready" }, statusCode: StatusCodes.Status503ServiceUnavailable));
app.MapGet("/api/v1/sample", () => Results.Json(fixture));
app.MapGet("/api/v1/openapi.json", () => Results.Bytes(openApi, "application/json"));
app.MapIdentity();
app.MapDiaryEndpoints().MapPublicVenues().MapLocalInference();
app.MapFoodResearch();

foreach (var route in new[] { "/", "/history", "/add-meal", "/sample", "/account" })
{
    app.MapMethods(route, [HttpMethods.Get, HttpMethods.Head], () => Results.File(web.IndexFile, "text/html; charset=utf-8"));
}

app.MapMethods("/meal/{mealId:guid}", [HttpMethods.Get, HttpMethods.Head], (string mealId) =>
    Guid.TryParseExact(mealId, "D", out var id) && mealId == id.ToString("D")
        ? Results.File(web.IndexFile, "text/html; charset=utf-8")
        : Results.NotFound());

await app.RunAsync();
return 0;

public partial class Program;
