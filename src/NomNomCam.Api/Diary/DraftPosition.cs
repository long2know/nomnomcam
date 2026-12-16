using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;

namespace NomNomCam.Api.Diary;

internal sealed record DraftPosition(long ExpiresAtUtcTicks, string DraftId)
{
    public static string Encode(DraftSummary draft, string owner)
    {
        var position = FormattableString.Invariant($"{draft.ExpiresAtUtc.UtcTicks}|{draft.DraftId}|{Scope(owner)}");
        return WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(position));
    }

    public static DraftPosition? Decode(string? cursor, string owner)
    {
        if (cursor is null)
            return null;
        if (cursor.Length is > 0 and <= 192 &&
            cursor.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_'))
        {
            try
            {
                if (Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(cursor)).Split('|') is [var time, var id, var scope] &&
                    scope == Scope(owner) && Guid.TryParseExact(id, "D", out var draftId) && id == draftId.ToString("D") &&
                    long.TryParse(time, NumberStyles.None, CultureInfo.InvariantCulture, out var ticks) &&
                    ticks <= DateTimeOffset.MaxValue.UtcTicks)
                    return new DraftPosition(ticks, id);
            }
            catch (FormatException)
            {
            }
        }
        throw new DiaryFailure(400, "invalid_cursor");
    }

    private static string Scope(string owner) =>
        WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.UTF8.GetBytes($"drafts|{owner}")));
}
