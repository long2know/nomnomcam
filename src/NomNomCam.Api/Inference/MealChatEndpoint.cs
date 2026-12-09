using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Serialization;
using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record MealChatInput(string Mode, int BaseRevision, string Message,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] ChatSourceProposal? SourceProposal = null) : IChatMessage;

internal static partial class InferenceEndpoints
{
    private static Task<IResult> MealChat(HttpContext http, string draftId, DiaryStore store, InferenceRuntime runtime,
        InferenceAdmission admission, InferenceLimits limits, ProposalContracts contracts, ProposalProof proofs)
    {
        var started = Stopwatch.GetTimestamp();
        return ForDraft(http, draftId, InferenceRoute.ProposeEdit, store, runtime, admission, limits.InitialMeal,
            async (owner, draft, selection, outerDeadline, disconnected) =>
            {
                var input = await ReadInput(http, TimeSpan.FromSeconds(8), outerDeadline, disconnected, ReadChatBody<MealChatInput>);
                var route = input.Mode switch
                {
                    "initial" => InferenceRoute.DescribeMeal,
                    "conversation" => InferenceRoute.RefineMeal,
                    _ => throw InvalidChat()
                };
                // Include ownership, admission and body time in the selected mode's original total budget.
                var remaining = (route == InferenceRoute.DescribeMeal ? limits.InitialMeal : limits.Chat) - Stopwatch.GetElapsedTime(started);
                if (remaining <= TimeSpan.Zero) throw new InferenceFailure(InferenceReason.Timeout);
                using var deadline = Deadline(outerDeadline, remaining);
                var cancellation = deadline.Token;
                CheckRevision(draft, input.BaseRevision);
                var expires = DateTimeOffset.MaxValue;
                var basis = input.SourceProposal is { } source ? proofs.Rehydrate(source, owner, draft, null, out expires) : draft.Document;
                if (route == InferenceRoute.DescribeMeal && (basis.Items.Count != 0 || draft.Document.Items.Count != 0))
                    throw new DiaryFailure(422, "initial_requires_empty", "Describe a new meal only on an empty draft. Use conversation to refine these foods.");
                var dialogue = new MealDialogue(basis, new(draft.Revision, input.Message));
                if (route == InferenceRoute.RefineMeal && dialogue.HasSeparableContextPortion())
                    route = InferenceRoute.ReviewContextPortion;
                var turn = MealIntakePlanner.Project(dialogue.Turn);
                await using var hosted = await runtime.Open(route, selection, http.RequestServices, owner, cancellation);
                if (route == InferenceRoute.RefineMeal && dialogue.RecordedTotalsOnly is { } recorded)
                {
                    await CheckCurrent(cancellation);
                    return Reply(contracts, proofs, InferenceRoute.ProposeEdit, owner, draft, recorded, basis);
                }
                if (hosted is not null) await CheckCurrent(cancellation);
                return await runtime.Run(route, http.TraceIdentifier, selection, hosted,
                    async (provider, profile, ct) =>
                    {
                        await CheckCurrent(ct);
                        return await ((provider as IMealChatInference) ?? throw new InferenceFailure(InferenceReason.Unavailable))
                            .MealChat(profile, route, turn, ct);
                    },
                    prompts => prompts.MealChat(route, turn),
                    async (output, ct) =>
                    {
                        var result = contracts.Read<JsonElement>(route, output);
                        var kind = result.GetProperty("kind").GetString()!;
                        if (turn.Identification is not null && kind is not ("replaceFood" or "askTarget" or "askFood" or "askChange"))
                            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);
                        if (route == InferenceRoute.DescribeMeal || kind is "mealContext" or "clarify")
                        {
                            var plan = MealIntakePlanner.Read(basis, turn, result, dialogue);
                            await CheckCurrent(ct);
                            return Reply(contracts, proofs, InferenceRoute.DescribeMeal, owner, draft, plan, basis, hosted: selection?.Provenance);
                        }
                        var rowPlan = dialogue.ReadConversation(contracts, output, result);
                        await CheckCurrent(ct);
                        return Reply(contracts, proofs, InferenceRoute.ProposeEdit, owner, draft, rowPlan, basis, hosted: selection?.Provenance);
                    }, cancellation, disconnected);

                async Task CheckCurrent(CancellationToken ct)
                {
                    await Recheck(store, owner, draft, ct);
                    proofs.RequireUnexpired(expires);
                }
            }, requireHostedSource: true);
    }
}
