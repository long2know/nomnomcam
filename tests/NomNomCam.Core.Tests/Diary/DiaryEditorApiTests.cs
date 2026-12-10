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
        var result = await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?query=cooked%20rice"));
        var rice = result.GetProperty("foods")[0];
        Assert.Equal("fdc-168878", Id(rice, "foodId"));
        Assert.Equal(1, rice.GetProperty("version").GetInt32());
        Assert.Equal("FoodData Central SR Legacy", Id(rice.GetProperty("source"), "dataset"));
        Assert.Contains("fdc.nal.usda.gov/food-details/168878", Id(rice.GetProperty("source"), "url"));
        Assert.Contains(rice.GetProperty("servings").EnumerateArray(),
            serving => Id(serving, "unit") == "cup_cooked" && serving.GetProperty("milligramsPerUnit").GetInt64() == 158000);
        var raw = await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?query=uncooked%20rice"));
        Assert.Empty(raw.GetProperty("foods").EnumerateArray());
        Assert.Equal("fdc-172421", Id(Assert.Single((await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?query=dal")))
            .GetProperty("foods").EnumerateArray()), "foodId"));
        Assert.Equal(2, (await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?query=mixed%20dish")))
            .GetProperty("foods").GetArrayLength());
        await ProblemAsync(host.SendAsync(HttpMethod.Get, "foods?q=rice"), 400, "invalid_request");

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
        var updated = await JsonAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{draftId}", new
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
    public void PreparedFoodSearchKeepsAmbiguousChoicesAndRanksCloserNamesFirst()
    {
        var matches = FoodCatalog.Search("Thai, Pad", 10);
        Assert.Equal(5, matches.Length);
        Assert.All(matches, food => Assert.StartsWith("Pad Thai", food.Name));
        Assert.Equal(matches[..2], FoodCatalog.Search("pad-thai", 2));
        Assert.Equal("fdc-2708806", Assert.Single(FoodCatalog.Search("Chicken / Thai Pad", 1)).FoodId);
        Assert.Equal("fdc-2706592", Assert.Single(FoodCatalog.Search("beef-stew", 1)).FoodId);
        Assert.Empty(FoodCatalog.Search("uncooked pad thai", 10));
        Assert.Empty(FoodCatalog.Search("unknown", 10));

        var broad = FoodCatalog.Search("chicken", int.MaxValue);
        Assert.Equal(30, broad.Length);
        Assert.Equal(broad.Length, broad.Select(food => food.FoodId).Distinct().Count());
        Assert.Equal(broad, FoodCatalog.Search("Chicken!", 30));
    }

    [Fact]
    public async Task PreparedDishReferenceUsesExplicitSelectionAndMeasuredGramNutrition()
    {
        await using var host = await StartAsync();
        var result = await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?query=beef%2C%20stir-fry&limit=1"));
        var food = Assert.Single(result.GetProperty("foods").EnumerateArray());
        var name = Id(food, "name");
        var source = food.GetProperty("source");
        Assert.Equal("fdc-2706751", Id(food, "foodId"));
        Assert.Equal("Stir fried beef and vegetables in soy sauce", name);
        Assert.Empty(Id(food, "preparation"));
        Assert.Equal("USDA Agricultural Research Service", Id(source, "publisher"));
        Assert.Equal("FoodData Central FNDDS 2021–2023", Id(source, "dataset"));
        Assert.Equal("2024-10-31", Id(source, "publishedOn"));
        Assert.Equal("https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_survey_food_json_2024-10-31.zip",
            Id(source, "url"));
        var serving = Assert.Single(food.GetProperty("servings").EnumerateArray());
        Assert.Equal("g", Id(serving, "unit"));
        Assert.Equal(1000, serving.GetProperty("milligramsPerUnit").GetInt64());
        Assert.Equal(new Nutrition(102000, 4440, 10700, 4810),
            food.GetProperty("per100Grams").Deserialize<Nutrition>(new JsonSerializerOptions(JsonSerializerDefaults.Web)));

        var unknown = await host.CreateAsync(Lunch with { Items = [new(true, new Portion(162, "g"), Name: name)] });
        var unselected = Assert.Single(Items(unknown));
        Assert.Equal(JsonValueKind.Null, unselected.GetProperty("food").ValueKind);
        Assert.Equal(JsonValueKind.Null, unselected.GetProperty("nutrition").GetProperty("kcalMilli").ValueKind);

        var chosen = new DiaryItemInput(true, new Portion(162, "g"), FoodId: Id(food, "foodId"),
            FoodVersion: food.GetProperty("version").GetInt32());
        Assert.Equal(1, chosen.FoodVersion);
        await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts",
            Lunch with { Items = [chosen with { Portion = new(1, "cup") }] }), 422, "invalid_diary");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts",
            Lunch with { Items = [chosen with { FoodVersion = 2 }] }), 422, "invalid_diary");

        var draft = await host.CreateAsync(Lunch with { Items = [chosen] });
        var item = Assert.Single(Items(draft));
        Assert.Equal(162000, item.GetProperty("weightMg").GetInt64());
        Assert.Equal(food.GetRawText(), item.GetProperty("food").GetRawText());
        Assert.Equal("catalog", Id(item.GetProperty("origins").GetProperty("kcalMilli"), "kind"));
        var receipt = await host.ConfirmAsync(Id(draft, "draftId"), 1, "fndds-reference");
        var meal = await host.MealAsync(Id(receipt, "mealId"));
        Assert.Equal(new Nutrition(165240, 7193, 17334, 7792), Totals(Document(meal)));
    }

    [Fact]
    public async Task PartialNutritionCanBeConfirmedAndCorrectedWithoutChangingIdentityOrCountingExcludedAlternatives()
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
            host.SendAsync(HttpMethod.Patch, $"drafts/{id}", new
            {
                expectedRevision = revision,
                document = input with { Items = changed }
            });

        await ProblemAsync(Update(1, whole, component with { Included = true }), 422, "invalid_diary");
        await JsonAsync(Update(1, whole with { Included = false }, component));
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{id}/confirm", new { expectedRevision = 2 }, "unknown"),
            422, "invalid_diary");
        Assert.Equal(0L, (await host.DayAsync()).GetProperty("mealCount").GetInt64());
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM diary_confirmation_receipts"));

        whole = whole with { Included = false };
        component = component with { Included = true };
        var partial = await JsonAsync(Update(2, whole, component));
        var outcome = await host.ConfirmAsync(id, 3, "unknown");
        var mealId = Id(outcome, "mealId");
        Assert.Equal(Document(partial).GetRawText(), Document(await host.MealAsync(mealId)).GetRawText());
        var day = await host.DayAsync();
        foreach (var summary in new[] { Document(partial), day, day.GetProperty("meals")[0] })
        {
            Assert.Equal(new NutritionFields(0, 0, 0, null), Fields(summary, "totals"));
            Assert.Equal(new NutritionFields(0, 0, 0, null), Fields(summary, "knownSubtotal"));
        }
        Assert.Equal(outcome.GetRawText(), (await host.ConfirmAsync(id, 3, "unknown")).GetRawText());

        var edit = await JsonAsync(host.SendAsync(HttpMethod.Post, $"meals/{mealId}/edit-draft", new { expectedVersion = 1 }),
            HttpStatusCode.Created);
        var editId = Id(edit, "draftId");
        var complete = await JsonAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{editId}", new
        {
            expectedRevision = 1,
            document = input with { Items = [whole, component with { ManualPerUnit = new(0, 0, 0, 0) }] }
        }));
        var pinned = Items(complete)[1].GetProperty("origins").GetProperty("fatMg");
        Assert.Equal("manual", Id(pinned, "kind"));
        Assert.True(pinned.GetProperty("pinned").GetBoolean());
        var corrected = await host.ConfirmAsync(editId, 2, "filled");
        Assert.Equal(mealId, Id(corrected, "mealId"));
        Assert.Equal(2, corrected.GetProperty("version").GetInt32());
        Assert.Equal(corrected.GetRawText(), (await host.ConfirmAsync(editId, 2, "filled")).GetRawText());
        var meal = await host.MealAsync(mealId);
        Assert.Equal(default, Totals(Document(meal)));
        var otherDraftId = Id(await host.CreateAsync(), "draftId");
        using var discarded = await host.SendAsync(HttpMethod.Delete, $"drafts/{otherDraftId}?expectedRevision=1");
        Assert.Equal(HttpStatusCode.NoContent, discarded.StatusCode);
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"drafts/{otherDraftId}"), 404, "not_found");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{otherDraftId}/confirm",
            new { expectedRevision = 1 }, "discarded"), 404, "not_found");
        var today = await host.DayAsync();
        Assert.Equal(1L, today.GetProperty("mealCount").GetInt64());
        Assert.Equal(default, Totals(today));
        Assert.False(today.TryGetProperty("knownSubtotal", out _));
    }

    [Fact]
    public async Task DaySubtotalIncludesEveryPageButOnlyKnownIncludedContributions()
    {
        await using var host = await StartAsync();
        var sauce = new DiaryItemInput(true, new(1, "unspecified"), Name: "House sauce");
        var unknown = await host.CreateAsync(Lunch with { Items = [sauce] });
        var first = Id(await host.ConfirmAsync(Id(unknown, "draftId"), 1, "sauce"), "mealId");
        Assert.Equal(Items(unknown)[0].GetRawText(), Items(await host.MealAsync(first))[0].GetRawText());
        Assert.Equal(new NutritionFields(), Fields(await host.DayAsync(), "knownSubtotal"));
        await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts", Lunch with
        {
            Items = [sauce with { Portion = new(2, "unspecified") }]
        }), 422, "invalid_diary");

        var mixed = await host.CreateAsync(Lunch with
        {
            EatenAtUtc = "2026-12-05T13:00:00Z",
            Items = [sauce, new(true, new(0.5m, "cup"), Name: "Label", ManualPerUnit: new(3, 0, null, 2)),
                Lunch.Items[0] with { Included = false }]
        });
        var second = Id(await host.ConfirmAsync(Id(mixed, "draftId"), 1, "mixed"), "mealId");
        Assert.Equal(new NutritionFields(2, 0, null, 1), Fields(await host.DayAsync(), "knownSubtotal"));
        var complete = await host.CreateAsync(Lunch with { EatenAtUtc = "2026-12-05T14:00:00Z" });
        await host.ConfirmAsync(Id(complete, "draftId"), 1, "beans");
        var day = await host.DayAsync(query: "?limit=1");
        Assert.Equal(3, day.GetProperty("mealCount").GetInt32());
        Assert.Equal(new NutritionFields(), Fields(day, "totals"));
        Assert.Equal(new NutritionFields(100002, 18000, 7000, 1001), Fields(day, "knownSubtotal"));
        Assert.False(Assert.Single(day.GetProperty("meals").EnumerateArray()).TryGetProperty("knownSubtotal", out _));
        var page = await JsonAsync(host.SendAsync(HttpMethod.Get,
            $"meals?from=2026-12-05&to=2026-12-05&limit=1&cursor={Uri.EscapeDataString(Id(day, "nextCursor"))}"));
        var summary = Assert.Single(page.GetProperty("meals").EnumerateArray());
        Assert.Equal(second, Id(summary, "mealId"));
        Assert.Equal(new NutritionFields(), Fields(summary, "totals"));
        Assert.Equal(new NutritionFields(2, 0, null, 1), Fields(summary, "knownSubtotal"));

        foreach (var id in new[] { first, second })
        {
            using var deleted = await host.SendAsync(HttpMethod.Delete, $"meals/{id}?expectedVersion=1");
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        }
        var remaining = await host.DayAsync();
        Assert.Equal(1, remaining.GetProperty("mealCount").GetInt32());
        Assert.Equal(Totals(Document(complete)), Totals(remaining));
        Assert.False(remaining.TryGetProperty("knownSubtotal", out _));
    }

    private static NutritionFields Fields(JsonElement value, string name) =>
        value.GetProperty(name).Deserialize<NutritionFields>(JsonSerializerOptions.Web)!;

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
        Assert.Equal(0, (await host.DayAsync()).GetProperty("meals").GetArrayLength());
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{draftId}/confirm", new { expectedRevision = 1 }),
            400, "invalid_idempotency_key");
        var originalOutcome = await host.ConfirmAsync(draftId, 1, "first");
        var mealId = Id(originalOutcome, "mealId");
        var first = await host.MealAsync(mealId);
        Assert.Equal(Totals(Document(created)), Totals(await host.DayAsync()));
        var correction = await JsonAsync(host.SendAsync(HttpMethod.Post, $"meals/{mealId}/edit-draft",
            new { expectedVersion = 1 }), HttpStatusCode.Created);
        var otherCorrection = await JsonAsync(host.SendAsync(HttpMethod.Post, $"meals/{mealId}/edit-draft",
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
        var pending = await JsonAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{correctionId}",
            new { expectedRevision = 1, document = edited }));
        Assert.Equal(2, pending.GetProperty("revision").GetInt32());
        await ProblemAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{correctionId}",
            new { expectedRevision = 1, document = input }), 409, "draft_revision_conflict");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{correctionId}/confirm",
            new { expectedRevision = 1 }, "correction"), 409, "draft_revision_conflict");
        Assert.Equal(Totals(Document(first)), Totals(await host.DayAsync()));

        var replacementOutcome = await host.ConfirmAsync(correctionId, 2, "correction");
        Assert.Equal(mealId, Id(replacementOutcome, "mealId"));
        Assert.Equal(2, replacementOutcome.GetProperty("version").GetInt32());
        var replacement = await host.MealAsync(mealId);
        Assert.Equal(2, replacement.GetProperty("version").GetInt32());
        Assert.Equal(Document(pending).GetRawText(), Document(replacement).GetRawText());
        Assert.Equal(fixture.ExpectedReduction, Totals(Document(first)) - Totals(Document(replacement)));
        var updatedItems = Items(replacement);
        Assert.Equal(originalItems.Select(item => Id(item, "id")), updatedItems.Select(item => Id(item, "id")));
        Assert.Equal(originalItems.Skip(1).Select(item => item.GetRawText()), updatedItems.Skip(1).Select(item => item.GetRawText()));
        var today = await host.DayAsync();
        Assert.Equal(1L, today.GetProperty("mealCount").GetInt64());
        Assert.Equal(Totals(Document(replacement)), Totals(today));
        var staleDraftId = Id(otherCorrection, "draftId");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{staleDraftId}/confirm",
            new { expectedRevision = 1 }, "older"), 409, "meal_version_conflict");
        var unrelatedDraftId = Id(await host.CreateAsync(Lunch with { Title = "Separate lunch" }), "draftId");
        await ProblemAsync(host.SendAsync(HttpMethod.Delete, $"meals/{mealId}?expectedVersion=1"),
            409, "meal_version_conflict");
        Assert.Equal(2L, await host.ScalarAsync("SELECT count(*) FROM diary_drafts"));
        using var deleted = await host.SendAsync(HttpMethod.Delete, $"meals/{mealId}?expectedVersion=2");
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        Assert.Equal(0L, (await host.DayAsync()).GetProperty("mealCount").GetInt64());
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"meals/{mealId}"), 404, "not_found");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, $"drafts/{staleDraftId}"), 404, "not_found");
        await ProblemAsync(host.SendAsync(HttpMethod.Post, $"drafts/{staleDraftId}/confirm",
            new { expectedRevision = 1 }, "older"), 404, "not_found");
        Assert.Equal(0L, await host.ScalarAsync("SELECT count(*) FROM diary_meals"));
        Assert.Equal(1L, await host.ScalarAsync("SELECT count(*) FROM diary_drafts"));
        var unrelated = await JsonAsync(host.SendAsync(HttpMethod.Get, $"drafts/{unrelatedDraftId}"));
        Assert.Equal("Separate lunch", Id(Document(unrelated), "title"));
        Assert.Equal("draft_id,meal_id,meal_version,owner_id,revision", await host.ScalarAsync("""
            SELECT group_concat(name) FROM (SELECT name FROM pragma_table_info('diary_confirmations') ORDER BY name)
            """));
        Assert.Equal("draft_id,key,owner_id", await host.ScalarAsync("""
            SELECT group_concat(name) FROM (SELECT name FROM pragma_table_info('diary_confirmation_receipts') ORDER BY name)
            """));
        Assert.Equal(originalOutcome.GetRawText(), (await host.ConfirmAsync(draftId, 1, "first")).GetRawText());
        Assert.Equal(originalOutcome.GetRawText(), (await host.ConfirmAsync(draftId, 1, "first-other-key")).GetRawText());
        Assert.Equal(replacementOutcome.GetRawText(), (await host.ConfirmAsync(correctionId, 2, "correction")).GetRawText());
    }
}
