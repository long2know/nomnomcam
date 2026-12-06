using System.Globalization;

namespace NomNomCam.Core.Diary;

public static class DiaryCalendar
{
    private static readonly string[] UtcFormats =
    [
        "yyyy-MM-dd'T'HH:mm:ss'Z'", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'Z'",
        "yyyy-MM-dd'T'HH:mm:sszzz", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFFzzz"
    ];

    public static bool TryFindZone(string? id, out TimeZoneInfo zone)
    {
        if (id is not null && id.Length <= 128 &&
            TimeZoneInfo.TryFindSystemTimeZoneById(id, out var found) && (found.HasIanaId || id == "UTC"))
        {
            zone = found;
            return true;
        }

        zone = TimeZoneInfo.Utc;
        return false;
    }

    public static DateOnly DateAt(DateTimeOffset utc, TimeZoneInfo zone) =>
        DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(utc, zone).DateTime);

    internal static DateTimeOffset ParseUtc(string? instant)
    {
        if (instant is null || !(instant.EndsWith('Z') || instant.EndsWith("+00:00", StringComparison.Ordinal)) ||
            !DateTimeOffset.TryParseExact(instant, UtcFormats, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal, out var utc) || utc.Offset != TimeSpan.Zero)
        {
            throw new DiaryValidationException("eatenAtUtc must be an ISO 8601 timestamp with an explicit UTC offset.");
        }

        return utc;
    }
}
