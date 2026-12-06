using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using NomNomCam.Api.Diary;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

[Flags]
internal enum EstimateFields { Name = 1, Portion = 2, Included = 4, Group = 8 }
internal sealed record EstimateRow(int Index, string ItemId, EstimateFields Fields);

internal sealed class ProposalProof(IDataProtectionProvider protection, TimeProvider clock)
{
    private readonly IDataProtector protector = protection.CreateProtector("NomNomCam.DiaryProposalAcceptance.v1");
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal string Issue(string owner, Draft draft, DiaryDocumentInput input, EstimateRow[] rows) =>
        protector.Protect(JsonSerializer.Serialize(new Evidence(owner, draft.DraftId, draft.Revision,
            clock.GetUtcNow().AddMinutes(15), Fingerprint(input), rows), Json));

    internal DiaryDocument Apply(string token, string owner, string draftId, int revision, DiaryDocumentInput input,
        DiaryDocument document)
    {
        if (token.Length is 0 or > 8192)
            throw Invalid();
        Evidence? proof;
        try
        {
            proof = JsonSerializer.Deserialize<Evidence>(protector.Unprotect(token), Json);
        }
        catch (Exception error) when (error is CryptographicException or JsonException or FormatException)
        {
            throw Invalid();
        }
        if (proof is null || proof.Owner != owner || proof.DraftId != draftId || proof.Revision != revision ||
            proof.ExpiresAt <= clock.GetUtcNow() || proof.Hash != Fingerprint(input))
            throw Invalid();
        return Decorate(document, proof.Rows);
    }

    internal static DiaryDocument Decorate(DiaryDocument document, EstimateRow[] rows)
    {
        var items = document.Items.ToArray();
        foreach (var row in rows)
        {
            var item = items[row.Index];
            var origins = item.Origins;
            items[row.Index] = item with
            {
                Id = row.ItemId,
                Origins = origins with
                {
                    Name = row.Fields.HasFlag(EstimateFields.Name) ? FieldOrigin.Estimated : origins.Name,
                    Portion = row.Fields.HasFlag(EstimateFields.Portion) ? FieldOrigin.Estimated : origins.Portion,
                    Included = row.Fields.HasFlag(EstimateFields.Included) ? FieldOrigin.Estimated : origins.Included,
                    Group = row.Fields.HasFlag(EstimateFields.Group) ? FieldOrigin.Estimated : origins.Group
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

    private sealed record Evidence(string Owner, string DraftId, int Revision, DateTimeOffset ExpiresAt,
        string Hash, EstimateRow[] Rows);
}
