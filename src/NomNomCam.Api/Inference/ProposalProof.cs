using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.DataProtection;
using NomNomCam.Api.Diary;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

[Flags]
internal enum EstimateFields { None = 0, Name = 1, Portion = 2, Included = 4, Group = 8 }
internal sealed record EstimateRow(int Index, string ItemId, EstimateFields Fields, EstimateFields Cleared = EstimateFields.None);

internal sealed class ProposalProof(IDataProtectionProvider protection, TimeProvider clock)
{
    private const int FieldBits = 4;
    private const int FieldMask = (1 << FieldBits) - 1;
    private readonly IDataProtector protector = protection.CreateProtector("NomNomCam.DiaryProposalAcceptance.v1");
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly FieldOrigin Manual = new("manual", true);
    private static readonly FieldOrigin Catalog = new("catalog", false);

    internal string Issue(string owner, Draft draft, DiaryDocumentInput input, EstimateRow[] rows) =>
        protector.Protect(JsonSerializer.Serialize(new Evidence(owner, draft.DraftId, draft.Revision,
            clock.GetUtcNow().AddMinutes(15), Fingerprint(input), PackedRows: rows.Select(row =>
                new PackedRow(row.Index, Guid.ParseExact(row.ItemId, "D").ToString("N"),
                    (int)row.Fields | (int)row.Cleared << FieldBits)).ToArray()), Json));

    internal DiaryDocument Apply(string token, string owner, string draftId, int revision, DiaryDocumentInput input,
        DiaryDocument document) => Decorate(document, Verify(token, owner, draftId, revision, input));

    internal DiaryDocument Rehydrate(ChatSourceProposal source, string owner, Draft draft)
    {
        var rows = Verify(source.ProposalToken, owner, draft.DraftId, draft.Revision, source.Document);
        try
        {
            return Decorate(DiaryEditor.Save(source.Document, draft.Document.EntryTimeZone, draft.Document), rows);
        }
        catch (DiaryValidationException)
        {
            throw Invalid();
        }
    }

    private EstimateRow[] Verify(string token, string owner, string draftId, int revision, DiaryDocumentInput input)
    {
        if (token.Length is 0 or > 8192 || input.Items is not { Count: <= 100 } ||
            input.Items.Any(item => item?.Portion is null))
            throw Invalid();
        try
        {
            var proof = JsonSerializer.Deserialize<Evidence>(protector.Unprotect(token), Json);
            if (proof is null || proof.Owner != owner || proof.DraftId != draftId || proof.Revision != revision ||
                proof.ExpiresAt <= clock.GetUtcNow() || proof.Hash != Fingerprint(input))
                throw Invalid();
            return proof.PackedRows?.Select(row => new EstimateRow(row.Index, Guid.ParseExact(row.Id, "N").ToString("D"),
                (EstimateFields)(row.Flags & FieldMask), (EstimateFields)(row.Flags >> FieldBits))).ToArray()
                ?? proof.Rows ?? throw Invalid();
        }
        catch (Exception error) when (error is CryptographicException or JsonException or FormatException)
        {
            throw Invalid();
        }
    }

    internal static (DiaryDocumentInput Input, DiaryDocument Preview, EstimateRow[] Rows) Author(
        DiaryDocumentInput input, DiaryDocument basis, DiaryDocument persisted, IReadOnlyDictionary<int, EstimateFields> estimates)
    {
        var edited = DiaryEditor.Save(input, basis.EntryTimeZone, basis);
        var preview = edited;
        if (!ReferenceEquals(basis, persisted))
        {
            // PATCH sees only persisted IDs. Save against that same base for authoritative nutrition.
            var savedIds = persisted.Items.Select(item => item.Id).ToHashSet(StringComparer.Ordinal);
            input = input with { Items = input.Items.Select(item => item.Id is { } id && !savedIds.Contains(id)
                ? item with { Id = null } : item).ToArray() };
            preview = DiaryEditor.Save(input, persisted.EntryTimeZone, persisted);
        }

        var rows = new List<EstimateRow>();
        for (var index = 0; index < edited.Items.Count; index++)
        {
            var item = edited.Items[index];
            var wanted = Estimated(item.Origins) | estimates.GetValueOrDefault(index);
            var actual = Estimated(preview.Items[index].Origins);
            if (input.Items[index].Id is null || wanted != actual)
                rows.Add(new(index, item.Id, wanted & ~actual, actual & ~wanted));
        }
        var evidence = rows.ToArray();
        return (input, Decorate(preview, evidence), evidence);
    }

    private static EstimateFields Estimated(ItemOrigins origins) =>
        (origins.Name == FieldOrigin.Estimated ? EstimateFields.Name : EstimateFields.None) |
        (origins.Portion == FieldOrigin.Estimated ? EstimateFields.Portion : EstimateFields.None) |
        (origins.Included == FieldOrigin.Estimated ? EstimateFields.Included : EstimateFields.None) |
        (origins.Group == FieldOrigin.Estimated ? EstimateFields.Group : EstimateFields.None);

    private static DiaryDocument Decorate(DiaryDocument document, EstimateRow[] rows)
    {
        var items = document.Items.ToArray();
        foreach (var row in rows)
        {
            var item = items[row.Index];
            var origins = item.Origins;
            FieldOrigin Restore(EstimateFields field, FieldOrigin current, FieldOrigin fallback) =>
                row.Fields.HasFlag(field) ? FieldOrigin.Estimated : row.Cleared.HasFlag(field) ? fallback : current;

            items[row.Index] = item with
            {
                Id = row.ItemId,
                Origins = origins with
                {
                    Name = Restore(EstimateFields.Name, origins.Name, item.Food is null ? Manual : Catalog),
                    Portion = Restore(EstimateFields.Portion, origins.Portion, Manual),
                    Included = Restore(EstimateFields.Included, origins.Included, Manual),
                    Group = Restore(EstimateFields.Group, origins.Group, Manual)
                }
            };
        }
        return document with { Items = items };
    }

    private static string Fingerprint(DiaryDocumentInput input)
    {
        // JSON clients can reserialize 1.0 as 1; the authenticated choice is the numeric portion.
        var canonical = input with
        {
            Items = input.Items.Select(item => item with
            {
                Portion = item.Portion with
                {
                    Quantity = decimal.Parse(item.Portion.Quantity.ToString("G29", CultureInfo.InvariantCulture),
                        NumberStyles.Float, CultureInfo.InvariantCulture)
                }
            }).ToArray()
        };
        return Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(canonical, Json)));
    }

    internal static DiaryFailure Invalid() => new(422, "invalid_proposal_token",
        "Refresh this proposal or remove its token to save the edited document manually.");

    // Chained proposals can carry proof rows for all 100 items; keep them below the existing token limit.
    private sealed record PackedRow([property: JsonPropertyName("i")] int Index, [property: JsonPropertyName("d")] string Id,
        [property: JsonPropertyName("e")] int Flags);

    private sealed record Evidence(string Owner, string DraftId, int Revision, DateTimeOffset ExpiresAt, string Hash,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] EstimateRow[]? Rows = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PackedRow[]? PackedRows = null);
}
