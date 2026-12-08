using System.Text.Json;
using NomNomCam.Api.Diary;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record InferenceAvailability(InferenceStatus AnalyzePhoto, InferenceStatus ProposeEdit);

internal static partial class InferenceEndpoints
{
    private const int MaxChatBytes = 8 * 1024;
    private const int MaxMessage = 600;

    internal static void AddLocalInference(this IServiceCollection services)
    {
        services.AddSingleton(sp => new InferenceProfiles(sp.GetRequiredService<IConfiguration>()));
        services.AddSingleton<ProposalContracts>();
        services.AddSingleton<ProposalProof>();
        services.AddSingleton(InferenceLimits.Default);
        services.AddSingleton<InferenceAdmission>();
        services.AddSingleton<InferenceRuntime>();
        services.AddSingleton<ILocalInference>(sp =>
            new OllamaAdapter(OllamaAdapter.CreateClient(), sp.GetRequiredService<ProposalContracts>()));
    }

    internal static void MapLocalInference(this RouteGroupBuilder api)
    {
        api.MapGet("/inference/availability", Availability);
        api.MapPost("/inference/menu-photo", ReadMenuPhoto);
        MapRecipeIntake(api);
        api.MapPost("/drafts/{draftId}/analyze", Analyze);
        api.MapPost("/drafts/{draftId}/chat", Chat);
    }

    private static Task<IResult> Availability(HttpContext http, InferenceProfiles profiles, InferenceRuntime runtime,
        InferenceAdmission admission, InferenceLimits limits) => DiaryEndpoints.Handle(http, async (owner, disconnected) =>
    {
        RejectQuery(http);
        const InferenceRoute photo = InferenceRoute.AnalyzePhoto;
        const InferenceRoute chat = InferenceRoute.ProposeEdit;
        if (profiles[photo].Reason != InferenceReason.Ready && profiles[chat].Reason != InferenceReason.Ready)
            return Results.Ok(new InferenceAvailability(InferenceStatus.For(profiles[photo].Reason),
                InferenceStatus.For(profiles[chat].Reason)));

        try
        {
            using var lease = await admission.Enter(owner, null, disconnected);
            return Results.Ok(new InferenceAvailability(await Probe(photo), await Probe(chat)));
        }
        catch (InferenceFailure error)
        {
            throw Problem(http, error.Reason);
        }

        async Task<InferenceStatus> Probe(InferenceRoute route)
        {
            using var timeout = Deadline(disconnected, limits.Probe);
            try
            {
                return await runtime.Run(route, http.TraceIdentifier,
                    (_, _, _) => Task.FromResult(InferenceStatus.For(InferenceReason.Ready)),
                    timeout.Token, disconnected);
            }
            catch (InferenceFailure error)
            {
                return InferenceStatus.For(error.Reason);
            }
        }
    });

    private static Task<IResult> Analyze(HttpContext http, string draftId, DiaryStore store, InferenceRuntime runtime,
        InferenceAdmission admission, InferenceLimits limits, ProposalContracts contracts, ProposalProof proofs) =>
        ForDraft(http, draftId, InferenceRoute.AnalyzePhoto, store, runtime, admission, limits.Photo,
            async (owner, draft, cancellation, disconnected) =>
            {
                const InferenceRoute route = InferenceRoute.AnalyzePhoto;
                using var upload = await ReadInput(http, limits.Upload, cancellation, disconnected, PhotoUpload.Read);
                CheckRevision(draft, upload.BaseRevision);
                if (draft.Document.Items.Count == 100)
                    return Reply(contracts, proofs, route, owner, draft, ProposalPlan<PhotoProposalV1>.Clarify(
                        new("draft_item_limit", "This draft already has 100 items.")));

                var photo = upload.Sanitize(cancellation);
                return await runtime.Run(route, http.TraceIdentifier,
                    (provider, profile, ct) => provider.AnalyzePhoto(profile, photo,
                        new PhotoContext(Math.Min(24, 100 - draft.Document.Items.Count)), ct),
                    async (output, ct) =>
                    {
                        await Recheck(store, owner, draft, ct);
                        return Reply(contracts, proofs, route, owner, draft,
                            ProposalPlanner.Photo(draft.Document, contracts.Read<PhotoProposalV1>(route, output)));
                    },
                    cancellation, disconnected);
            });

    private static Task<IResult> Chat(HttpContext http, string draftId, DiaryStore store, InferenceRuntime runtime,
        InferenceAdmission admission, InferenceLimits limits, ProposalContracts contracts, ProposalProof proofs) =>
        ForDraft(http, draftId, InferenceRoute.ProposeEdit, store, runtime, admission, limits.Chat,
            async (owner, draft, cancellation, disconnected) =>
            {
                const InferenceRoute route = InferenceRoute.ProposeEdit;
                var input = await ReadInput(http, TimeSpan.FromSeconds(8), cancellation, disconnected, ReadChat);
                CheckRevision(draft, input.BaseRevision);
                var basis = input.SourceProposal is { } source ? proofs.Rehydrate(source, owner, draft) : draft.Document;
                var (scope, question) = EditScoping.Resolve(input, basis);
                if (scope is null)
                    return Reply(contracts, proofs, route, owner, draft, ProposalPlan<EditProposalV1>.Clarify(question!));
                return await runtime.Run(route, http.TraceIdentifier,
                    (provider, profile, ct) => provider.ProposeEdit(profile, basis with { Metadata = null },
                        input.Message, scope, ct),
                    async (output, ct) =>
                    {
                        await Recheck(store, owner, draft, ct);
                        return Reply(contracts, proofs, route, owner, draft,
                            ProposalPlanner.Edit(basis, scope, input.Message, contracts.Read<EditProposalV1>(route, output)), basis);
                    },
                    cancellation, disconnected);
            });

    private static Task<IResult> ForDraft(HttpContext http, string draftId, InferenceRoute route, DiaryStore store,
        InferenceRuntime runtime, InferenceAdmission admission, TimeSpan total,
        Func<string, Draft, CancellationToken, CancellationToken, Task<IResult>> action) =>
        DiaryEndpoints.Handle(http, async (owner, disconnected) =>
        {
            RejectQuery(http);
            using var deadline = Deadline(disconnected, total);
            try
            {
                var draft = await store.GetDraftAsync(owner, DiaryEndpoints.ResourceId(draftId), deadline.Token);
                runtime.RequireConfigured(route);
                using var lease = await admission.Enter(owner, route, deadline.Token);
                var result = await action(owner, draft, deadline.Token, disconnected);
                deadline.Token.ThrowIfCancellationRequested();
                return result;
            }
            catch (InferenceFailure error)
            {
                var photoOutput = route == InferenceRoute.AnalyzePhoto && error.Reason == InferenceReason.InvalidOutput
                    ? error.OutputStage : null;
                throw Problem(http, error.Reason, photoOutput);
            }
            catch (OperationCanceledException) when (!disconnected.IsCancellationRequested)
            {
                throw Problem(http, InferenceReason.Timeout);
            }
        });

    private static async Task<T> ReadInput<T>(HttpContext http, TimeSpan limit, CancellationToken cancellation,
        CancellationToken disconnected, Func<HttpRequest, CancellationToken, Task<T>> read)
    {
        using var timeout = Deadline(cancellation, limit);
        try
        {
            return await read(http.Request, timeout.Token);
        }
        catch (BadHttpRequestException error) when (error.StatusCode == 408)
        {
            throw SlowInput();
        }
        catch (Exception error) when (!disconnected.IsCancellationRequested && timeout.IsCancellationRequested &&
            error is OperationCanceledException or IOException)
        {
            throw SlowInput();
        }
    }

    private static async Task<ChatInput> ReadChat(HttpRequest request, CancellationToken cancellation)
    {
        if (!request.HasJsonContentType())
            throw new DiaryFailure(415, "unsupported_media_type", "Send the message and baseRevision as JSON.");
        const int maxBytes = DiaryEndpoints.MaxBodyBytes;
        if (request.ContentLength > maxBytes)
            throw ChatTooLarge();
        PhotoUpload.BoundBody(request, maxBytes);
        try
        {
            using var bytes = new MemoryStream();
            if (!await BoundedRead.Copy(request.Body, bytes, maxBytes, cancellation))
                throw ChatTooLarge();
            using var json = JsonDocument.Parse(bytes.GetBuffer().AsMemory(0, (int)bytes.Length),
                new JsonDocumentOptions { MaxDepth = ProposalContracts.StrictJson.MaxDepth, AllowDuplicateProperties = false });
            var sourceKind = json.RootElement.ValueKind == JsonValueKind.Object &&
                json.RootElement.TryGetProperty("sourceProposal", out var source) ? source.ValueKind : JsonValueKind.Undefined;
            if (bytes.Length > MaxChatBytes && sourceKind != JsonValueKind.Object)
                throw ChatTooLarge();
            if (sourceKind is not (JsonValueKind.Undefined or JsonValueKind.Object))
                throw InvalidChat();
            var input = json.RootElement.Deserialize<ChatInput>(ProposalContracts.StrictJson);
            if (input is null || input.BaseRevision < 1 || string.IsNullOrWhiteSpace(input.Message) ||
                input.Message.Length > MaxMessage || input.Message.Any(c => char.IsControl(c) && c is not ('\t' or '\n' or '\r')))
                throw InvalidChat();
            return input;
        }
        catch (JsonException)
        {
            throw InvalidChat();
        }
        catch (BadHttpRequestException error) when (error.StatusCode == 413)
        {
            throw ChatTooLarge();
        }
    }

    private static IResult Reply<T>(ProposalContracts contracts, ProposalProof proofs, InferenceRoute route, string owner,
        Draft draft, ProposalPlan<T> plan, DiaryDocument? basis = null) where T : class
    {
        var version = contracts.Version(route);
        if (plan.Document is not { } document)
            return Results.Ok(new DraftProposal<T>(version, draft.Revision, "clarification", null, null, null, null, plan.Question));

        try
        {
            var (authored, preview, rows) = ProposalProof.Author(document, basis ?? draft.Document, draft.Document, plan.Estimates);
            return Results.Ok(new DraftProposal<T>(version, draft.Revision, "proposal", plan.Proposal,
                preview, authored, proofs.Issue(owner, draft, authored, rows), null));
        }
        catch (DiaryValidationException)
        {
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);
        }
    }

    private static async Task Recheck(DiaryStore store, string owner, Draft draft, CancellationToken cancellation) =>
        CheckRevision(await store.GetDraftAsync(owner, draft.DraftId, cancellation), draft.Revision);

    private static void CheckRevision(Draft draft, int revision)
    {
        if (draft.Revision != revision)
            throw DiaryFailure.RevisionConflict();
    }

    private static void RejectQuery(HttpContext http)
    {
        if (http.Request.QueryString.HasValue)
            throw new DiaryFailure(400, "invalid_request", "This route does not accept query parameters.");
    }

    private static DiaryFailure InvalidChat() => new(400, "invalid_request",
        "Send a positive baseRevision, a message of at most 600 characters, and optional row context or source proposal.");

    private static DiaryFailure ChatTooLarge() => new(413, "request_too_large",
        "Chat requests are limited to 8 KiB without a source proposal and 256 KiB with one.");

    private static DiaryFailure SlowInput() =>
        new(408, "ai_input_timeout", "Sending the request took too long. Try again or keep editing manually.");

    private static DiaryFailure Problem(HttpContext http, InferenceReason reason, InferenceOutputStage? photoOutput = null)
    {
        if (reason is InferenceReason.Busy or InferenceReason.Quota)
            http.Response.Headers.RetryAfter = reason == InferenceReason.Quota ? "60" : "2";
        var status = InferenceStatus.For(reason);
        const string photoType = "urn:nomnomcam:problem:photo-review-";
        var (type, guidance) = photoOutput switch
        {
            InferenceOutputStage.ResponseLimit or InferenceOutputStage.EnvelopeJson or InferenceOutputStage.Envelope =>
                (photoType + "model-response", "The local model returned an unexpected reply. Keep editing manually, or ask the notebook operator to check photo model compatibility."),
            InferenceOutputStage.Truncated =>
                (photoType + "truncated", "The local model stopped before finishing the review. Try a photo of just one plate, or keep editing manually."),
            InferenceOutputStage.ProposalLimit or InferenceOutputStage.ProposalJson or InferenceOutputStage.Schema or InferenceOutputStage.Semantic =>
                (photoType + "invalid-proposal", "The model’s suggestions didn’t pass review. Nothing was added. Try a clear photo of one plate, or keep editing manually."),
            _ => ((string?)null, status.Guidance)
        };
        return new(reason switch
        {
            InferenceReason.Quota => 429,
            InferenceReason.InvalidOutput => 502,
            InferenceReason.Timeout => 504,
            _ => 503
        }, status.Code, guidance, type);
    }

    private static CancellationTokenSource Deadline(CancellationToken cancellation, TimeSpan elapsed)
    {
        var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        linked.CancelAfter(elapsed);
        return linked;
    }
}
