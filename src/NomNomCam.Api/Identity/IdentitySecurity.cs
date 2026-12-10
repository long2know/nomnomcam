using System.Net;
using System.Security.Claims;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.DataProtection.KeyManagement;
using Microsoft.AspNetCore.DataProtection.Repositories;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Storage;
using HeaderNames = Microsoft.Net.Http.Headers.HeaderNames;

namespace NomNomCam.Api.Identity;

public static class IdentityClaims
{
    public const string TimeZone = "nomnomcam:time_zone";
    internal const string SessionId = "nomnomcam:session_id";
}

internal sealed class IdentityCookies(IConfiguration configuration)
{
    internal const string Antiforgery = ".NomNomCam.Antiforgery.v1";
    internal static readonly TimeSpan Lifetime = TimeSpan.FromDays(30);
    private readonly bool allowLoopbackHttp = configuration.GetValue<bool>("NomNomCam:Identity:AllowLoopbackHttp");

    internal bool CanUse(HttpRequest request) =>
        request.IsHttps || (allowLoopbackHttp && IsLoopbackHost(request.Host.Host));

    internal string? Browser(HttpRequest request) => Read(request, BrowserName(request));
    internal string? Session(HttpRequest request) => Read(request, SessionName(request));

    internal void RememberBrowser(HttpContext context, string token) =>
        context.Response.Cookies.Append(BrowserName(context.Request), token, Options(context.Request, Lifetime));

    internal void RememberSession(HttpContext context, string token) =>
        context.Response.Cookies.Append(SessionName(context.Request), token, Options(context.Request, Lifetime));

    internal void ForgetSession(HttpContext context) =>
        context.Response.Cookies.Delete(SessionName(context.Request), Options(context.Request));

    private static string BrowserName(HttpRequest request) =>
        request.IsHttps ? "__Secure-NomNomCam.Browser.v1" : ".NomNomCam.DevBrowser.v1";

    private static string SessionName(HttpRequest request) =>
        request.IsHttps ? "__Secure-NomNomCam.Session.v1" : ".NomNomCam.DevSession.v1";

    private string? Read(HttpRequest request, string name) =>
        CanUse(request) && request.Cookies.TryGetValue(name, out var value) && IdentitySecrets.IsToken(value) ? value : null;

    private static CookieOptions Options(HttpRequest request, TimeSpan? maxAge = null) => new()
    {
        HttpOnly = true,
        Secure = request.IsHttps,
        SameSite = SameSiteMode.Lax,
        Path = $"{request.PathBase}/api",
        MaxAge = maxAge,
        IsEssential = true
    };

    internal static bool IsLoopbackHost(string host) =>
        string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase) ||
        (IPAddress.TryParse(host.Trim('[', ']'), out var address) && IPAddress.IsLoopback(address));
}

internal sealed class SessionAuthenticationHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder,
    IdentityCookies cookies, IdentitySecrets secrets, IdentityDbContext db, TimeProvider time)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    internal const string SchemeName = "NomNomCamSession";

    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        if (!secrets.IsConfigured || cookies.Session(Request) is not { } sessionToken ||
            cookies.Browser(Request) is not { } browser)
        {
            return AuthenticateResult.NoResult();
        }

        var id = secrets.SessionDigest(sessionToken);
        var client = secrets.BrowserDigest(browser);
        var now = time.GetUtcNow().ToUnixTimeMilliseconds();
        var session = await db.Sessions.AsNoTracking().Where(row => row.Id == id && row.ClientDigest == client && row.ExpiresAt > now)
            .Select(row => new { row.AccountId, row.Account.TimeZone })
            .SingleOrDefaultAsync(Context.RequestAborted);
        if (session is null)
            return AuthenticateResult.NoResult();

        var principal = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim(ClaimTypes.NameIdentifier, session.AccountId),
            new Claim(IdentityClaims.TimeZone, session.TimeZone),
            new Claim(IdentityClaims.SessionId, id)
        ], SchemeName));
        return AuthenticateResult.Success(new AuthenticationTicket(principal, SchemeName));
    }
}

internal sealed class LiveNotebookSession(IdentityDbContext db, TimeProvider time, IHttpContextAccessor http)
{
    internal async Task RequireOwnerAsync(string owner, CancellationToken ct)
    {
        var principal = http.HttpContext?.User;
        var now = time.GetUtcNow().ToUnixTimeMilliseconds();
        if (principal?.Identity?.IsAuthenticated != true || principal.FindFirstValue(ClaimTypes.NameIdentifier) != owner ||
            principal.FindFirstValue(IdentityClaims.SessionId) is not { } session ||
            !await db.Sessions.AnyAsync(row => row.Id == session && row.AccountId == owner && row.ExpiresAt > now, ct))
            throw new DiaryFailure(401, "authentication_required");
    }
}

internal static class IdentitySecurity
{
    internal const string CsrfHeader = "X-CSRF-Token";

    internal static void AddIdentityFoundation(this IServiceCollection services)
    {
        // Never allow the ambient ASP.NET Core forwarding switch to trust arbitrary peers.
        services.PostConfigure<ForwardedHeadersOptions>(options => options.ForwardedHeaders = ForwardedHeaders.None);
        services.AddSingleton(TimeProvider.System);
        services.AddSingleton<NomNomCamDatabase>();
        services.AddSingleton<NomNomCamDataLease>();
        services.AddDbContext<IdentityDbContext>((provider, options) => IdentityDbContext.Configure(options,
            provider.GetRequiredService<NomNomCamDatabase>().ConnectionString));
        services.AddHostedService<DeletionTombstoneCleanup>();
        services.AddSingleton<IdentitySettings>();
        services.AddSingleton<IdentitySecrets>();
        services.AddSingleton<IdentityCookies>();
        services.AddSingleton<IIdentityMail, SmtpIdentityMail>();
        services.AddScoped<IdentityFlow>();
        services.AddHttpContextAccessor();
        services.AddScoped<LiveNotebookSession>();
        services.AddAuthentication(SessionAuthenticationHandler.SchemeName)
            .AddScheme<AuthenticationSchemeOptions, SessionAuthenticationHandler>(SessionAuthenticationHandler.SchemeName, _ => { });
        services.AddAuthorization();
        services.AddDataProtection().SetApplicationName("NomNomCam");
        services.AddOptions<KeyManagementOptions>().Configure<NomNomCamDatabase, ILoggerFactory>((options, storage, logger) =>
            options.XmlRepository = new FileSystemXmlRepository(new DirectoryInfo(storage.KeyDirectory), logger));
        services.AddAntiforgery(options =>
        {
            options.HeaderName = CsrfHeader;
            options.SuppressReadingTokenFromFormBody = true;
            options.Cookie.Name = IdentityCookies.Antiforgery;
            options.Cookie.HttpOnly = true;
            options.Cookie.SameSite = SameSiteMode.Lax;
            options.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
        });
        services.AddOptions<AntiforgeryOptions>().Configure<IConfiguration>((options, configuration) =>
            options.Cookie.Path = $"{WebBundle.NormalizeBaseUrl(configuration["BASE_URL"]).TrimEnd('/')}/api");
        services.AddCopilotAuthorization();
    }

    internal static void UseConfiguredProxy(this WebApplication app)
    {
        var configured = app.Configuration.GetSection("NomNomCam:BehindHttpsProxy");
        var behindHttpsProxy = false;
        if (configured.GetChildren().Any() || (configured.Value is not null && !bool.TryParse(configured.Value, out behindHttpsProxy)))
            throw new InvalidOperationException("NomNomCam BehindHttpsProxy must be a boolean.");

        var proxies = app.Configuration.GetSection("NomNomCam:TrustedProxies");
        if (behindHttpsProxy)
        {
            if (proxies.Exists())
                throw new InvalidOperationException("NomNomCam BehindHttpsProxy and TrustedProxies cannot be combined.");

            app.Use(async (context, next) =>
            {
                if (!IsPrivatePeer(context.Connection.RemoteIpAddress))
                {
                    context.Response.StatusCode = StatusCodes.Status403Forbidden;
                    return;
                }

                var headers = context.Request.Headers;
                foreach (var header in headers.Keys.Where(name => name.Equals("Forwarded", StringComparison.OrdinalIgnoreCase) ||
                    name.StartsWith("X-Forwarded-", StringComparison.OrdinalIgnoreCase) ||
                    name.StartsWith("X-Original-", StringComparison.OrdinalIgnoreCase)).ToArray())
                {
                    headers.Remove(header);
                }

                // The exclusive private listener receives only traffic from the configured TLS terminator.
                context.Request.Scheme = "https";
                await next(context);
            });
            return;
        }

        if (!proxies.Exists())
            return;
        if (proxies.Value is not null)
            throw new InvalidOperationException("NomNomCam trusted proxies must be literal IP addresses.");

        var options = new ForwardedHeadersOptions
        {
            ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto,
            ForwardLimit = 1,
            RequireHeaderSymmetry = true
        };
        options.KnownIPNetworks.Clear();
        options.KnownProxies.Clear();
        foreach (var peer in proxies.GetChildren())
        {
            if (!IPAddress.TryParse(peer.Value, out var address) || peer.GetChildren().Any())
                throw new InvalidOperationException("NomNomCam trusted proxies must be literal IP addresses.");
            options.KnownProxies.Add(address);
        }
        app.UseForwardedHeaders(options);
    }

    internal static bool IsPrivatePeer(IPAddress? remote)
    {
        if (remote is null)
            return false;
        if (remote.IsIPv4MappedToIPv6)
            remote = remote.MapToIPv4();
        if (IPAddress.IsLoopback(remote))
            return true;

        Span<byte> address = stackalloc byte[16];
        return remote.TryWriteBytes(address, out var count) &&
            (count == 4 ? address[0] == 10 || (address[0] == 172 && address[1] is >= 16 and <= 31) ||
                (address[0] == 192 && address[1] == 168) : (address[0] & 0xfe) == 0xfc);
    }

    internal static async Task ValidateApiWriteAsync(HttpContext context, RequestDelegate next)
    {
        var request = context.Request;
        if (!ApiProblems.IsApi(request.Path) || context.GetEndpoint() is not RouteEndpoint || HttpMethods.IsGet(request.Method) ||
            HttpMethods.IsHead(request.Method) || HttpMethods.IsOptions(request.Method))
        {
            await next(context);
            return;
        }

        if (!context.RequestServices.GetRequiredService<IdentityCookies>().CanUse(request) || !SameOrigin(request))
        {
            await ApiProblems.Create(context, StatusCodes.Status403Forbidden, "invalid_origin").ExecuteAsync(context);
            return;
        }

        var antiforgery = context.RequestServices.GetRequiredService<IAntiforgery>();
        if (!request.Headers.TryGetValue(CsrfHeader, out var token) || token.Count != 1 ||
            token[0] is not { Length: > 0 and <= 4096 } || !await antiforgery.IsRequestValidAsync(context))
        {
            await ApiProblems.Create(context, StatusCodes.Status403Forbidden, "invalid_csrf").ExecuteAsync(context);
            return;
        }

        await next(context);
    }

    private static bool SameOrigin(HttpRequest request)
    {
        if (!request.Headers.TryGetValue(HeaderNames.Origin, out var values) || values.Count != 1 ||
            values[0] is not { Length: > 0 and <= 512 } value ||
            value.Any(character => char.IsWhiteSpace(character) || character is '\\' or ','))
        {
            return false;
        }

        var separator = value.IndexOf("://", StringComparison.Ordinal);
        return separator >= 0 && value.AsSpan(separator + 3).IndexOfAny('/', '?', '#') < 0 &&
            Uri.TryCreate(value, UriKind.Absolute, out var origin) && origin.UserInfo.Length == 0 &&
            Uri.TryCreate($"{request.Scheme}://{request.Host.Value}", UriKind.Absolute, out var expected) &&
            origin.Scheme == expected.Scheme && origin.Port == expected.Port &&
            string.Equals(origin.IdnHost, expected.IdnHost, StringComparison.OrdinalIgnoreCase);
    }
}
