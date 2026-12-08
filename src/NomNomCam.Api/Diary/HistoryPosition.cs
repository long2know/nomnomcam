using System.Globalization;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;

namespace NomNomCam.Api.Diary;

internal readonly record struct DiaryDateRange(DateOnly? From, DateOnly? To)
{
    public bool Includes(DateOnly date) => (From is null || date >= From) && (To is null || date <= To);
}

internal sealed record HistoryPosition(DateOnly DiaryDate, long EatenAtUtcTicks, string MealId)
{
    public static string Encode(DiaryDateRange range, MealSummary meal, string? searchScope)
    {
        var position = FormattableString.Invariant(
            $"{range.From:yyyy-MM-dd}|{range.To:yyyy-MM-dd}|{meal.DiaryDate:yyyy-MM-dd}|{meal.EatenAtUtc.UtcTicks}|{meal.MealId}");
        return WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(searchScope is null ? position : $"{position}|{searchScope}"));
    }

    public static HistoryPosition? Decode(string? cursor, DiaryDateRange range, string? searchScope)
    {
        if (cursor is null)
        {
            return null;
        }

        if (cursor.Length is > 0 and <= 192 &&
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

            if (fields is not null && fields.Length == (searchScope is null ? 5 : 6) &&
                (searchScope is null || fields[5] == searchScope) &&
                fields[0] == FormatDate(range.From) &&
                fields[1] == FormatDate(range.To) &&
                DateOnly.TryParseExact(fields[2], "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var day) &&
                range.Includes(day) &&
                long.TryParse(fields[3], NumberStyles.None, CultureInfo.InvariantCulture, out var ticks) &&
                ticks >= DateTimeOffset.MinValue.UtcTicks && ticks <= DateTimeOffset.MaxValue.UtcTicks &&
                Guid.TryParseExact(fields[4], "D", out var id) && fields[4] == id.ToString("D"))
            {
                return new HistoryPosition(day, ticks, fields[4]);
            }
        }

        throw new DiaryFailure(400, "invalid_cursor");
    }

    private static string FormatDate(DateOnly? date) => date?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) ?? "";
}
