using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private const string MixedPlate = """
        {"groups":[{"label":"Chicken and sides","components":[
          {"name":"Chicken breast with mushrooms and asparagus","preparation":"cooked","placement":"plate","role":"component",
           "portion":{"quantity":150,"unit":"g"},"nutritionEstimate":{"low":[160,3,22,5],"high":[240,9,38,11]}},
          {"name":"Mashed potatoes","preparation":"cooked","placement":"plate","role":"component",
           "portion":{"quantity":120,"unit":"g"},"nutritionEstimate":{"low":[200,20,3,10],"high":[300,30,6,16]}},
          {"name":"Unidentified sauce","preparation":"unknown","placement":"plate","role":"component",
           "portion":{"quantity":30,"unit":"g"},"nutritionEstimate":null}
        ]}],"assumptions":[],"questions":["What was the sauce?"]}
        """;

    [Fact]
    public async Task InitialPhotoComputesMixedPortionAndRepresentativePotatoesWithoutCountingAnUnknownSauce()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Photo = (_, _, _) => Task.FromResult(MixedPlate),
            Edit = (scope, _) => Task.FromResult(PortionOperation(scope.ItemId!, scope.Portion!)) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [MeasuredRice with { Included = false }] });
        var path = PathFor(draft);
        var image = Encode(16, 16, SKEncodedImageFormat.Jpeg);
        var reply = await JsonAsync(Photo(browser, path, image));
        Assert.Equal(1, fake.Generations);
        Assert.Equal("photo-proposal.v1", Text(reply, "schemaVersion"));
        var preview = reply.GetProperty("preview");
        var chicken = Row(preview, 1);
        var potato = Row(preview, 2);
        Assert.Equal(Row(draft.GetProperty("document"), 0).GetRawText(), Row(preview, 0).GetRawText());
        Assert.Equal(JsonValueKind.Null, chicken.GetProperty("food").ValueKind);
        Assert.Equal(new NutritionFields(200000, 6000, 30000, 8000), Nutrients(chicken, "nutrition"));
        Assert.Equal(new NutritionFields(160000, 3000, 22000, 5000), Nutrients(chicken.GetProperty("nutritionEstimate"), "low"));
        Assert.Equal(new NutritionFields(240000, 9000, 38000, 11000), Nutrients(chicken.GetProperty("nutritionEstimate"), "high"));
        Origins(chicken, "estimated");
        Assert.Equal("fdc-169768", Text(potato.GetProperty("food"), "foodId"));
        Assert.Equal(new NutritionFields(127200, 15960, 2364, 6012), Nutrients(potato, "nutrition"));
        Origins(potato, "catalog");
        Assert.Equal(new NutritionFields(), Nutrients(Row(preview, 3), "nutrition"));
        Origins(Row(preview, 3), "unknown");
        Assert.Equal(new NutritionFields(), Totals(preview));
        var coverage = preview.GetProperty("nutritionCoverage");
        Assert.Equal(2, coverage.GetProperty("coveredCount").GetInt32());
        Assert.Equal("Unidentified sauce", Assert.Single(coverage.GetProperty("missingNames").EnumerateArray()).GetString());
        Assert.Equal(new NutritionFields(327200, 21960, 32364, 14012), Nutrients(coverage, "subtotal"));
        Assert.Equal(new NutritionFields(287200, 18960, 24364, 11012), Nutrients(coverage, "low"));
        Assert.Equal(new NutritionFields(367200, 24960, 40364, 17012), Nutrients(coverage, "high"));

        var repeat = await JsonAsync(Photo(browser, path, image));
        Assert.Equal(4, repeat.GetProperty("preview").GetProperty("items").GetArrayLength());
        var measured = await JsonAsync(Chat(browser, path, new ChatInput(1, "Set this item to 75 g.",
            new(SelectedItemId: Text(chicken, "id")), Source(reply))));
        var resized = Row(measured.GetProperty("preview"), 1);
        Assert.Equal(new NutritionFields(100000, 3000, 15000, 4000), Nutrients(resized, "nutrition"));
        Origins(resized, "estimated");
        Assert.Equal(3, fake.Generations);
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        var applied = await Apply(browser, path, measured);
        Assert.Equal(measured.GetProperty("preview").GetRawText(), applied.GetProperty("document").GetRawText());
        await AssertNoMeal(browser);
    }

    private static NutritionFields Nutrients(JsonElement row, string property) =>
        row.GetProperty(property).Deserialize<NutritionFields>(ProposalContracts.StrictJson)!;

    private static void Origins(JsonElement item, string kind)
    {
        foreach (var field in new[] { "kcalMilli", "carbsMg", "proteinMg", "fatMg" })
        {
            var origin = item.GetProperty("origins").GetProperty(field);
            Assert.Equal(kind, Text(origin, "kind"));
            Assert.False(origin.GetProperty("pinned").GetBoolean());
        }
    }
}
