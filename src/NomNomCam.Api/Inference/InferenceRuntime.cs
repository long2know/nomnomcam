using System.Collections.Concurrent;
using System.Diagnostics;
using System.Threading.RateLimiting;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Identity;

namespace NomNomCam.Api.Inference;

internal sealed record InferenceLimits(TimeSpan Photo, TimeSpan Chat, TimeSpan Upload, TimeSpan Probe, TimeSpan Queue)
{
    internal TimeSpan InitialMeal { get; init; } = TimeSpan.FromSeconds(120);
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

    internal Task<IDisposable> Enter(string owner, InferenceRoute? route, CancellationToken cancellation) =>
        Enter(owner, route is null,
            route is InferenceRoute.AnalyzePhoto or InferenceRoute.ReadMenuPhoto or InferenceRoute.ReadRecipePhoto or InferenceRoute.ReviewComparison,
            cancellation);

    internal Task<IDisposable> EnterResearch(string owner, CancellationToken cancellation) =>
        Enter(owner, probe: false, photo: false, cancellation);

    private async Task<IDisposable> Enter(string owner, bool probe, bool photo, CancellationToken cancellation)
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
            if (probe ? account.Probes >= 12
                : account.Inferences >= 8 || photo && account.Photos >= 3)
                throw new InferenceFailure(InferenceReason.Quota);
            account.Active = true;
            if (probe)
                account.Probes++;
            else
            {
                account.Inferences++;
                if (photo)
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

internal interface IHostedInferenceRequest : IAsyncDisposable
{
    Task<string> Complete(InferenceSelection selection, InferencePrompt prompt, CancellationToken cancellation);
}

internal sealed class InferenceRuntime(InferenceProfiles profiles, ILocalInference provider, TimeProvider clock,
    ProposalContracts contracts, InferencePrompts prompts, CopilotInference copilot, AzureChatSettings azure, ILogger<InferenceRuntime> logger)
{
    private readonly ConcurrentDictionary<string, Breaker> breakers = new(StringComparer.Ordinal);

    internal void RequireConfigured(InferenceRoute route, InferenceSelection? selection, string owner, string? expectedLocalModel = null)
    {
        if (expectedLocalModel is not null && (selection is not null ||
            route is not (InferenceRoute.AnalyzePhoto or InferenceRoute.ReviewComparison or InferenceRoute.ProposeEdit) ||
            expectedLocalModel != profiles[route].Profile?.Model))
            throw new DiaryFailure(412, "local_model_changed", "Check the local model and review a new plan. Nothing was generated.");
        if (selection is not null)
        {
            if (selection.IsAzure) RequireAzure(route, selection);
            else copilot.RequireConfigured(selection.Source, owner);
            return;
        }
        RequireLocal(route);
    }

    private void RequireLocal(InferenceRoute route)
    {
        var state = profiles[route].Reason;
        if (state != InferenceReason.Ready)
            throw new InferenceFailure(state);
    }

    internal Task<T> Run<T>(InferenceRoute route, string requestId,
        Func<ILocalInference, OllamaProfile, CancellationToken, Task<T>> action,
        CancellationToken cancellation, CancellationToken disconnected) =>
        RunCore(route, requestId, null, ct => CallLocal(route, action, ct, disconnected),
            static (value, _) => Task.FromResult(value), cancellation, disconnected);

    private void RequireAzure(InferenceRoute route, InferenceSelection selection)
    {
        if (route is not (InferenceRoute.AnalyzePhoto or InferenceRoute.ReviewComparison or InferenceRoute.ProposeEdit or
            InferenceRoute.InterpretMeal or InferenceRoute.DescribeMeal or InferenceRoute.RefineMeal or InferenceRoute.ReviewContextPortion))
            throw InferenceSelection.Invalid();
        azure.Require(selection);
    }

    internal async Task<IHostedInferenceRequest?> Open(InferenceRoute route, InferenceSelection? selection, IServiceProvider services,
        string owner, CancellationToken cancellation)
    {
        if (selection is null)
            return null;
        if (selection.IsAzure)
        {
            RequireAzure(route, selection);
            var session = services.GetRequiredService<LiveNotebookSession>();
            var http = services.GetRequiredService<IHttpClientFactory>().CreateClient(AzureChatRequest.ClientName);
            return new AzureChatRequest(azure, http, ct => session.RequireOwnerAsync(owner, ct),
                photo: route is InferenceRoute.AnalyzePhoto or InferenceRoute.ReviewComparison);
        }
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(CopilotInference.CatalogTimeout);
        var client = await copilot.Open(services, owner, selection.Source, timeout.Token);
        try
        {
            client.Model(selection, CopilotInference.NeedsVision(route));
            return client;
        }
        catch
        {
            await client.DisposeAsync();
            throw;
        }
    }

    internal Task<TResult> Run<TResult>(InferenceRoute route, string requestId, InferenceSelection? selection,
        IHostedInferenceRequest? hosted, Func<ILocalInference, OllamaProfile, CancellationToken, Task<string>> local,
        Func<InferencePrompts, InferencePrompt> prompt, Func<string, CancellationToken, Task<TResult>> complete,
        CancellationToken cancellation, CancellationToken disconnected) =>
        RunCore(route, requestId, selection, selection is null ? ct => CallLocal(route, local, ct, disconnected)
            : ct => (hosted ?? throw new InferenceFailure(InferenceReason.Unavailable)).Complete(selection, prompt(prompts), ct),
            complete, cancellation, disconnected);

    private Task<T> CallLocal<T>(InferenceRoute route, Func<ILocalInference, OllamaProfile, CancellationToken, Task<T>> action,
        CancellationToken cancellation, CancellationToken disconnected)
    {
        RequireLocal(route);
        var (profile, capability, _) = profiles[route];
        return CallProvider(profile!, capability, action, cancellation, disconnected);
    }

    private async Task<TResult> RunCore<T, TResult>(InferenceRoute route, string requestId, InferenceSelection? selection,
        Func<CancellationToken, Task<T>> action, Func<T, CancellationToken, Task<TResult>> complete,
        CancellationToken cancellation, CancellationToken disconnected)
    {
        var started = Stopwatch.GetTimestamp();
        var outcome = "failed";
        InferenceOutputStage? outputStage = null;
        try
        {
            var value = await action(cancellation);
            var result = await complete(value, cancellation);
            cancellation.ThrowIfCancellationRequested();
            outcome = InferenceStatus.For(InferenceReason.Ready).Code;
            return result;
        }
        catch (OperationCanceledException) when (!disconnected.IsCancellationRequested)
        {
            outcome = InferenceStatus.For(InferenceReason.Timeout).Code;
            throw new InferenceFailure(InferenceReason.Timeout);
        }
        catch (OperationCanceledException)
        {
            outcome = "disconnected";
            throw;
        }
        catch (InferenceFailure error)
        {
            outcome = InferenceStatus.For(error.Reason).Code;
            outputStage = error.OutputStage;
            throw;
        }
        catch (DiaryFailure error)
        {
            outcome = error.Code;
            throw;
        }
        finally
        {
            var elapsed = (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds;
            const string metrics = " inference {SchemaVersion} {Outcome} (output stage {OutputStage}) in {ElapsedMs} ms (request {RequestId}).";
            if (selection is null)
                logger.LogInformation("Local" + metrics, contracts.Version(route), outcome, outputStage, elapsed, requestId);
            else if (selection.IsAzure)
                logger.LogInformation("Azure OpenAI" + metrics, contracts.Version(route), outcome, outputStage, elapsed, requestId);
            else
                logger.LogInformation("GitHub Copilot" + metrics, contracts.Version(route), outcome, outputStage, elapsed, requestId);
        }
    }

    private async Task<T> CallProvider<T>(OllamaProfile profile, InferenceCapability capability,
        Func<ILocalInference, OllamaProfile, CancellationToken, Task<T>> action,
        CancellationToken cancellation, CancellationToken disconnected)
    {
        var breaker = breakers.GetOrAdd(profile.Name, _ => new Breaker());
        var probe = breaker.Enter(clock.GetUtcNow());
        var cancelled = false;
        var failed = false;
        try
        {
            await provider.Qualify(profile, capability, cancellation);
            var value = await action(provider, profile, cancellation);
            cancellation.ThrowIfCancellationRequested();
            return value;
        }
        catch (OperationCanceledException)
        {
            cancelled = disconnected.IsCancellationRequested;
            failed = !cancelled;
            throw;
        }
        catch (InferenceFailure error)
        {
            failed = error.Reason is InferenceReason.Unavailable or InferenceReason.Timeout;
            throw;
        }
        finally
        {
            breaker.Exit(clock.GetUtcNow(), probe, cancelled, failed);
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
