using System.Net;
using System.Text.Json;
using NomNomCam.Core;
using NomNomCam.Core.Diary;
using Xunit;
using static NomNomCam.Core.Tests.Diary.DiaryTestHost;

namespace NomNomCam.Core.Tests.Diary;

public sealed class DiaryEditorApiTests
{
    [Fact]
    public async Task CatalogUsesDocumentedWeightsAndMatchesPreparationWithoutGuessing()
    {
        await using var host = await StartAsync();
        var result = await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?q=cooked%20rice"));
        var rice = Assert.Single(result.GetProperty("foods").EnumerateArray());
        Assert.Equal("fdc-168878", Id(rice, "foodId"));
        Assert.Equal(1, rice.GetProperty("version").GetInt32());
        Assert.Equal("FoodData Central SR Legacy", Id(rice.GetProperty("source"), "dataset"));
        Assert.Contains("fdc.nal.usda.gov/food-details/168878", Id(rice.GetProperty("source"), "url"));
        Assert.Contains(rice.GetProperty("servings").EnumerateArray(),
            serving => Id(serving, "unit") == "cup_cooked" && serving.GetProperty("milligramsPerUnit").GetInt64() == 158000);
        var raw = await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?q=uncooked%20rice"));
        Assert.Empty(raw.GetProperty("foods").EnumerateArray());
        Assert.Equal("fdc-172421", Id(Assert.Single((await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?q=dal")))
            .GetProperty("foods").EnumerateArray()), "foodId"));
        Assert.Equal(2, (await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?q=mixed%20dish")))
            .GetProperty("foods").GetArrayLength());

        var chosen = new DiaryItemInput(true, new Portion(0.5m, "cup_cooked"), FoodId: "fdc-168878", FoodVersion: 1);
        await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts",
            Lunch with { Items = [chosen with { Portion = new(0.5m, "cup") }] }), 422, "invalid_diary");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts",
            Lunch with { Items = [chosen with { FoodVersion = 2 }] }), 422, "invalid_diary");

        var created = await host.CreateAsync(Lunch with { Items = [chosen] });
        var item = Assert.Single(Items(created));
        Assert.Equal(79000, item.GetProperty("weightMg").GetInt64());
        Assert.Equal(new Nutrition(102700, 22278, 2125, 221), Totals(Document(created)));
        Assert.Equal("catalog", Id(item.GetProperty("origins").GetProperty("kcalMilli"), "kind"));
        Assert.True(item.GetProperty("origins").GetProperty("portion").GetProperty("pinned").GetBoolean());
        var draftId = Id(created, "draftId");
        var updated = await JsonAsync(host.SendAsync(HttpMethod.Put, $"drafts/{draftId}", new
        {
            expectedRevision = 1,
            document = Lunch with { Items = [chosen with { Id = Id(item, "id"), Portion = new(79, "g") }] }
        }));
        var converted = Assert.Single(Items(updated));
        Assert.Equal(Id(item, "id"), Id(converted, "id"));
        Assert.Equal(item.GetProperty("food").GetRawText(), converted.GetProperty("food").GetRawText());
        Assert.Equal(Totals(Document(created)), Totals(Document(updated)));
    }

    [Fact]
    public async Task IncludedUnknownsCannotConfirmButRealZerosAndExcludedComponentsCan()
    {
        await using var host = await StartAsync();
        var whole = new DiaryItemInput(true, new Portion(1, "portion"), Name: "Whole", GroupId: "sample",
            GroupRole: "whole", ManualPerUnit: new(0, 0, 0, 0));
        var component = new DiaryItemInput(false, new Portion(1, "portion"), Name: "Component", GroupId: "sample",
            GroupRole: "component", ManualPerUnit: new(0, 0, 0, null));
        var input = Lunch with { Items = [whole, component], Assumptions = ["Box label"], Questions = ["Fat amount?"] };
        var draft = await host.CreateAsync(input);
        var id = Id(draft, "draftId");
        var items = Items(draft);
        whole = whole with { Id = Id(items[0], "id") };
        component = component with { Id = Id(items[1], "id") };
        Assert.Equal(default, Totals(Document(draft)));
        Assert.Equal("Box label", Document(draft).GetProperty("assumptions")[0].GetString());
        Assert.Equal("Fat amount?", Document(draft).GetProperty("questions")[0].GetString());
        Assert.Equal(JsonValueKind.Null, items[1].GetProperty("nutrition").GetProperty("fatMg").ValueKind);
        Assert.Equal("unknown", Id(items[1].GetProperty("origins").GetProperty("fatMg"), "kind"));

        Task<HttpResponseMessage> Update(int revision, params DiaryItemInput[] changed) =>
            host.SendAsync(HttpMethod.Put, $"drafts/{id}", new
            {
                expectedRevision = revision,
                document = input with { Items = changed }
            });

        await ProblemAsync(Update(1, whole, component with { Included = true }), 422, "invalid_diary");
        var unknown = await JsonAsync(Update(1, whole with { Included = false }, component with { Included = true }));
        Assert.Equal(2, unknown.GetProperty("revision").GetInt32());
        Assert.Equal(0, Document(unknown).GetProperty("totals").GetProperty("kcalMilli").GetInt64());
        Assert.Equal(JsonValueKind.Null, Document(unknown).GetProperty("totals").GetProperty("fatMg").ValueKind);
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{id}/confirm", new { expectedRevision = 2 }, "unknown"),
            422, "invalid_diary");
        Assert.Equal(0L, (await host.TodayAsync()).GetProperty("mealCount").GetInt64());
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM diary_confirmation_receipts"));

        var complete = await JsonAsync(Update(2, whole with { Included = false },
            component with { Included = true, ManualPerUnit = new(0, 0, 0, 0) }));
        var pinned = Items(complete)[1].GetProperty("origins").GetProperty("fatMg");
        Assert.Equal("manual", Id(pinned, "kind"));
        Assert.True(pinned.GetProperty("pinned").GetBoolean());
        var meal = await host.ConfirmAsync(id, 3, "unknown");
        Assert.Equal(default, Totals(Document(meal)));
        var otherDraftId = Id(await host.CreateAsync(), "draftId");
        using var discarded = await host.SendAsync(HttpMethod.Delete, $"drafts/{otherDraftId}?expectedRevision=1");
        Assert.Equal(HttpStatusCode.NoContent, discarded.StatusCode);
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"drafts/{otherDraftId}"), 404, "not_found");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{otherDraftId}/confirm",
            new { expectedRevision = 1 }, "discarded"), 404, "not_found");
        var today = await host.TodayAsync();
        Assert.Equal(1L, today.GetProperty("mealCount").GetInt64());
        Assert.Equal(default, Totals(today));
    }

    [Fact]
    public async Task CorrectionReplacesJustTheRiceUsingTheExactW0FixtureAndGuardsVersions()
    {
        await using var host = await StartAsync();
        var fixture = JsonSerializer.Deserialize<RiceCorrectionFixture>(
            File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "rice-correction.v1.json")),
            new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        var input = Lunch with
        {
            Title = fixture.Title,
            Items = fixture.Components.Select(item => new DiaryItemInput(true, new(item.Quantity, item.Unit),
                Name: item.Name, ManualPerUnit: NutritionFields.From(item.PerUnit))).ToArray()
        };
        var created = await host.CreateAsync(input);
        var draftId = Id(created, "draftId");
        Assert.Equal(0, (await host.TodayAsync()).GetProperty("meals").GetArrayLength());
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{draftId}/confirm", new { expectedRevision = 1 }),
            400, "invalid_idempotency_key");
        var first = await host.ConfirmAsync(draftId, 1, "first");
        var mealId = Id(first, "mealId");
        Assert.Equal(Totals(Document(created)), Totals(await host.TodayAsync()));
        var correction = await JsonAsync(host.SendAsync(HttpMethod.Post, $"meals/{mealId}/corrections",
            new { expectedVersion = 1 }), HttpStatusCode.Created);
        var otherCorrection = await JsonAsync(host.SendAsync(HttpMethod.Post, $"meals/{mealId}/corrections",
            new { expectedVersion = 1 }), HttpStatusCode.Created);
        Assert.Equal(mealId, Id(correction.GetProperty("correction"), "mealId"));
        Assert.Equal(1, correction.GetProperty("correction").GetProperty("expectedVersion").GetInt32());
        var correctionId = Id(correction, "draftId");
        var originalItems = Items(first);
        var change = Assert.Single(fixture.Correction.Operations);
        var edited = input with
        {
            Items = input.Items.Select((item, index) => item with
            {
                Id = Id(originalItems[index], "id"),
                Portion = fixture.Components[index].Id == change.ItemId ? new(change.Quantity, change.Unit) : item.Portion
            }).ToArray()
        };
        var pending = await JsonAsync(host.SendAsync(HttpMethod.Put, $"drafts/{correctionId}",
            new { expectedRevision = 1, document = edited }));
        Assert.Equal(2, pending.GetProperty("revision").GetInt32());
        await ProblemAsync(host.SendAsync(HttpMethod.Put, $"drafts/{correctionId}",
            new { expectedRevision = 1, document = input }), 409, "draft_revision_conflict");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{correctionId}/confirm",
            new { expectedRevision = 1 }, "correction"), 409, "draft_revision_conflict");
        Assert.Equal(Totals(Document(first)), Totals(await host.TodayAsync()));

        var replacement = await host.ConfirmAsync(correctionId, 2, "correction");
        Assert.Equal(mealId, Id(replacement, "mealId"));
        Assert.Equal(2, replacement.GetProperty("version").GetInt32());
        Assert.Equal(fixture.ExpectedReduction, Totals(Document(first)) - Totals(Document(replacement)));
        var updatedItems = Items(replacement);
        Assert.Equal(originalItems.Select(item => Id(item, "id")), updatedItems.Select(item => Id(item, "id")));
        Assert.Equal(originalItems.Skip(1).Select(item => item.GetRawText()), updatedItems.Skip(1).Select(item => item.GetRawText()));
        var today = await host.TodayAsync();
        Assert.Equal(1L, today.GetProperty("mealCount").GetInt64());
        Assert.Equal(Totals(Document(replacement)), Totals(today));
        Assert.Equal(replacement.GetRawText(), (await JsonAsync(host.SendAsync(HttpMethod.Get, $"meals/{mealId}"))).GetRawText());
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{Id(otherCorrection, "draftId")}/confirm",
            new { expectedRevision = 1 }, "older"), 409, "meal_version_conflict");
        await ProblemAsync(host.SendAsync(HttpMethod.Delete, $"meals/{mealId}?expectedVersion=1"),
            409, "meal_version_conflict");
        using var deleted = await host.SendAsync(HttpMethod.Delete, $"meals/{mealId}?expectedVersion=2");
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        Assert.Equal(0L, (await host.TodayAsync()).GetProperty("mealCount").GetInt64());
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals/{mealId}"), 404, "not_found");
        Assert.Equal(first.GetRawText(), (await host.ConfirmAsync(draftId, 1, "first")).GetRawText());
    }
}
