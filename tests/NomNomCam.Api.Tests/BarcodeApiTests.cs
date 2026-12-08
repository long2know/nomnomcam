using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using NomNomCam.Core.Diary;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed class BarcodeApiTests
{
    [Theory]
    [InlineData("044000032029", "00044000032029")]
    [InlineData("0044000032029", "00044000032029")]
    [InlineData("00044000032029", "00044000032029")]
    [InlineData("3501940287003", "03501940287003")]
    [InlineData("96385074", "00000096385074")]
    [InlineData("10012345000017", "10012345000017")]
    [InlineData("044000032028", null)]
    [InlineData("00000000", null)]
    [InlineData("０44000032029", null)]
    [InlineData("https://example.test/044000032029", null)]
    public void NormalizesOnlyCheckDigitValidAsciiGtins(string input, string? expected)
    {
        Assert.Equal(expected is not null, Gtin.TryNormalize(input, out var actual));
        Assert.Equal(expected ?? "", actual);
    }

    [Fact]
    public async Task PrivateLookupResolvesExactLabelAndDiaryRecalculatesTheChosenAmount()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var browser = IdentityTestSite.Browser(app);
        const string path = "/foods/barcode?code=";
        using (var guest = await browser.SendAsync(HttpMethod.Get, path + "044000032029"))
        {
            Assert.Equal(HttpStatusCode.Unauthorized, guest.StatusCode);
            IdentityApiTests.AssertPrivate(guest);
        }

        await SignInAsync(browser, site.Mail, "synthetic-barcode@example.test");
        using var response = await browser.SendAsync(HttpMethod.Get, path + "044000032029");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        IdentityApiTests.AssertPrivate(response);
        var lookup = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("00044000032029", Text(lookup, "gtin"));
        var match = lookup.GetProperty("match");
        Assert.Equal("OREO", Text(match, "brand"));
        var food = match.GetProperty("food");
        Assert.Equal("CHOCOLATE SANDWICH COOKIES, CHOCOLATE", Text(food, "name"));
        Assert.Equal("fdc-2500691", Text(food, "foodId"));
        Assert.Equal(1, food.GetProperty("version").GetInt32());
        Assert.Equal("FoodData Central Global Branded", Text(food.GetProperty("source"), "dataset"));
        Assert.Equal("2023-03-16", Text(food.GetProperty("source"), "publishedOn"));
        Assert.Equal("https://fdc.nal.usda.gov/food-details/2500691/nutrients", Text(food.GetProperty("source"), "url"));
        AssertNutrition(food.GetProperty("per100Grams"), 471000, 73500, 2940, 20600);
        Assert.Collection(food.GetProperty("servings").EnumerateArray(),
            grams => { Assert.Equal("g", Text(grams, "unit")); Assert.Equal(1000, grams.GetProperty("milligramsPerUnit").GetInt32()); },
            serving => {
                Assert.Equal("label_serving", Text(serving, "unit"));
                Assert.Equal(34000, serving.GetProperty("milligramsPerUnit").GetInt32());
            });
        var ean = await JsonAsync(browser.SendAsync(HttpMethod.Get, path + "0044000032029"));
        Assert.Equal(lookup.GetRawText(), ean.GetRawText());
        Assert.Null(FoodCatalog.Find("fdc-2500691", 2));
        Assert.DoesNotContain(FoodCatalog.Search("oreo", 30), item => item.FoodId == "fdc-2500691");

        await ProblemAsync(browser.SendAsync(HttpMethod.Get, path + "044000032028"), HttpStatusCode.BadRequest, "invalid_barcode");
        await ProblemAsync(browser.SendAsync(HttpMethod.Get, path + "044000032029&code=0044000032029"),
            HttpStatusCode.BadRequest, "invalid_request");
        var missing = await JsonAsync(browser.SendAsync(HttpMethod.Get, path + "99999999999997"));
        Assert.Equal("99999999999997", Text(missing, "gtin"));
        Assert.Equal(JsonValueKind.Null, missing.GetProperty("match").ValueKind);

        await using var db = IdentityTestSite.OpenDatabase(app);
        await using var command = db.CreateCommand();
        command.CommandText = "SELECT (SELECT COUNT(*) FROM diary_drafts) + (SELECT COUNT(*) FROM diary_meals)";
        Assert.Equal(0L, await command.ExecuteScalarAsync());

        var input = new DiaryDocumentInput("Synthetic barcode meal", "2026-12-05T12:00:00Z", new(2026, 12, 5),
            [new(true, new Portion(0.5m, "label_serving"), FoodId: "fdc-2500691", FoodVersion: 1)]);
        var draft = await JsonAsync(browser.SendAsync(HttpMethod.Post, "/drafts", input), HttpStatusCode.Created);
        var item = Assert.Single(draft.GetProperty("document").GetProperty("items").EnumerateArray());
        Assert.Equal(food.GetRawText(), item.GetProperty("food").GetRawText());
        Assert.Equal(17000, item.GetProperty("weightMg").GetInt32());
        AssertNutrition(item.GetProperty("nutrition"), 80070, 12495, 500, 3502);
        Assert.Equal("catalog", Text(item.GetProperty("origins").GetProperty("kcalMilli"), "kind"));
        command.CommandText = "SELECT COUNT(*) FROM diary_meals";
        Assert.Equal(0L, await command.ExecuteScalarAsync());
    }

    private static string Text(JsonElement json, string name) => json.GetProperty(name).GetString()!;

    private static void AssertNutrition(JsonElement value, int energy, int carbs, int protein, int fat)
    {
        Assert.Equal(energy, value.GetProperty("kcalMilli").GetInt32());
        Assert.Equal(carbs, value.GetProperty("carbsMg").GetInt32());
        Assert.Equal(protein, value.GetProperty("proteinMg").GetInt32());
        Assert.Equal(fat, value.GetProperty("fatMg").GetInt32());
    }
}
