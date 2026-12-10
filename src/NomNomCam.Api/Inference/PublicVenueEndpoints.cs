using System.Diagnostics.CodeAnalysis;
using System.Text.Json;
using NomNomCam.Api.Diary;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record VenueSearchInput([DisallowNull] VenuePoint? Point = null!, [DisallowNull] string? Area = null!,
    [DisallowNull] string? Name = null!);
internal sealed record DraftVenueInput(int BaseRevision, string? PlaceId, [DisallowNull] ChatSourceProposal? SourceProposal = null!,
    bool UseVenueDetails = false);
internal sealed record DraftVenuePreview(int BaseRevision, DiaryDocument Preview, DiaryDocumentInput Document, string ProposalToken);

internal static partial class InferenceEndpoints
{
    internal static RouteGroupBuilder MapPublicVenues(this RouteGroupBuilder api)
    {
        api.MapPost("/venues/search", SearchPublicVenues);
        api.MapPost("/drafts/{draftId}/venue", ProposeDraftVenue);
        return api;
    }

    private static Task<IResult> SearchPublicVenues(HttpContext http, Lazy<PublicVenueCatalog> catalog) =>
        DiaryEndpoints.Handle(http, async (_, ct) =>
        {
            RejectQuery(http);
            var input = await ReadInput(http, TimeSpan.FromSeconds(8), ct, ct,
                (r, token) => ReadPrivateJson<VenueSearchInput>(r, 4096, token));
            if ((input.Point is null) == (input.Area is null) || input.Point is { } point && !point.IsValid() ||
                input.Area is not null && !SearchTerm(input.Area) || input.Name is not null && !SearchTerm(input.Name))
                throw new DiaryFailure(400, "invalid_request", "Choose one photo point or typed area, and optionally a public venue name.");
            return Results.Ok(LoadVenues(catalog).Search(input.Point, input.Area, input.Name));
        });

    private static Task<IResult> ProposeDraftVenue(HttpContext http, string draftId, DiaryStore store, ProposalProof proofs,
        Lazy<PublicVenueCatalog> catalog) => DiaryEndpoints.Handle(http, async (owner, ct) =>
        {
            RejectQuery(http);
            var draft = await store.GetDraftAsync(owner, DiaryEndpoints.ResourceId(draftId), ct);
            var input = await ReadInput(http, TimeSpan.FromSeconds(8), ct, ct,
                (r, token) => ReadPrivateJson<DraftVenueInput>(r, DiaryEndpoints.MaxBodyBytes, token,
                    body => body.SourceProposal is null ? MaxChatBytes : DiaryEndpoints.MaxBodyBytes));
            if (input.BaseRevision < 1 || input.PlaceId is not null && !PublicVenueRef.IsValidPlaceId(input.PlaceId))
                throw new DiaryFailure(400, "invalid_request", "Supply the draft revision and a public place ID or null.");
            CheckRevision(draft, input.BaseRevision);
            var expires = DateTimeOffset.MaxValue;
            var basis = input.SourceProposal is { } source ? proofs.Rehydrate(source, owner, draft, null, out expires) : draft.Document;
            PublicVenueRef? selected = null;
            if (input.PlaceId is { } id)
            {
                var directory = LoadVenues(catalog);
                selected = directory.Find(id) ?? throw new DiaryFailure(422, "unknown_venue", "Choose a venue in the installed public directory.");
                if (basis.Metadata?.Locality is { } area && !directory.MatchesArea(id, area))
                    throw new DiaryFailure(422, "venue_area_conflict", "This venue is not indexed in the stated area. Review the area or choose another venue.");
            }
            var metadata = (basis.Metadata ?? new()) with { Venue = selected };
            if (input.UseVenueDetails && selected is not null)
                metadata = metadata with { RestaurantName = selected.Label, Locality = selected.Locality };
            var document = ProposalPlanner.Document(basis, basis.Items.Select(ProposalPlanner.Editable).ToArray()) with { Metadata = metadata };
            var authored = ProposalProof.Author(document, basis, draft.Document, new Dictionary<int, EstimateFields>());
            await Recheck(store, owner, draft, ct);
            proofs.RequireUnexpired(expires);
            return Results.Ok(new DraftVenuePreview(draft.Revision, authored.Preview, authored.Input,
                proofs.Issue(owner, draft, authored.Input, authored.Rows)));
        });

    private static bool SearchTerm(string value) =>
        value.Length is > 0 and <= 120 && !value.Any(char.IsControl) && value.Any(char.IsLetterOrDigit);

    private static PublicVenueCatalog LoadVenues(Lazy<PublicVenueCatalog> catalog)
    {
        try { return catalog.Value; }
        catch (Exception e) when (e is IOException or InvalidDataException or UnauthorizedAccessException or JsonException)
        {
            throw new DiaryFailure(503, "venue_catalog_unavailable", "The installed public venue directory is unavailable.");
        }
    }
}
