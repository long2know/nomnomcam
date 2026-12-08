using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;
using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Identity;

internal sealed class CopilotAuthorization(
    IdentityDbContext db, CopilotSettings settings, GitHubDeviceClient github, IDataProtectionProvider protection,
    TimeProvider time, IHttpContextAccessor http) : ICopilotCredentials
{
    private const int RequestLeaseSeconds = GitHubDeviceClient.TimeoutSeconds + 5;

    internal async Task<CopilotStatusV1> StatusAsync(string owner, string session, CancellationToken ct)
    {
        await EnsureSessionAsync(owner, session, Now(), ct);
        return await ReadStateAsync(owner, session, ct);
    }

    internal Task RequireLiveOwnerAsync(string owner, CancellationToken ct)
    {
        var principal = http.HttpContext?.User;
        if (principal?.Identity?.IsAuthenticated != true || principal.FindFirstValue(ClaimTypes.NameIdentifier) != owner ||
            principal.FindFirstValue(IdentityClaims.SessionId) is not { } session)
            throw new DiaryFailure(401, "authentication_required");
        return EnsureSessionAsync(owner, session, Now(), ct);
    }

    internal async Task<CopilotStatusV1> ConnectAsync(string owner, string session, CancellationToken ct)
    {
        var clientId = ConfiguredClient();
        var revision = NewRevision();
        var ownerChallenge = db.CopilotDeviceAuthorizations.Where(row => row.AccountId == owner);
        await using (var transaction = await db.Database.BeginTransactionAsync(ct))
        {
            var now = Now();
            await EnsureSessionAsync(owner, session, now, ct);
            var connection = await ReadConnectionAsync(owner, ct);
            if (ConnectionState(connection, clientId, now) is { Status: "connected" } connected)
                return connected;

            var existing = await ownerChallenge.AsNoTracking().SingleOrDefaultAsync(ct);
            if (existing is not null && existing.ClientId == clientId && existing.ExpiresAt > now &&
                await LiveSession(owner, existing.SessionId, now).AnyAsync(ct) &&
                (existing.SessionId != session || existing.ProtectedUserCode is null || ReadUserCode(existing) is not null))
            {
                return Describe(connection, existing, clientId, session, now);
            }

            await ownerChallenge.ExecuteDeleteAsync(ct);
            db.CopilotDeviceAuthorizations.Add(new()
            {
                AccountId = owner, SessionId = session, ClientId = clientId, Revision = revision,
                ExpiresAt = AddSeconds(now, RequestLeaseSeconds)
            });
            await db.SaveChangesAsync(ct);
            await transaction.CommitAsync(ct);
        }

        var reserved = ownerChallenge.Where(row => row.Revision == revision);
        var started = Now();
        var grant = await github.StartAsync(clientId, ct);
        if (grant is null)
        {
            await reserved.ExecuteDeleteAsync(ct);
            throw Unavailable();
        }

        var finished = Now();
        var expires = AddSeconds(started, grant.ExpiresIn);
        if (expires <= finished)
        {
            await reserved.ExecuteDeleteAsync(ct);
            return await ReadStateAsync(owner, session, ct, "expired");
        }

        var device = ProtectChallenge(owner, clientId, revision, "device", grant.DeviceCode);
        var code = ProtectChallenge(owner, clientId, revision, "human", grant.UserCode);
        var live = LiveSession(owner, session, finished);
        await reserved.Where(row => row.ExpiresAt > finished && live.Any()).ExecuteUpdateAsync(setters => setters
            .SetProperty(row => row.ProtectedDeviceCode, device)
            .SetProperty(row => row.ProtectedUserCode, code)
            .SetProperty(row => row.ExpiresAt, expires)
            .SetProperty(row => row.Interval, grant.Interval)
            .SetProperty(row => row.PollAfter, AddSeconds(finished, grant.Interval)), ct);
        return await ReadStateAsync(owner, session, ct);
    }

    internal async Task<CopilotStatusV1> PollAsync(string owner, string session, CancellationToken ct)
    {
        var clientId = ConfiguredClient();
        var now = Now();
        await EnsureSessionAsync(owner, session, now, ct);
        var challenge = await db.CopilotDeviceAuthorizations.AsNoTracking().SingleOrDefaultAsync(
            row => row.AccountId == owner && row.SessionId == session && row.ClientId == clientId, ct);
        if (challenge is null || challenge.ProtectedDeviceCode is null || challenge.PollAfter > now ||
            challenge.ExpiresAt <= now)
        {
            return await ReadStateAsync(owner, session, ct);
        }

        var pending = db.CopilotDeviceAuthorizations.Where(row => row.AccountId == owner && row.Revision == challenge.Revision);
        var device = Unprotect(owner, clientId, $"device:{challenge.Revision}", challenge.ProtectedDeviceCode);
        if (device is null || ReadUserCode(challenge) is null)
        {
            await pending.ExecuteDeleteAsync(ct);
            return await ReadStateAsync(owner, session, ct, "authorization_invalid");
        }

        // Reserve the poll without holding a SQLite transaction across the request to GitHub.
        var lease = AddSeconds(now, RequestLeaseSeconds + challenge.Interval);
        var live = LiveSession(owner, session, now);
        if (await pending.Where(row => row.ExpiresAt > now && row.PollAfter <= now && live.Any())
            .ExecuteUpdateAsync(setters => setters.SetProperty(row => row.PollAfter, lease), ct) != 1)
        {
            return await ReadStateAsync(owner, session, ct);
        }

        var result = await github.PollAsync(clientId, device, ct);
        var finished = Now();
        var reserved = pending.Where(row => row.PollAfter == lease);
        if (challenge.ExpiresAt <= finished)
        {
            await reserved.ExecuteDeleteAsync(ct);
            return await ReadStateAsync(owner, session, ct, "expired");
        }

        if (result.Tokens is { } tokens)
        {
            await CompleteAsync(owner, session, clientId, reserved, tokens, now, ct);
            return await ReadStateAsync(owner, session, ct);
        }

        if (result.State is GitHubGrantState.Pending or GitHubGrantState.SlowDown or GitHubGrantState.Unavailable)
        {
            var nextInterval = result.State switch
            {
                GitHubGrantState.SlowDown => Math.Max(challenge.Interval + 5, result.RetrySeconds),
                GitHubGrantState.Unavailable => Math.Max(challenge.Interval * 2, result.RetrySeconds),
                _ => challenge.Interval
            };
            nextInterval = Math.Min(nextInterval, GitHubDeviceClient.MaxDeviceSeconds);
            await reserved.ExecuteUpdateAsync(setters => setters
                .SetProperty(row => row.Interval, nextInterval)
                .SetProperty(row => row.PollAfter, AddSeconds(finished, nextInterval)), ct);
            return await ReadStateAsync(owner, session, ct,
                result.State is GitHubGrantState.Unavailable ? "authorization_unavailable" : null);
        }

        await reserved.ExecuteDeleteAsync(ct);
        return await ReadStateAsync(owner, session, ct, result.State switch
        {
            GitHubGrantState.Denied => "denied",
            GitHubGrantState.Expired => "expired",
            GitHubGrantState.Sso => "sso_required",
            _ => "authorization_invalid"
        });
    }

    internal async Task ClearAsync(string owner, string session, bool disconnect, CancellationToken ct)
    {
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        await EnsureSessionAsync(owner, session, Now(), ct);
        await db.CopilotDeviceAuthorizations.Where(row => row.AccountId == owner && (disconnect || row.SessionId == session))
            .ExecuteDeleteAsync(ct);
        if (disconnect)
            await db.CopilotConnections.Where(row => row.AccountId == owner).ExecuteDeleteAsync(ct);
        await transaction.CommitAsync(ct);
    }

    public async Task<PersonalCopilotGrant> RequireGrantAsync(string owner, CancellationToken cancellationToken)
    {
        var principal = http.HttpContext?.User;
        if (principal?.Identity?.IsAuthenticated != true || principal.FindFirstValue(ClaimTypes.NameIdentifier) != owner ||
            principal.FindFirstValue(IdentityClaims.SessionId) is not { } session)
        {
            throw NotConnected();
        }

        var clientId = ConfiguredClient();
        var now = Now();
        var ct = cancellationToken;
        if (!await LiveSession(owner, session, now).AnyAsync(ct) ||
            await ReadConnectionAsync(owner, ct) is not { } current || current.ClientId != clientId ||
            current.ReconnectReason is not null)
        {
            throw NotConnected();
        }

        if (current.AccessExpiresAt <= now)
            current = await RefreshAsync(current, ct);
        var access = Unprotect(owner, clientId, "access", current.ProtectedAccess);
        if (!GitHubDeviceClient.IsAccessToken(access))
        {
            await MarkReconnectAsync(current, "authorization_invalid", ct);
            throw NotConnected();
        }

        var verification = await github.VerifyAsync(access, ct);
        if (verification is GitHubGrantState.Invalid or GitHubGrantState.Sso)
        {
            await MarkReconnectAsync(current, verification is GitHubGrantState.Sso ? "sso_required" : "authorization_invalid", ct);
            throw NotConnected();
        }
        if (verification is not GitHubGrantState.Authorized)
            throw Unavailable();

        var revision = current.Revision;
        await RequireCurrent(ct);
        return new(access, RequireCurrent);

        async Task RequireCurrent(CancellationToken cancellation)
        {
            var finished = Now();
            var live = LiveSession(owner, session, finished);
            if (!await db.CopilotConnections.AnyAsync(row => row.AccountId == owner && row.ClientId == clientId &&
                row.Revision == revision && row.AccessExpiresAt > finished && row.ReconnectReason == null && live.Any(), cancellation))
                throw NotConnected();
        }
    }

    private async Task<CopilotConnection> RefreshAsync(CopilotConnection current, CancellationToken ct)
    {
        var now = Now();
        if (current.RefreshExpiresAt <= now)
        {
            await MarkReconnectAsync(current, "connection_expired", ct);
            throw NotConnected();
        }

        var refresh = Unprotect(current.AccountId, current.ClientId, "refresh", current.ProtectedRefresh);
        if (refresh is null)
        {
            await MarkReconnectAsync(current, "authorization_invalid", ct);
            throw NotConnected();
        }

        var previous = Current(current).Where(row => row.ReconnectReason == null);
        var lease = AddSeconds(now, RequestLeaseSeconds);
        if (await previous.Where(row => row.RefreshAfter <= now)
            .ExecuteUpdateAsync(setters => setters.SetProperty(row => row.RefreshAfter, lease), ct) != 1)
        {
            throw Unavailable();
        }

        var result = await github.RefreshAsync(current.ClientId, refresh, ct);
        var reserved = previous.Where(row => row.RefreshAfter == lease);
        if (result.Tokens is not { } tokens)
        {
            if (result.State is GitHubGrantState.Unavailable or GitHubGrantState.SlowDown or GitHubGrantState.Pending)
            {
                var retry = AddSeconds(Now(), Math.Max(30, result.RetrySeconds));
                await reserved.ExecuteUpdateAsync(setters => setters.SetProperty(row => row.RefreshAfter, retry), ct);
                throw Unavailable();
            }

            await MarkReconnectAsync(reserved, result.State is GitHubGrantState.Sso ? "sso_required" : "authorization_invalid", ct);
            throw NotConnected();
        }

        // Rotation invalidates the previous GitHub token pair; never upsert a row removed since the request began.
        var next = ProtectTokens(current.AccountId, current.ClientId, tokens, now);
        if (await reserved.ExecuteUpdateAsync(setters => setters
            .SetProperty(row => row.Revision, next.Revision)
            .SetProperty(row => row.ProtectedAccess, next.ProtectedAccess)
            .SetProperty(row => row.ProtectedRefresh, next.ProtectedRefresh)
            .SetProperty(row => row.AccessExpiresAt, next.AccessExpiresAt)
            .SetProperty(row => row.RefreshExpiresAt, next.RefreshExpiresAt)
            .SetProperty(row => row.RefreshAfter, 0), ct) != 1)
        {
            throw NotConnected();
        }

        return next;
    }

    private async Task CompleteAsync(string owner, string session, string clientId,
        IQueryable<CopilotDeviceAuthorization> reserved, GitHubTokens tokens, long started, CancellationToken ct)
    {
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        var now = Now();
        var live = LiveSession(owner, session, now);
        if (await reserved.Where(row => row.ExpiresAt > now && live.Any()).ExecuteDeleteAsync(ct) != 1)
            return;

        await db.CopilotConnections.Where(row => row.AccountId == owner).ExecuteDeleteAsync(ct);
        db.CopilotConnections.Add(ProtectTokens(owner, clientId, tokens, started));
        await db.SaveChangesAsync(ct);
        await transaction.CommitAsync(ct);
    }

    private CopilotConnection ProtectTokens(string owner, string clientId, GitHubTokens tokens, long started) => new()
    {
        AccountId = owner,
        ClientId = clientId,
        Revision = NewRevision(),
        ProtectedAccess = Protect(owner, clientId, "access", tokens.Access),
        ProtectedRefresh = Protect(owner, clientId, "refresh", tokens.Refresh),
        AccessExpiresAt = AddSeconds(started, tokens.AccessSeconds),
        RefreshExpiresAt = AddSeconds(started, tokens.RefreshSeconds)
    };

    private async Task<CopilotStatusV1> ReadStateAsync(string owner, string session, CancellationToken ct, string? reason = null)
    {
        if (settings.ClientId is null)
        {
            var canClear = await db.CopilotConnections.AnyAsync(row => row.AccountId == owner, ct) ||
                await db.CopilotDeviceAuthorizations.AnyAsync(row => row.AccountId == owner, ct);
            await EnsureSessionAsync(owner, session, Now(), ct);
            return new("disabled", canClear, settings.Enabled ? "configuration_missing" : null);
        }
        var connection = await ReadConnectionAsync(owner, ct);
        var challenge = await db.CopilotDeviceAuthorizations.AsNoTracking()
            .SingleOrDefaultAsync(row => row.AccountId == owner, ct);
        var now = Now();
        await EnsureSessionAsync(owner, session, now, ct);
        return Describe(connection, challenge, settings.ClientId, session, now, reason);
    }

    private CopilotStatusV1 Describe(CopilotConnection? connection, CopilotDeviceAuthorization? challenge,
        string? clientId, string session, long now, string? reason = null)
    {
        var state = ConnectionState(connection, clientId, now);
        if (clientId is null || state.Status == "connected" || challenge is null || challenge.ClientId != clientId)
            return state with { CanDisconnect = state.CanDisconnect || challenge is not null, Reason = reason ?? state.Reason };
        if (challenge.ExpiresAt <= now)
            return state with { Reason = reason ?? (challenge.SessionId == session ? "expired" : state.Reason) };
        if (challenge.SessionId != session)
            return state with { CanDisconnect = true, Reason = "approval_in_another_session" };
        if (challenge.ProtectedUserCode is null)
            return new("pending", true);
        return ReadUserCode(challenge) is { } code
            ? new("pending", true, reason, new(GitHubDeviceClient.VerificationUri, code,
                RemainingSeconds(challenge.ExpiresAt, now), RemainingSeconds(challenge.PollAfter, now)))
            : state with { CanDisconnect = true, Reason = "authorization_invalid" };
    }

    private CopilotStatusV1 ConnectionState(CopilotConnection? connection, string? clientId, long now)
    {
        if (clientId is null)
            return new("disabled", connection is not null, settings.Enabled ? "configuration_missing" : null);
        if (connection is null)
            return new("not_connected", false);
        if (connection.ClientId != clientId)
            return new("reconnect_required", true, "configuration_changed");
        if (connection.ReconnectReason is { } reason)
            return new("reconnect_required", true, reason);

        var usable = connection.AccessExpiresAt > now
            ? Unprotect(connection.AccountId, clientId, "access", connection.ProtectedAccess)
            : connection.RefreshExpiresAt > now
                ? Unprotect(connection.AccountId, clientId, "refresh", connection.ProtectedRefresh) : null;
        if (usable is not null)
        {
            return new("connected", true);
        }

        return new("reconnect_required", true, connection.RefreshExpiresAt <= now && connection.AccessExpiresAt <= now
            ? "connection_expired" : "authorization_invalid");
    }

    private Task<CopilotConnection?> ReadConnectionAsync(string owner, CancellationToken ct) =>
        db.CopilotConnections.AsNoTracking().SingleOrDefaultAsync(row => row.AccountId == owner, ct);

    private IQueryable<CopilotConnection> Current(CopilotConnection connection) =>
        db.CopilotConnections.Where(row => row.AccountId == connection.AccountId && row.Revision == connection.Revision);

    private Task MarkReconnectAsync(CopilotConnection connection, string reason, CancellationToken ct) =>
        MarkReconnectAsync(Current(connection), reason, ct);

    private static Task MarkReconnectAsync(IQueryable<CopilotConnection> rows, string reason, CancellationToken ct) =>
        rows.ExecuteUpdateAsync(setters => setters
            .SetProperty(row => row.ProtectedAccess, (string?)null)
            .SetProperty(row => row.ProtectedRefresh, (string?)null)
            .SetProperty(row => row.ReconnectReason, reason)
            .SetProperty(row => row.Revision, NewRevision()), ct);

    private async Task EnsureSessionAsync(string owner, string session, long now, CancellationToken ct)
    {
        if (!await LiveSession(owner, session, now).AnyAsync(ct))
            throw new DiaryFailure(401, "authentication_required");
    }

    private IQueryable<BrowserSession> LiveSession(string owner, string session, long now) =>
        db.Sessions.Where(row => row.Id == session && row.AccountId == owner && row.ExpiresAt > now);

    private string? ReadUserCode(CopilotDeviceAuthorization row) =>
        Unprotect(row.AccountId, row.ClientId, $"human:{row.Revision}", row.ProtectedUserCode) is { } code &&
        GitHubDeviceClient.IsHumanCode(code) ? code : null;

    private string ProtectChallenge(string owner, string clientId, string revision, string kind, string value) =>
        Protect(owner, clientId, $"{kind}:{revision}", value);

    private string Protect(string owner, string clientId, string purpose, string value)
    {
        try { return Protector(owner, clientId, purpose).Protect(value); }
        catch (CryptographicException) { throw Unavailable(); }
    }

    private string? Unprotect(string owner, string clientId, string purpose, string? value)
    {
        if (value is null)
            return null;
        try { return Protector(owner, clientId, purpose).Unprotect(value); }
        catch (Exception exception) when (exception is CryptographicException or FormatException) { return null; }
    }

    private IDataProtector Protector(string owner, string clientId, string purpose) =>
        protection.CreateProtector("NomNomCam.GitHubCopilot.v1", owner, clientId, purpose);

    private string ConfiguredClient() => settings.ClientId ?? throw Unavailable();
    private long Now() => time.GetUtcNow().ToUnixTimeMilliseconds();
    private static long AddSeconds(long timestamp, int seconds) => timestamp + 1000L * seconds;
    private static int RemainingSeconds(long timestamp, long now) => (int)Math.Max(0, (timestamp - now + 999) / 1000);
    private static string NewRevision() => Guid.NewGuid().ToString("N");
    private static DiaryFailure Unavailable() => new(503, "copilot_unavailable");
    private static DiaryFailure NotConnected() => new(409, "copilot_not_connected");
}

internal sealed class CopilotSettings
{
    public CopilotSettings(IConfiguration config)
    {
        Enabled = bool.TryParse(config["NomNomCam:Copilot:Enabled"], out var enabled) && enabled;
        if (Enabled && config["NomNomCam:Copilot:ClientId"] is { Length: > 0 and <= 128 } id &&
            id.Any(char.IsAsciiLetter) && id.All(character => char.IsAsciiLetterOrDigit(character) || character is '.' or '-' or '_'))
        {
            ClientId = id;
        }
    }

    internal bool Enabled { get; }
    internal string? ClientId { get; }
}

internal sealed record CopilotStatusV1(string Status, bool CanDisconnect,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Reason = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] CopilotChallengeV1? Challenge = null)
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? AccountId { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public NotebookCopilotStatus? Notebook { get; init; }
}

internal sealed record CopilotChallengeV1(string VerificationUri, string UserCode, int ExpiresInSeconds, int PollAfterSeconds);
