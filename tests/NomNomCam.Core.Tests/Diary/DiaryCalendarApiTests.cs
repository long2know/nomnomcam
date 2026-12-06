using System.Text.Json;
using NomNomCam.Core;
using Xunit;
using static NomNomCam.Core.Tests.Diary.DiaryTestHost;

namespace NomNomCam.Core.Tests.Diary;

public sealed class DiaryCalendarApiTests
{
    [Fact]
    public async Task MidnightFallBackAndTravelKeepTheEntryDateAndZoneStable()
    {
        await using var host = await StartAsync();
        const string la = "America/Los_Angeles";
        const string tokyo = "Asia/Tokyo";
        var october = Lunch with { EatenAtUtc = "2026-11-01T06:59:59Z", DiaryDate = new(2026, 10, 31) };
        host.Clock.Set(new(2026, 11, 1, 6, 59, 59, TimeSpan.Zero));
        await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts", october with { DiaryDate = new(2026, 11, 1) },
            zone: la), 422, "invalid_diary");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts", october with { EatenAtUtc = "2026-11-01T06:59:59" },
            zone: la), 422, "invalid_diary");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts", october with { EatenAtUtc = "2026-10-31T23:59:59-07:00" },
            zone: la), 422, "invalid_diary");
        var original = await host.CreateAsync(october, zone: la);
        var draftId = Id(original, "draftId");
        var editWhileTraveling = await JsonAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{draftId}", new
        {
            expectedRevision = 1,
            document = october with
            {
                Items = [october.Items[0] with { Id = Id(Items(original)[0], "id") }]
            }
        }, zone: tokyo));
        Assert.Equal(la, Id(Document(editWhileTraveling), "entryTimeZone"));
        Assert.Equal("2026-10-31", Id(Document(editWhileTraveling), "diaryDate"));
        var octoberMeal = await host.ConfirmAsync(draftId, 2, "october");
        var atMidnight = await host.DayAsync(zone: la);
        Assert.Equal("2026-10-31", Id(atMidnight, "diaryDate"));
        Assert.Equal(1L, atMidnight.GetProperty("mealCount").GetInt64());
        var inTokyo = await host.DayAsync(zone: tokyo);
        Assert.Equal(tokyo, Id(inTokyo, "timeZone"));
        Assert.Equal("2026-11-01", Id(inTokyo, "diaryDate"));
        Assert.Equal(0L, inTokyo.GetProperty("mealCount").GetInt64());
        host.Clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal("2026-11-01", Id(await host.DayAsync(zone: la), "diaryDate"));
        Assert.Equal(0L, (await host.DayAsync(zone: la)).GetProperty("mealCount").GetInt64());

        host.Clock.Set(new(2026, 11, 1, 10, 0, 0, TimeSpan.Zero));
        var firstHour = Lunch with { EatenAtUtc = "2026-11-01T08:30:00.1234567Z", DiaryDate = new(2026, 11, 1) };
        var secondHour = firstHour with { EatenAtUtc = "2026-11-01T09:30:00.1234567+00:00" };
        var firstMeal = await host.ConfirmAsync(Id(await host.CreateAsync(firstHour, zone: la), "draftId"), 1, "first-hour");
        var secondMeal = await host.ConfirmAsync(Id(await host.CreateAsync(secondHour, zone: la), "draftId"), 1, "second-hour");
        var today = await host.DayAsync(zone: la);
        var meals = today.GetProperty("meals").EnumerateArray().ToArray();
        Assert.Equal(new[] { Id(secondMeal, "mealId"), Id(firstMeal, "mealId") }, meals.Select(meal => Id(meal, "mealId")));
        var earlier = meals[1].GetProperty("eatenAtUtc").GetDateTimeOffset();
        var later = meals[0].GetProperty("eatenAtUtc").GetDateTimeOffset();
        Assert.Equal(TimeSpan.FromHours(1), later - earlier);
        Assert.Equal(1_234_567, earlier.Ticks % TimeSpan.TicksPerSecond);
        var backdated = await host.DayAsync(zone: tokyo, query: "?date=2026-10-31");
        Assert.Equal("2026-10-31", Id(backdated, "diaryDate"));
        Assert.Equal(1L, backdated.GetProperty("mealCount").GetInt64());
        Assert.Equal(Totals(Document(original)), Totals(backdated));
        var retained = Assert.Single(backdated.GetProperty("meals").EnumerateArray());
        Assert.Equal(Id(octoberMeal, "mealId"), Id(retained, "mealId"));
        Assert.Equal(la, Id(retained, "entryTimeZone"));
    }

    [Fact]
    public async Task HistoryWalksDateInstantAndIdWithoutRepeatingRowsWhenNewerMealsArrive()
    {
        await using var host = await StartAsync();
        async Task<string> Record(string title, string utc, DateOnly date, string owner = Alice)
        {
            var draft = await host.CreateAsync(Lunch with { Title = title, EatenAtUtc = utc, DiaryDate = date }, owner);
            return Id(await host.ConfirmAsync(Id(draft, "draftId"), 1, title, owner), "mealId");
        }

        var day = new DateOnly(2026, 12, 5);
        var belowRange = await Record("below", "2026-12-03T22:00:00Z", day.AddDays(-2));
        var aboveRange = await Record("above", "2026-12-06T11:00:00Z", day.AddDays(1));
        var yesterday = await Record("previous", "2026-12-04T22:00:00Z", day.AddDays(-1));
        var tie1 = await Record("tie-1", "2026-12-05T11:00:00Z", day);
        var tie2 = await Record("tie-2", "2026-12-05T11:00:00Z", day);
        var latest = await Record("latest", "2026-12-05T11:30:00Z", day);
        await Record("private", "2026-12-05T11:35:00Z", day, Bob);
        const string range = "from=2026-12-04&to=2026-12-05";
        var first = await JsonAsync(host.SendAsync(HttpMethod.Get, $"meals?{range}&limit=1"));
        Assert.Equal(latest, Id(Assert.Single(first.GetProperty("meals").EnumerateArray()), "mealId"));
        var cursor = Id(first, "nextCursor");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals?from=2026-12-03&to=2026-12-05&cursor={cursor}"),
            400, "invalid_cursor");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals?from=2026-12-04&to=2026-12-06&cursor={cursor}"),
            400, "invalid_cursor");
        var newest = await Record("newest", "2026-12-05T12:00:00Z", day);
        var rest = new List<string>();
        while (cursor is not null)
        {
            var page = await JsonAsync(host.SendAsync(HttpMethod.Get, $"meals?{range}&limit=1&cursor={cursor}"));
            rest.Add(Id(Assert.Single(page.GetProperty("meals").EnumerateArray()), "mealId"));
            cursor = page.GetProperty("nextCursor").GetString();
            Assert.InRange(rest.Count, 1, 3);
        }

        Assert.Equal(new[] { tie1, tie2 }.OrderDescending(StringComparer.Ordinal).Append(yesterday), rest);
        var today = await host.DayAsync(query: "?limit=1");
        Assert.Equal(4L, today.GetProperty("mealCount").GetInt64());
        Assert.Equal(new Nutrition(400000, 72000, 28000, 4000), Totals(today));
        Assert.Equal(newest, Id(Assert.Single(today.GetProperty("meals").EnumerateArray()), "mealId"));
        var dayCursor = Id(today, "nextCursor");
        var remainingToday = await JsonAsync(host.SendAsync(HttpMethod.Get,
            $"meals?from=2026-12-05&to=2026-12-05&cursor={dayCursor}"));
        Assert.Equal(3, remainingToday.GetProperty("meals").GetArrayLength());
        Assert.Equal(JsonValueKind.Null, remainingToday.GetProperty("nextCursor").ValueKind);
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals?from=2026-12-04&to=2026-12-05&cursor={dayCursor}"),
            400, "invalid_cursor");
        var since = await JsonAsync(host.SendAsync(HttpMethod.Get, "meals?from=2026-12-06"));
        Assert.Equal(aboveRange, Id(Assert.Single(since.GetProperty("meals").EnumerateArray()), "mealId"));
        var until = await JsonAsync(host.SendAsync(HttpMethod.Get, "meals?to=2026-12-03"));
        Assert.Equal(belowRange, Id(Assert.Single(until.GetProperty("meals").EnumerateArray()), "mealId"));
        await ProblemAsync(host.SendAsync(HttpMethod.Get, "meals?limit=51"), 400, "invalid_request");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, "meals?from=2026-02-29"), 400, "invalid_request");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, "meals?from=2026-12-06&to=2026-12-05"), 400, "invalid_request");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, "meals?date=2026-12-05"), 400, "invalid_request");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, "diary?date=2026-02-29"), 400, "invalid_request");
    }
}
