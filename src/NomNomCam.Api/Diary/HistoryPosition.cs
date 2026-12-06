using System.Globalization;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;

namespace NomNomCam.Api.Diary;

internal sealed record HistoryPosition(DateOnly DiaryDate, long EatenAtUtcTicks, string MealId)
{
    public static string Encode(DateOnly? filter, MealSummary meal) => WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(
        FormattableString.Invariant($"{filter:yyyy-MM-dd}|{meal.DiaryDate:yyyy-MM-dd}|{meal.EatenAtUtc.UtcTicks}|{meal.MealId}")));

    public static HistoryPosition? Decode(string? cursor, DateOnly? filter)
    {
        if (cursor is null)
        {
            return null;
        }

        if (cursor.Length is > 0 and <= 128 &&
            cursor.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_'))
        {
            string[]? fields = null;
            try
            {
                fields = Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(cursor)).Split('|');
            }
            catch (FormatException)
            {
            }

            if (fields is { Length: 4 } &&
                fields[0] == (filter?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) ?? "") &&
                DateOnly.TryParseExact(fields[1], "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var day) &&
                (filter is null || day == filter) &&
                long.TryParse(fields[2], NumberStyles.None, CultureInfo.InvariantCulture, out var ticks) &&
                ticks >= DateTimeOffset.MinValue.UtcTicks && ticks <= DateTimeOffset.MaxValue.UtcTicks &&
                Guid.TryParseExact(fields[3], "D", out var id) && fields[3] == id.ToString("D"))
            {
                return new HistoryPosition(day, ticks, fields[3]);
            }
        }

        throw new DiaryFailure(400, "invalid_cursor");
    }
}
