using System.Collections.Concurrent;
using System.Diagnostics;
using System.Threading.RateLimiting;

namespace NomNomCam.Api.Inference;

internal sealed record InferenceLimits(TimeSpan Photo, TimeSpan Chat, TimeSpan Upload, TimeSpan Probe, TimeSpan Queue)
{
    internal static readonly InferenceLimits Default = new(TimeSpan.FromSeconds(120), TimeSpan.FromSeconds(45),
        TimeSpan.FromSeconds(20), TimeSpan.FromSeconds(4), TimeSpan.FromSeconds(2));
}

internal sealed class InferenceAdmission(TimeProvider clock, InferenceLimits limits) : IDisposable
{
    private readonly ConcurrencyLimiter host = new(new ConcurrencyLimiterOptions
    {
        PermitLimit = 2,
        QueueLimit = 2,
        QueueProcessingOrder = QueueProcessingOrder.OldestFirst
    });
    private readonly Dictionary<string, Account> accounts = new(StringComparer.Ordinal);
    private DateTimeOffset nextSweep;

    internal async Task<IDisposable> Enter(string owner, InferenceRoute? route, CancellationToken cancellation)
    {
        var now = clock.GetUtcNow();
        lock (accounts)
        {
            if (nextSweep <= now)
            {
                foreach (var key in accounts.Where(pair => !pair.Value.Active && pair.Value.End <= now)
                    .Select(pair => pair.Key).ToArray())
                    accounts.Remove(key);
                nextSweep = now.AddSeconds(15);
            }
            if (!accounts.TryGetValue(owner, out var account))
            {
                if (accounts.Count >= 4096)
                    throw new InferenceFailure(InferenceReason.Busy);
                accounts.Add(owner, account = new());
            }
            if (account.Active)
                throw new InferenceFailure(InferenceReason.Busy);
            if (account.End <= now)
            {
                account.End = now.AddMinutes(1);
                account.Inferences = account.Photos = account.Probes = 0;
            }
            if (route is null ? account.Probes >= 12
                : account.Inferences >= 8 || route == InferenceRoute.AnalyzePhoto && account.Photos >= 3)
                throw new InferenceFailure(InferenceReason.Quota);
            account.Active = true;
            if (route is null)
                account.Probes++;
            else
            {
                account.Inferences++;
                if (route == InferenceRoute.AnalyzePhoto)
                    account.Photos++;
            }
        }

        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            timeout.CancelAfter(limits.Queue);
            RateLimitLease lease;
            try
            {
                lease = await host.AcquireAsync(1, timeout.Token);
            }
            catch (OperationCanceledException) when (!cancellation.IsCancellationRequested)
            {
                throw new InferenceFailure(InferenceReason.Busy);
            }
            if (lease.IsAcquired)
                return new AdmissionLease(this, owner, lease);
            lease.Dispose();
            throw new InferenceFailure(InferenceReason.Busy);
        }
        catch
        {
            Release(owner);
            throw;
        }
    }

    private void Release(string owner)
    {
        lock (accounts)
            accounts[owner].Active = false;
    }

    public void Dispose() => host.Dispose();

    private sealed class Account
    {
        public DateTimeOffset End;
        public bool Active;
        public int Inferences, Photos, Probes;
    }

    private sealed class AdmissionLease(InferenceAdmission admission, string owner, RateLimitLease host) : IDisposable
    {
        private int disposed;
        public void Dispose()
        {
            if (Interlocked.Exchange(ref disposed, 1) != 0)
                return;
            host.Dispose();
            admission.Release(owner);
        }
    }
}

internal sealed class InferenceRuntime(InferenceProfiles profiles, ILocalInference provider, TimeProvider clock,
    ProposalContracts contracts, ILogger<InferenceRuntime> logger)
{
    private readonly ConcurrentDictionary<string, Breaker> breakers = new(StringComparer.Ordinal);

    internal void RequireConfigured(InferenceRoute route)
    {
        var state = profiles[route].Reason;
        if (state != InferenceReason.Ready)
            throw new InferenceFailure(state);
    }

    internal async Task<T> Run<T>(InferenceRoute route, string requestId,
        Func<ILocalInference, OllamaProfile, CancellationToken, Task<T>> action,
        CancellationToken cancellation, CancellationToken disconnected)
    {
        RequireConfigured(route);
        var (profile, capability, _) = profiles[route];
        var breaker = breakers.GetOrAdd(profile!.Name, _ => new Breaker());
        var started = Stopwatch.GetTimestamp();
        var outcome = InferenceReason.Ready;
        bool? probe = null;
        bool cancelled = false;
        try
        {
            probe = breaker.Enter(clock.GetUtcNow());
            await provider.Qualify(profile, capability, cancellation);
            var value = await action(provider, profile, cancellation);
            cancellation.ThrowIfCancellationRequested();
            return value;
        }
        catch (OperationCanceledException) when (!disconnected.IsCancellationRequested)
        {
            outcome = InferenceReason.Timeout;
            throw new InferenceFailure(outcome);
        }
        catch (OperationCanceledException)
        {
            cancelled = true;
            throw;
        }
        catch (InferenceFailure error)
        {
            outcome = error.Reason;
            throw;
        }
        finally
        {
            if (probe is bool isProbe)
                breaker.Exit(clock.GetUtcNow(), isProbe, cancelled, outcome is InferenceReason.Unavailable or InferenceReason.Timeout);
            logger.LogInformation("Local inference {SchemaVersion} {Model} {Outcome} in {ElapsedMs} ms (request {RequestId}).",
                contracts.Version(route), profile.Model, cancelled ? "disconnected" : InferenceStatus.For(outcome).Code,
                (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds, requestId);
        }
    }

    private sealed class Breaker
    {
        private readonly object gate = new();
        private int failures;
        private bool probing;
        private DateTimeOffset? until;

        public bool Enter(DateTimeOffset now)
        {
            lock (gate)
            {
                if (until is null)
                    return false;
                if (until > now || probing)
                    throw new InferenceFailure(InferenceReason.Unavailable);
                probing = true;
                return true;
            }
        }

        public void Exit(DateTimeOffset now, bool probe, bool cancelled, bool failed)
        {
            lock (gate)
            {
                if (probe)
                    probing = false;
                else if (until is not null)
                    return;
                if (cancelled)
                    return;
                if (!failed)
                {
                    failures = 0;
                    until = null;
                }
                else if (++failures >= 3)
                    until = now.AddSeconds(30);
            }
        }
    }
}
