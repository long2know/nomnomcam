using System.Net;
using System.Text.Json;
using NomNomCam.Core;
using NomNomCam.Core.Diary;
using Xunit;
using static NomNomCam.Core.Tests.Diary.DiaryTestHost;

namespace NomNomCam.Core.Tests.Diary;

public sealed class DiarySavedDishesApiTests
{
    [Fact]
    public async Task HistorySearchUsesConfirmedDisplayWordsAndKeepsTheDateOwnerAndSearchCursorScope()
    {
        await using var host = await StartAsync();
        var bowl = Lunch with
        {
            Title = "Crème bowl",
            Items =
            [
                Lunch.Items[0] with { Name = "Chickpeas", GroupId = "internalgroup", GroupRole = "component" },
                new(false, new(1, "serving"), Name: "Starfruit"),
                new(true, new(1, "cup_cooked"), FoodId: "fdc-168878", FoodVersion: 1)
            ],
            Assumptions = ["Apricots are unverified"]
        };
        var latest = await RecordAsync(host, bowl);
        var earlier = await RecordAsync(host, bowl with { EatenAtUtc = "2026-12-04T12:00:00Z", DiaryDate = new(2026, 12, 4) });
        await RecordAsync(host, bowl with { EatenAtUtc = "2026-12-03T12:00:00Z", DiaryDate = new(2026, 12, 3) });
        await RecordAsync(host, bowl with { Title = "Crème tart", Items = Lunch.Items });
        var otherOwner = await RecordAsync(host, bowl, Bob);
        await host.CreateAsync(bowl with { Title = "Draft-only kumquat" });

        const string dates = "from=2026-12-04&to=2026-12-05";
        var first = await Get($"meals?{dates}&limit=1&query=chickpeas%20CREME");
        Assert.Equal([latest], MealIds(first));
        var cursor = Id(first, "nextCursor");
        var next = await Get($"meals?{dates}&cursor={cursor}&query={Uri.EscapeDataString("CRÈME—Chickpeas, crème")}");
        Assert.Equal([earlier], MealIds(next));
        Assert.Equal(JsonValueKind.Null, next.GetProperty("nextCursor").ValueKind);
        Assert.Equal([otherOwner], MealIds(await Get("meals?query=creme%20chickpeas", Bob)));

        foreach (var route in new[]
        {
            $"meals?{dates}&cursor={cursor}&query=chickpeas",
            $"meals?{dates}&cursor={cursor}",
            $"meals?from=2026-12-03&to=2026-12-05&cursor={cursor}&query=creme%20chickpeas"
        })
            await ProblemAsync(host.SendAsync(HttpMethod.Get, route), 400, "invalid_cursor");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals?{dates}&cursor={cursor}&query=creme%20chickpeas",
            owner: Bob), 400, "invalid_cursor");
        var dateOnlyCursor = Id(await Get($"meals?{dates}&limit=1"), "nextCursor");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals?{dates}&cursor={dateOnlyCursor}&query=creme"),
            400, "invalid_cursor");

        Assert.Equal([latest], MealIds(await Get("meals?query=USDA%20FoodData&from=2026-12-05")));
        foreach (var term in new[] { "kumquat", "starfruit", "internalgroup", "fdc-168878", "apricots", "chick" })
            Assert.Empty(MealIds(await Get($"meals?query={term}")));

        foreach (var value in new[] { "---", new string('a', 121), "one two three four five six seven eight nine" })
            await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals?query={Uri.EscapeDataString(value)}"), 400,
                "invalid_search_query");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, "meals?query=creme&query=bowl"), 400, "invalid_request");
        Assert.Equal(MealIds(await Get("meals")), MealIds(await Get("meals?query=%20%20")));

        Task<JsonElement> Get(string path, string owner = Alice) => JsonAsync(host.SendAsync(HttpMethod.Get, path, owner: owner));
    }

    [Fact]
    public async Task SimilarDishesRequireConfirmedIdentityAndReturnRecentOwnedEntriesOnly()
    {
        await using var host = await StartAsync();
        var bowl = Lunch with { Title = "Sésame bowl" };
        var reference = await RecordAsync(host, bowl);
        var recent = await RecordAsync(host, bowl with
        {
            Title = "Sesame, BOWL!",
            EatenAtUtc = "2026-12-05T13:00:00Z",
            Items = [Lunch.Items[0] with { Portion = new(2, "serving") }, new(false, new(1, "serving"), Name: "Olives")]
        });
        var earlier = await RecordAsync(host, bowl with { EatenAtUtc = "2026-12-05T11:00:00Z" });
        await RecordAsync(host, bowl with { Items = [Lunch.Items[0] with { Name = "Tofu" }] });
        await RecordAsync(host, bowl with { Title = "Lemon toast" });
        await RecordAsync(host, bowl, Bob);
        await host.CreateAsync(bowl);
        var generic = await RecordAsync(host, bowl with { Title = "Meal from photo" });
        await RecordAsync(host, bowl with { Title = "Meal from PHOTO!" });

        Assert.Equal([recent, earlier], await Similar(reference));
        Assert.Empty(await Similar(generic));
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals/{reference}/similar", owner: Bob), 404, "not_found");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals/{Guid.NewGuid():D}/similar"), 404, "not_found");

        // These are synthetic snapshots in the optional restaurant metadata format; older entries above lack it.
        const string metadataSql = """
            UPDATE diary_meals
            SET document_json = json_set(document_json, '$.metadata',
                json('{"dishName":"Lemón Plate","restaurantName":"Café Juniper","description":"Wood-fired"}'))
            WHERE id = $owner RETURNING id
            """;
        var chosen = await RecordAsync(host, Lunch with { Title = "A favorite" });
        var chosenAgain = await RecordAsync(host, Lunch with { Title = "Tonight", Items = [Lunch.Items[0] with { Name = "Tofu" }] });
        Assert.Equal(chosen, await host.ScalarAsync(metadataSql, chosen));
        Assert.Equal(chosenAgain, await host.ScalarAsync(metadataSql, chosenAgain));
        Assert.Equal([chosenAgain], await Similar(chosen));
        Assert.Equal(new[] { chosen, chosenAgain }.Order(StringComparer.Ordinal),
            MealIds(await JsonAsync(host.SendAsync(HttpMethod.Get, "meals?query=juniper%20lemon%20fired"))).Order(StringComparer.Ordinal));

        var listed = bowl with { Items = [new(true, new(1, "cup_cooked"), FoodId: "fdc-168878", FoodVersion: 1)] };
        var a = await RecordAsync(host, listed);
        var aAgain = await RecordAsync(host, listed with { Title = "A different notebook title" });
        var b = await RecordAsync(host, listed);
        foreach (var id in new[] { a, aAgain, b })
            Assert.Equal(id, await host.ScalarAsync(metadataSql, id));
        const string marigold = """
            UPDATE diary_meals
            SET document_json = json_set(document_json, '$.items[0].food.restaurant', 'Marigold Kitchen',
                '$.items[0].food.foodId', 'restaurant-aaaaaaaaaaaaaaaaaaaaaaaa')
            WHERE id = $owner RETURNING id
            """;
        const string saffron = """
            UPDATE diary_meals
            SET document_json = json_set(document_json, '$.items[0].food.restaurant', 'Saffron Kitchen',
                '$.items[0].food.foodId', 'restaurant-bbbbbbbbbbbbbbbbbbbbbbbb')
            WHERE id = $owner RETURNING id
            """;
        Assert.Equal(a, await host.ScalarAsync(marigold, a));
        Assert.Equal(aAgain, await host.ScalarAsync(marigold, aAgain));
        Assert.Equal(b, await host.ScalarAsync(saffron, b));
        Assert.Equal([aAgain], await Similar(a));
        Assert.Empty(await Similar(b));
        Assert.Equal([b], MealIds(await JsonAsync(host.SendAsync(HttpMethod.Get, "meals?query=saffron%20rice"))));

        async Task<string[]> Similar(string mealId) => MealIds(await JsonAsync(host.SendAsync(HttpMethod.Get, $"meals/{mealId}/similar")));
    }

    [Fact]
    public async Task RepeatClonesTheLatestAuthoritativeSnapshotAsAnIndependentTodayDraft()
    {
        await using var host = await StartAsync();
        var originalInput = Lunch with
        {
            Title = "Rice platter",
            Items =
            [
                new(true, new(1, "cup_cooked"), FoodId: "fdc-168878", FoodVersion: 1, GroupId: "rice", GroupRole: "whole"),
                new(false, new(1, "serving"), Name: "Side rice", GroupId: "rice", GroupRole: "component"),
                Lunch.Items[0]
            ],
            Assumptions = ["A note about the prior photo"],
            Questions = ["A question about the prior photo"]
        };
        var mealId = await RecordAsync(host, originalInput);
        var edit = await JsonAsync(host.SendAsync(HttpMethod.Post, $"meals/{mealId}/edit-draft", new { expectedVersion = 1 }),
            HttpStatusCode.Created);
        var latestInput = originalInput with
        {
            Title = "Rice and beans platter",
            Items = originalInput.Items.Select((item, index) => item with { Id = Id(Items(edit)[index], "id") }).ToArray()
        };
        var editId = Id(edit, "draftId");
        await JsonAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{editId}", new { expectedRevision = 1, document = latestInput }));
        await host.ConfirmAsync(editId, 2, "updated");
        var original = await host.MealAsync(mealId);

        host.Clock.Set(new(2026, 12, 8, 0, 30, 0, TimeSpan.Zero));
        const string zone = "America/Los_Angeles";
        var path = $"meals/{mealId}/repeat-draft";
        await ProblemAsync(host.SendAsync(HttpMethod.Post, path, new { expectedVersion = 1 }), 409, "meal_version_conflict");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, path, new { expectedVersion = 2 }, owner: Bob), 404, "not_found");
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM diary_drafts"));

        using var created = await host.SendAsync(HttpMethod.Post, path, new { expectedVersion = 2 }, zone: zone);
        var repeated = await JsonAsync(Task.FromResult(created), HttpStatusCode.Created);
        var draftId = Id(repeated, "draftId");
        Assert.Equal($"/nomnomcam/api/v1/drafts/{draftId}", created.Headers.Location?.OriginalString);
        Assert.NotEqual(editId, draftId);
        Assert.Equal(JsonValueKind.Null, repeated.GetProperty("correction").ValueKind);
        Assert.Equal(1, repeated.GetProperty("revision").GetInt32());
        var document = Document(repeated);
        Assert.Equal("Rice and beans platter", Id(document, "title"));
        Assert.Equal(zone, Id(document, "entryTimeZone"));
        Assert.Equal("2026-12-07", Id(document, "diaryDate"));
        Assert.Equal(host.Clock.GetUtcNow(), document.GetProperty("eatenAtUtc").GetDateTimeOffset());
        Assert.Empty(document.GetProperty("assumptions").EnumerateArray());
        Assert.Empty(document.GetProperty("questions").EnumerateArray());
        Assert.Equal(Totals(Document(original)), Totals(document));
        Assert.Equal(new[] { true, false, true }, Items(repeated).Select(item => item.GetProperty("included").GetBoolean()));
        foreach (var (before, after) in Items(original).Zip(Items(repeated)))
        {
            Assert.NotEqual(Id(before, "id"), Id(after, "id"));
            foreach (var field in new[] { "food", "name", "weightMg", "portion", "groupRole", "manualPerUnit", "nutrition", "origins" })
                Assert.Equal(before.GetProperty(field).GetRawText(), after.GetProperty(field).GetRawText());
        }
        var group = Id(Items(repeated)[0], "groupId");
        Assert.NotEqual("rice", group);
        Assert.Equal(group, Id(Items(repeated)[1], "groupId"));
        Assert.Equal(1L, await host.ScalarAsync("SELECT count(*) FROM diary_meals"));

        var adjusted = latestInput with
        {
            EatenAtUtc = Id(document, "eatenAtUtc"),
            DiaryDate = new(2026, 12, 7),
            Items = latestInput.Items.Select((item, index) => item with
            {
                Id = Id(Items(repeated)[index], "id"),
                GroupId = index < 2 ? group : null,
                Portion = index == 0 ? new(0.5m, "cup_cooked") : item.Portion
            }).ToArray(),
            Assumptions = [],
            Questions = []
        };
        var edited = await JsonAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{draftId}", new
        {
            expectedRevision = 1, document = adjusted
        }));
        Assert.Equal(Items(original)[0].GetProperty("food").GetRawText(), Items(edited)[0].GetProperty("food").GetRawText());
        Assert.Equal(0L, (await host.DayAsync(zone: zone)).GetProperty("mealCount").GetInt64());
        Assert.Equal(default(Nutrition), Totals(await host.DayAsync(zone: zone)));
        var confirmed = await host.ConfirmAsync(draftId, 2, "repeat");
        Assert.NotEqual(mealId, Id(confirmed, "mealId"));
        Assert.Equal(1, confirmed.GetProperty("version").GetInt32());
        var today = await host.DayAsync(zone: zone);
        Assert.Equal(1L, today.GetProperty("mealCount").GetInt64());
        Assert.Equal(new Nutrition(202700, 40278, 9125, 1221), Totals(today));
        Assert.Equal(original.GetRawText(), (await host.MealAsync(mealId)).GetRawText());
    }

    private static async Task<string> RecordAsync(DiaryTestHost host, DiaryDocumentInput input, string owner = Alice)
    {
        var draft = await host.CreateAsync(input, owner);
        return Id(await host.ConfirmAsync(Id(draft, "draftId"), 1, Guid.NewGuid().ToString("N"), owner), "mealId");
    }

    private static string[] MealIds(JsonElement result) =>
        result.GetProperty("meals").EnumerateArray().Select(meal => Id(meal, "mealId")).ToArray();
}
