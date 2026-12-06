using System.Security.Cryptography;
using Microsoft.EntityFrameworkCore;

namespace NomNomCam.Api.Identity;

internal sealed class IdentityFlow(IdentityDbContext db, IdentitySecrets secrets, IIdentityMail mail,
    IdentitySettings settings, TimeProvider time)
{
    internal const string DefaultZone = "Etc/UTC";
    internal const int LifetimeSeconds = 600;
    private const int MaxAttempts = 5;
    private const long Hour = 3_600_000;

    internal bool CanVerifySignIn => secrets.IsConfigured && settings.AccountsEnabled;

    internal bool CanIssue(HttpRequest request, ChallengePurpose purpose) =>
        secrets.IsConfigured && mail.IsConfigured && (purpose != ChallengePurpose.SignIn || settings.AccountsEnabled) &&
        (!mail.RequiresLoopbackRequest || (IdentityCookies.IsLoopbackHost(request.Host.Host) &&
            IdentitySecurity.IsPrivatePeer(request.HttpContext.Connection.RemoteIpAddress)));

    internal async Task<CodeIssue> IssueAsync(HttpRequest request, string address, string browser, ChallengePurpose purpose,
        string? sessionId, CancellationToken cancellationToken)
    {
        if (!CanIssue(request, purpose))
            return new(Error: IdentityError.Unavailable);

        var email = secrets.AddressDigest(address);
        var client = secrets.BrowserDigest(browser);
        var network = secrets.NetworkDigest(request.HttpContext.Connection.RemoteIpAddress);
        var id = Guid.NewGuid().ToString("D");
        var code = IdentitySecrets.NewCode();
        await using (var transaction = await db.Database.BeginTransactionAsync(cancellationToken))
        {
            var now = Now();
            string? accountId = null;
            if (purpose is ChallengePurpose.DeleteAccount)
            {
                var account = await LiveSession(sessionId, client, now).Select(row => row.Account)
                    .SingleOrDefaultAsync(cancellationToken);
                if (account is null)
                    return new(Error: IdentityError.AuthenticationRequired);
                if (account.EmailDigest != email)
                    return new(Error: IdentityError.InvalidChallenge);
                accountId = account.Id;
            }

            var recent = db.Challenges.Where(row => row.CreatedAt > now - Hour);
            var retryAt = await NextAllowedAsync(recent.Where(row => row.EmailDigest == email), 5, 60_000, cancellationToken);
            retryAt = Math.Max(retryAt, await NextAllowedAsync(recent.Where(row => row.ClientDigest == client), 8, 10_000, cancellationToken));
            retryAt = Math.Max(retryAt, await NextAllowedAsync(recent.Where(row => row.NetworkDigest == network), 30, 0, cancellationToken));
            if (retryAt > now)
                return new(Error: IdentityError.RateLimited, RetryAfterSeconds: (int)((retryAt - now + 999) / 1000));

            // SQLite takes a write reservation at BEGIN. Serialize supersession and admission, not SMTP.
            await db.Challenges.Where(row => row.ClientDigest == client && row.Purpose == purpose && row.CodeDigest != null)
                .ExecuteUpdateAsync(setters => setters.SetProperty(row => row.CodeDigest, (byte[]?)null), cancellationToken);
            var oldChallenges = db.Challenges.Where(row => row.CreatedAt <= now - Hour).OrderBy(row => row.CreatedAt).Take(128);
            await oldChallenges.ExecuteDeleteAsync(cancellationToken);
            var expiredSessions = db.Sessions.Where(row => row.ExpiresAt <= now).OrderBy(row => row.ExpiresAt).Take(128);
            await expiredSessions.ExecuteDeleteAsync(cancellationToken);
            db.Challenges.Add(new EmailChallenge
            {
                Id = id,
                EmailDigest = email,
                ClientDigest = client,
                NetworkDigest = network,
                AccountId = accountId,
                SessionId = accountId is null ? null : sessionId,
                Purpose = purpose,
                CodeDigest = secrets.CodeDigest(id, code),
                CreatedAt = now,
                ExpiresAt = now + LifetimeSeconds * 1000L
            });
            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }

        var delivered = await mail.SendAsync(address, code, purpose, cancellationToken);
        var finishedAt = Now();
        var pending = db.Challenges.Where(row => row.Id == id && row.CodeDigest != null);
        if (!delivered)
        {
            await pending.ExecuteUpdateAsync(setters => setters.SetProperty(row => row.CodeDigest, (byte[]?)null),
                cancellationToken);
            return new(Error: IdentityError.Unavailable);
        }

        await pending.Where(row => row.ExpiresAt > finishedAt)
            .ExecuteUpdateAsync(setters => setters.SetProperty(row => row.Delivered, true), cancellationToken);
        return new(ChallengeId: id);
    }

    internal async Task<VerifiedIdentity?> VerifyAsync(string id, string code, string browser, string? previousSession,
        CancellationToken cancellationToken)
    {
        var client = secrets.BrowserDigest(browser);
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var now = Now();
        var candidates = db.Challenges.Where(row => row.Purpose == ChallengePurpose.SignIn);
        var challenge = await ConsumeAsync(candidates, id, code, client, now, cancellationToken);
        if (challenge is null)
        {
            await transaction.CommitAsync(cancellationToken);
            return null;
        }

        var account = await db.Accounts.SingleOrDefaultAsync(row => row.EmailDigest == challenge.EmailDigest, cancellationToken);
        if (account is null)
        {
            account = new Account { Id = Guid.NewGuid().ToString("D"), EmailDigest = challenge.EmailDigest!, TimeZone = DefaultZone };
            db.Accounts.Add(account);
        }

        if (previousSession is not null)
        {
            await db.Sessions.Where(row => row.Id == previousSession && row.ClientDigest == client)
                .ExecuteDeleteAsync(cancellationToken);
        }

        var token = IdentitySecrets.NewToken();
        db.Sessions.Add(new BrowserSession
        {
            Id = secrets.SessionDigest(token),
            ClientDigest = client,
            AccountId = account.Id,
            ExpiresAt = now + (long)IdentityCookies.Lifetime.TotalMilliseconds
        });
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return new(token, account.TimeZone);
    }

    internal Task SignOutAsync(string sessionId, CancellationToken cancellationToken) =>
        db.Sessions.Where(row => row.Id == sessionId).ExecuteDeleteAsync(cancellationToken);

    internal async Task<bool> SetTimeZoneAsync(string accountId, string sessionId, string timeZone,
        CancellationToken cancellationToken)
    {
        var now = Now();
        var sessions = db.Sessions.Where(row => row.Id == sessionId && row.ExpiresAt > now);
        return await db.Accounts.Where(account => account.Id == accountId && sessions.Any(row => row.AccountId == account.Id))
            .ExecuteUpdateAsync(setters => setters.SetProperty(row => row.TimeZone, timeZone), cancellationToken) == 1;
    }

    internal async Task<IdentityError> DeleteAsync(string accountId, string sessionId, string browser, string id, string code,
        CancellationToken cancellationToken)
    {
        var client = secrets.BrowserDigest(browser);
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var now = Now();
        var account = await LiveSession(sessionId, client, now).Where(row => row.AccountId == accountId)
            .Select(row => row.Account).SingleOrDefaultAsync(cancellationToken);
        if (account is null)
            return IdentityError.AuthenticationRequired;

        var candidates = db.Challenges.Where(row => row.Purpose == ChallengePurpose.DeleteAccount &&
            row.AccountId == accountId && row.SessionId == sessionId && row.EmailDigest == account.EmailDigest);
        if (await ConsumeAsync(candidates, id, code, client, now, cancellationToken) is null)
        {
            await transaction.CommitAsync(cancellationToken);
            return IdentityError.InvalidChallenge;
        }

        await AccountPrivacy.EraseAsync(db, account.Id, cancellationToken);
        db.Deletions.Add(new DeletionTombstone(account.Id, now));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return IdentityError.None;
    }

    private async Task<EmailChallenge?> ConsumeAsync(IQueryable<EmailChallenge> candidates, string id, string code,
        string client, long now, CancellationToken cancellationToken)
    {
        var challenge = await candidates.SingleOrDefaultAsync(row => row.Id == id && row.ClientDigest == client &&
            row.Delivered && row.CodeDigest != null && row.EmailDigest != null && row.ExpiresAt > now &&
            row.Attempts < MaxAttempts, cancellationToken);
        if (challenge is null)
            return null;

        var matched = CryptographicOperations.FixedTimeEquals(challenge.CodeDigest!, secrets.CodeDigest(id, code));
        challenge.Attempts++;
        if (matched || challenge.Attempts == MaxAttempts)
            challenge.CodeDigest = null;
        await db.SaveChangesAsync(cancellationToken);
        return matched ? challenge : null;
    }

    private IQueryable<BrowserSession> LiveSession(string? sessionId, string client, long now) =>
        db.Sessions.AsNoTracking().Where(row => row.Id == sessionId && row.ClientDigest == client && row.ExpiresAt > now);

    private long Now() => time.GetUtcNow().ToUnixTimeMilliseconds();

    private static async Task<long> NextAllowedAsync(IQueryable<EmailChallenge> recent, int limit, long cooldown,
        CancellationToken cancellationToken)
    {
        var times = await recent.OrderByDescending(row => row.CreatedAt).Take(limit).Select(row => row.CreatedAt)
            .ToArrayAsync(cancellationToken);
        return Math.Max(times.Length > 0 ? times[0] + cooldown : 0, times.Length == limit ? times[^1] + Hour : 0);
    }
}

internal enum IdentityError
{
    None,
    AuthenticationRequired,
    InvalidChallenge,
    RateLimited,
    Unavailable
}

internal readonly record struct CodeIssue(string? ChallengeId = null, IdentityError Error = IdentityError.None, int RetryAfterSeconds = 0);
internal sealed record VerifiedIdentity(string Token, string TimeZone);
