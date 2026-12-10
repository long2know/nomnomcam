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
        AddFoodResearch(services);
        AzureChatRequest.Register(services);
        services.AddSingleton(sp => new InferenceProfiles(sp.GetRequiredService<IConfiguration>()));
        services.AddSingleton<ProposalContracts>();
        services.AddSingleton<InferencePrompts>();
        services.AddSingleton<ICopilotSdk, CopilotSdk>();
        services.AddSingleton<CopilotInference>();
        services.AddSingleton<ProposalProof>();
        services.AddSingleton(InferenceLimits.Default);
        services.AddSingleton<InferenceAdmission>();
        services.AddSingleton<InferenceRuntime>();
        services.AddSingleton<ILocalInference>(sp =>
            new OllamaAdapter(OllamaAdapter.CreateClient(), sp.GetRequiredService<ProposalContracts>()));
    }

    internal static void MapLocalInference(this RouteGroupBuilder api)
    {
        MapFoodResearch(api);
        api.MapGet("/inference/availability", Availability);
        api.MapGet("/inference/azure-chat", (HttpContext http, AzureChatSettings azure) =>
            DiaryEndpoints.Handle(http, (_, _) =>
            {
                RejectQuery(http);
                if (InferenceSelection.Read(http.Request.Headers) is not null || http.Request.Headers.ContainsKey(InferenceSelection.LocalHeader))
                    throw InferenceSelection.Invalid();
                return Task.FromResult<IResult>(Results.Ok(azure.Status));
            }));
        api.MapGet("/account/copilot/models", CopilotModels);
        api.MapPost("/inference/menu-photo", ReadMenuPhoto);
        MapRecipeIntake(api);
        api.MapPost("/inference/food-aliases", SuggestFoodAliases);
        api.MapPost("/drafts/{draftId}/analyze", Analyze).WithMetadata(new InferenceSelection.AzureChatRoute());
        api.MapPost("/drafts/{draftId}/review-comparison", ReviewComparison).WithMetadata(new InferenceSelection.AzureChatRoute());
        api.MapPost("/drafts/{draftId}/nutrition-review", ReviewNutrition);
        api.MapPost("/drafts/{draftId}/chat", Chat).WithMetadata(new InferenceSelection.AzureChatRoute());
        api.MapPost("/drafts/{draftId}/meal-chat", MealChat).WithMetadata(new InferenceSelection.AzureChatRoute());
    }

    private static Task<IResult> CopilotModels(HttpContext http, CopilotInference copilot, InferenceAdmission admission) =>
        DiaryEndpoints.Handle(http, async (owner, disconnected) =>
        {
            RejectQuery(http);
            return await CopilotProbe(http, owner, InferenceSelection.SourceOnly(http.Request.Headers), disconnected,
                copilot, admission, catalog => catalog.Catalog());
        });

    private static async Task<IResult> CopilotProbe<T>(HttpContext http, string owner, string source, CancellationToken disconnected,
        CopilotInference copilot, InferenceAdmission admission, Func<CopilotRequest, T> result)
    {
        copilot.RequireConfigured(source, owner);
        using var timeout = Deadline(disconnected, CopilotInference.CatalogTimeout);
        try
        {
            using var lease = await admission.Enter(owner, null, timeout.Token);
            await using var catalog = await copilot.Open(http.RequestServices, owner, source, timeout.Token);
            timeout.Token.ThrowIfCancellationRequested();
            return Results.Ok(result(catalog));
        }
        catch (InferenceFailure error)
        {
            throw Problem(http, error.Reason, hosted: true);
        }
        catch (OperationCanceledException) when (!disconnected.IsCancellationRequested)
        {
            throw Problem(http, InferenceReason.Timeout, hosted: true);
        }
    }

    private static Task<IResult> Availability(HttpContext http, InferenceProfiles profiles, InferenceRuntime runtime,
        CopilotInference copilot, InferenceAdmission admission, InferenceLimits limits) => DiaryEndpoints.Handle(http, async (owner, disconnected) =>
    {
        RejectQuery(http);
        if (InferenceSelection.Read(http.Request.Headers) is { } selection)
            return await CopilotProbe(http, owner, selection.Source, disconnected, copilot, admission, catalog =>
            {
                var model = catalog.Model(selection, vision: false);
                var ready = InferenceStatus.For(InferenceReason.Ready);
                var vision = CopilotRequest.VisionRequired();
                return new InferenceAvailability(model.Info.SupportsVision
                    ? ready : new(false, vision.Code, vision.Detail!), ready);
            });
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
                    (_, profile, _) => Task.FromResult(InferenceStatus.For(InferenceReason.Ready) with { LocalModel = profile.Model }),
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
            async (owner, draft, selection, cancellation, disconnected) =>
            {
                const InferenceRoute route = InferenceRoute.AnalyzePhoto;
                using var upload = await ReadInput(http, limits.Upload, cancellation, disconnected, PhotoUpload.Read);
                CheckRevision(draft, upload.BaseRevision);
                await using var hosted = await runtime.Open(route, selection, http.RequestServices, owner, cancellation);
                if (draft.Document.Items.Count == 100)
                    return Reply(contracts, proofs, route, owner, draft, ProposalPlan<PhotoProposalV1>.Clarify(
                        new("draft_item_limit", "This draft already has 100 items.")));

                var photo = upload.Sanitize(cancellation);
                if (hosted is not null) await Recheck(store, owner, draft, cancellation);
                var context = new PhotoContext(Math.Min(24, 100 - draft.Document.Items.Count));
                return await runtime.Run(route, http.TraceIdentifier, selection, hosted,
                    (provider, profile, ct) => provider.AnalyzePhoto(profile, photo, context, ct),
                    prompts => prompts.AnalyzePhoto(photo, context),
                    async (output, ct) =>
                    {
                        await Recheck(store, owner, draft, ct);
                        return Reply(contracts, proofs, route, owner, draft,
                            ProposalPlanner.Photo(draft.Document, contracts.Read<PhotoProposalV1>(route, output)),
                            photoBasis: ProposalProof.PhotoBasis(owner, draft, photo.Span), hosted: selection?.Provenance);
                    },
                    cancellation, disconnected);
            });

    private static Task<IResult> Chat(HttpContext http, string draftId, DiaryStore store, InferenceRuntime runtime,
        InferenceAdmission admission, InferenceLimits limits, ProposalContracts contracts, ProposalProof proofs) =>
        ForDraft(http, draftId, InferenceRoute.ProposeEdit, store, runtime, admission, limits.Chat,
            async (owner, draft, selection, cancellation, disconnected) =>
            {
                const InferenceRoute route = InferenceRoute.ProposeEdit;
                var input = await ReadInput(http, TimeSpan.FromSeconds(8), cancellation, disconnected, ReadChat);
                CheckRevision(draft, input.BaseRevision);
                var expires = DateTimeOffset.MaxValue;
                var basis = input.SourceProposal is { } source ? proofs.Rehydrate(source, owner, draft, null, out expires) : draft.Document;
                var (scope, question) = EditScoping.Resolve(input, basis);
                var dialogue = scope is null && question is null ? new MealDialogue(basis, input) : null;
                await using var hosted = await runtime.Open(route, selection, http.RequestServices, owner, cancellation);
                if (hosted is not null) await CheckCurrent(cancellation);
                if (question is not null || dialogue?.Immediate is not null)
                    return Reply(contracts, proofs, route, owner, draft,
                        dialogue?.Immediate ?? ProposalPlan<EditProposalV1>.Clarify(question!));
                var context = basis with { Metadata = null };
                return await runtime.Run(dialogue is null ? route : InferenceRoute.InterpretMeal, http.TraceIdentifier, selection, hosted,
                    async (provider, profile, ct) =>
                    {
                        await CheckCurrent(ct);
                        return dialogue is not null ? await provider.InterpretMeal(profile, dialogue.Turn, ct)
                            : await provider.ProposeEdit(profile, context, input.Message, scope!, ct);
                    },
                    prompts => dialogue is not null ? prompts.InterpretMeal(selection is { IsAzure: true } ? MealIntakePlanner.Project(dialogue.Turn) : dialogue.Turn)
                        : prompts.ProposeEdit(context, input.Message, scope!),
                    async (output, ct) =>
                    {
                        await CheckCurrent(ct);
                        var plan = dialogue is not null ? dialogue.Read(contracts, output)
                            : ProposalPlanner.Edit(basis, scope!, input.Message, contracts.Read<EditProposalV1>(route, output));
                        return Reply(contracts, proofs, route, owner, draft, plan, basis, hosted: selection?.Provenance);
                    },
                    cancellation, disconnected);

                async Task CheckCurrent(CancellationToken ct)
                {
                    await Recheck(store, owner, draft, ct);
                    proofs.RequireUnexpired(expires);
                }
            });

    private static Task<IResult> ForDraft(HttpContext http, string draftId, InferenceRoute route, DiaryStore store,
        InferenceRuntime runtime, InferenceAdmission admission, TimeSpan total,
        Func<string, Draft, InferenceSelection?, CancellationToken, CancellationToken, Task<IResult>> action,
        bool requireHostedSource = false) =>
        DiaryEndpoints.Handle(http, async (owner, disconnected) =>
        {
            RejectQuery(http);
            using var deadline = Deadline(disconnected, total);
            InferenceSelection? selection = null;
            try
            {
                var draft = await store.GetDraftAsync(owner, DiaryEndpoints.ResourceId(draftId), deadline.Token);
                selection = InferenceSelection.Read(http.Request.Headers);
                var headers = http.Request.Headers;
                if (requireHostedSource && selection is { IsAzure: false } && !headers.ContainsKey(InferenceSelection.SourceHeader))
                    throw new DiaryFailure(400, "invalid_inference_selection", "Select the exact GitHub Copilot connection and model for this meal chat.");
                runtime.RequireConfigured(route, selection, owner, headers.TryGetValue(InferenceSelection.LocalHeader, out var tag)
                    ? tag.ToString() : null);
                using var lease = await admission.Enter(owner, route, deadline.Token);
                var result = await action(owner, draft, selection, deadline.Token, disconnected);
                deadline.Token.ThrowIfCancellationRequested();
                return result;
            }
            catch (InferenceFailure error)
            {
                var photoOutput = route == InferenceRoute.AnalyzePhoto && error.Reason == InferenceReason.InvalidOutput
                    ? error.OutputStage : null;
                throw Problem(http, error.Reason, photoOutput, selection?.ProviderName);
            }
            catch (OperationCanceledException) when (!disconnected.IsCancellationRequested)
            {
                throw Problem(http, InferenceReason.Timeout, null, selection?.ProviderName);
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

    private static async Task<T> ReadPrivateJson<T>(HttpRequest request, int maxBytes, CancellationToken cancellation,
        Func<T, int>? bodyLimit = null) where T : class
    {
        if (!request.HasJsonContentType())
            throw new DiaryFailure(415, "unsupported_media_type", "Send the request as JSON.");
        if (request.ContentLength > maxBytes)
            throw TooLarge();
        PhotoUpload.BoundBody(request, maxBytes);
        try
        {
            using var bytes = new MemoryStream();
            if (!await BoundedRead.Copy(request.Body, bytes, maxBytes, cancellation))
                throw TooLarge();
            var input = JsonSerializer.Deserialize<T>(bytes.GetBuffer().AsSpan(0, (int)bytes.Length), ProposalContracts.StrictJson)
                ?? throw Invalid();
            return bodyLimit is not null && bytes.Length > bodyLimit(input) ? throw TooLarge() : input;
        }
        catch (JsonException)
        {
            throw Invalid();
        }
        catch (BadHttpRequestException error) when (error.StatusCode == 413)
        {
            throw TooLarge();
        }

        static DiaryFailure Invalid() => new(400, "invalid_request", "The JSON body does not match the request schema.");
        static DiaryFailure TooLarge() => new(413, "request_too_large", "The request exceeds the size limit.");
    }

    private static Task<ChatInput> ReadChat(HttpRequest request, CancellationToken cancellation) =>
        ReadChatBody<ChatInput>(request, cancellation);

    private static async Task<T> ReadChatBody<T>(HttpRequest request, CancellationToken cancellation) where T : class, IChatMessage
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
            var input = json.RootElement.Deserialize<T>(ProposalContracts.StrictJson);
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
        Draft draft, ProposalPlan<T> plan, DiaryDocument? basis = null, string? photoBasis = null, HostedProvenance? hosted = null) where T : class
    {
        var version = contracts.Version(route);
        if (plan.Answer is { } answer)
            return Results.Ok(new DraftProposal<T>(version, draft.Revision, "answer", null, null, null, null, null, answer, hosted));
        if (plan.Document is not { } document)
            return Results.Ok(new DraftProposal<T>(version, draft.Revision, "clarification", null, null, null, null, plan.Question, Hosted: hosted));

        try
        {
            var (authored, preview, rows) = ProposalProof.Author(document, basis ?? draft.Document, draft.Document, plan.Estimates);
            SignedPortionReview? alternative = null;
            if (plan.Proposal is IntakeChange { Kind: "initialItems" } && plan.Suggestions is { Count: > 0 } assumptions)
            {
                // Start with the newly authored IDs; rebase to the persisted draft for PATCH.
                // Both choices are complete, distinct signed pairs. Neither issues a photo proof.
                var inputs = preview.Items.Select((item, index) => assumptions.TryGetValue(index, out var choice)
                    ? ProposalPlanner.Editable(item) with { Portion = choice.Portion, EstimateBasis = choice.Basis }
                    : ProposalPlanner.Editable(item)).ToArray();
                var (alternate, shown, evidence) = ProposalProof.Author(ProposalPlanner.Document(preview, inputs),
                    preview, draft.Document, plan.Estimates);
                alternative = new(shown, alternate, proofs.Issue(owner, draft, alternate, evidence));
            }
            return Results.Ok(new DraftProposal<T>(version, draft.Revision, "proposal", plan.Proposal,
                preview, authored, proofs.Issue(owner, draft, authored, rows, photoBasis), null, Hosted: hosted, SuggestedPortions: alternative));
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
        if (HttpMethods.IsGet(http.Request.Method) &&
            http.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpRequestBodyDetectionFeature>()?.CanHaveBody == true)
            throw new DiaryFailure(400, "invalid_request", "This route does not accept a request body.");
    }

    private static DiaryFailure InvalidChat() => new(400, "invalid_request",
        "Send a positive baseRevision, a message of at most 600 characters, and optional row context or source proposal.");

    private static DiaryFailure ChatTooLarge() => new(413, "request_too_large",
        "Chat requests are limited to 8 KiB without a source proposal and 256 KiB with one.");

    private static DiaryFailure SlowInput() =>
        new(408, "ai_input_timeout", "Sending the request took too long. Try again or keep editing manually.");

    private static DiaryFailure Problem(HttpContext http, InferenceReason reason, InferenceOutputStage? photoOutput = null,
        bool hosted = false) => Problem(http, reason, photoOutput, hosted ? "GitHub Copilot" : null);

    private static DiaryFailure Problem(HttpContext http, InferenceReason reason, InferenceOutputStage? photoOutput, string? provider)
    {
        if (reason is InferenceReason.Busy or InferenceReason.Quota)
            http.Response.Headers.RetryAfter = reason == InferenceReason.Quota ? "60" : "2";
        var status = InferenceStatus.For(reason);
        const string photoType = "urn:nomnomcam:problem:photo-review-";
        var (type, guidance) = photoOutput switch
        {
            InferenceOutputStage.ToolActivity =>
                (photoType + "tool-activity", "The response contained tool activity or unverified tool metadata. Only a tool-free review can be accepted."),
            InferenceOutputStage.NoFinalText =>
                (photoType + "no-final-text", "The model did not return a complete final text response. No review was accepted."),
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
        }, status.Code, provider is not null ? guidance.Replace("The local model", $"The selected {provider} model", StringComparison.Ordinal)
            .Replace("Local inference", $"{provider} inference", StringComparison.Ordinal)
            .Replace("Local suggestions", $"{provider} suggestions", StringComparison.Ordinal) : guidance, type);
    }

    private static CancellationTokenSource Deadline(CancellationToken cancellation, TimeSpan elapsed)
    {
        var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        linked.CancelAfter(elapsed);
        return linked;
    }
}
