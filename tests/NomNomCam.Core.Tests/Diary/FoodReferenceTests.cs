using System.Diagnostics;
using System.Net;
using System.Text.Json;
using NomNomCam.Core;
using NomNomCam.Core.Diary;
using Xunit;
using Xunit.Abstractions;
using static NomNomCam.Core.Tests.Diary.DiaryTestHost;

namespace NomNomCam.Core.Tests.Diary;

public sealed class FoodReferenceTests(ITestOutputHelper output)
{
    private const string Mila = "label-mila-classic-pork-xlb";

    [Fact]
    public void SteakFriesFindPotatoSidesAndKeepRetailLabelsSeparateFromFriedSteak()
    {
        var sides = FoodReferenceSearch.Search("steak fries", 30);
        Assert.Contains(sides.Take(6), hit => hit.Kind == "ingredient" && hit.Food.FoodId == "fdc-168445");
        Assert.Contains(sides, hit => hit.Food.Name.Contains("steak cut fries", StringComparison.OrdinalIgnoreCase));
        Assert.DoesNotContain(sides, hit => hit.Food.Name.Contains("fried steak", StringComparison.OrdinalIgnoreCase));
        var label = Assert.Single(sides.Take(6), hit => hit.Brand == "RED ROBIN");
        Assert.Equal(("packaged", "similar", "fdc-2447283"), (label.Kind, label.Match, label.Food.FoodId));
        Assert.Null(label.Food.Restaurant);
        Assert.Equal(84000, Assert.Single(label.Food.Servings, serving => serving.Unit == "label_serving").MilligramsPerUnit);
        Assert.Equal(label.Food.FoodId, FoodReferenceSearch.Search("Red Robin steak fries", 1).Single().Food.FoodId);
        Assert.DoesNotContain(FoodReferenceSearch.Search("steak-cut fries", 30),
            hit => hit.Food.Name.Contains("fried steak", StringComparison.OrdinalIgnoreCase));

        var steaks = FoodReferenceSearch.Search("country-fried steak", 30);
        Assert.Contains(steaks, hit => hit.Brand == "TYSON" && hit.Food.Name.StartsWith("COUNTRY FRIED STEAK", StringComparison.Ordinal));
        Assert.DoesNotContain(steaks, hit => hit.Food.Name.Contains("steak fries", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public void UnlistedBurgerOffersGenericComparisonsRatherThanAnotherChain()
    {
        var alternatives = FoodReferenceSearch.Search("Royal Burger", 6);
        Assert.Equal("Hamburger, NFS", alternatives[0].Food.Name);
        Assert.All(alternatives, hit =>
        {
            Assert.Equal(("prepared", "similar", "broader"), (hit.Kind, hit.Match, hit.Basis));
            Assert.StartsWith("Hamburger,", hit.Food.Name);
            Assert.Null(hit.Food.Restaurant);
        });
        var specific = FoodReferenceSearch.Search("Hamburger (McDonalds)", 1).Single();
        Assert.Equal(("Hamburger (McDonalds)", "exactName"), (specific.Food.Name, specific.Match));
    }

    [Theory]
    [InlineData("steamed pork xiao long bao")]
    [InlineData("pork xiaolongbao")]
    [InlineData("pork xiaolongbo")]
    [InlineData("house pork soup dumplngs with ginger")]
    [InlineData("pork 小籠包")]
    public void DishAliasesKeepPorkProductsAboveOtherFillingsAndKeepSoupDistinct(string query)
    {
        var choices = FoodReferenceSearch.Search(query, 30);
        Assert.All(choices, hit => Assert.Equal("similar", hit.Match));
        Assert.Equal(choices.Length, choices.Select(hit => hit.Food.FoodId).Distinct().Count());
        var first = choices.Take(3).Select(hit => hit.Food.FoodId).ToArray();
        Assert.Contains("fdc-2584783", first);
        Assert.Contains("fdc-2678332", first);
        Assert.Contains(Mila, first);
        Assert.Contains(choices.Skip(3), hit => hit.Brand == "MILA" && hit.Food.FoodId == "fdc-2608525");
        Assert.Contains(choices, hit => hit.Kind == "prepared" && hit.Food.FoodId == "fdc-2708708");
        Assert.All(choices.Where(hit => hit.Food.FoodId is "fdc-2708708" or "fdc-2608525"), hit => Assert.Equal("broader", hit.Basis));
        Assert.DoesNotContain(choices, hit => hit.Food.Name.Contains("dumpling soup", StringComparison.OrdinalIgnoreCase) ||
            hit.Food.Name.Contains("fried", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public void PreparedIngredientAndBrandedReferencesRetainTheirOwnSourceAndSearchLimits()
    {
        var old = FoodCatalog.Search("pork xiao long bao", 30);
        Assert.Empty(old);
        Assert.DoesNotContain(FoodCatalog.Search("lentils", 30), food => food.Name.Equals("lentils", StringComparison.OrdinalIgnoreCase));
        var rice = FoodReferenceSearch.Search("cooked rice", 1)[0];
        Assert.Equal(("fdc-168878", "prepared"), (rice.Food.FoodId, rice.Kind));
        var thai = FoodReferenceSearch.Search("Pad Thai with chicken", 1)[0];
        Assert.Equal(("fdc-2708806", "exactName"), (thai.Food.FoodId, thai.Match));
        Assert.Equal("name", thai.Basis);
        Assert.Contains(FoodReferenceSearch.Search("pork xiaolongbao", 10), hit => hit.Brand == "LAOBAN DUMPLINGS" && hit.Basis == "dishAlias");
        Assert.Contains(FoodReferenceSearch.Search("raw onions", 20), hit => hit.Kind == "ingredient" && hit.Food.FoodId == "fdc-170000");
        Assert.Contains(FoodReferenceSearch.Search("aubergines", 20), hit => hit.Food.Name.Contains("eggplant", StringComparison.OrdinalIgnoreCase));
        Assert.Contains(FoodReferenceSearch.Search("Oreo chocolate sandwich cookies", 20), hit => hit.Brand == "OREO" &&
            hit.Food.Source.Dataset == "FoodData Central Global Branded");
        var chicken = FoodReferenceSearch.Search("MìLà chicken xiaolongbao", 1)[0];
        Assert.Equal(("fdc-2608525", "MILA", "similar"), (chicken.Food.FoodId, chicken.Brand, chicken.Match));
        Assert.Equal(Mila, FoodReferenceSearch.Search("MìLà Classic Pork Xiao Long Bao", 1)[0].Food.FoodId);
        Assert.Equal("exactName", FoodReferenceSearch.Search("MìLà Classic Pork Xiao Long Bao", 1)[0].Match);
        Assert.Empty(FoodReferenceSearch.Search("Moonlight special XJ04", 30));
        Assert.Empty(FoodReferenceSearch.Search("!!!", 5));
        Assert.Empty(FoodReferenceSearch.Search("chicken", 0));
        Assert.Equal(30, FoodReferenceSearch.Search("chicken", int.MaxValue).Length);
        Assert.Equal(FoodCatalog.Search("", 5), FoodReferenceSearch.Search("  ", 5).Select(hit => hit.Food));
    }

    [Fact]
    public async Task PrivateChooserProvidesVersionedLabelsAndScalesOnlyDocumentedPieces()
    {
        await using var host = await StartAsync();
        const string path = "foods/references?query=pork%20xiao%20long%20bao";
        var old = await JsonAsync(host.SendAsync(HttpMethod.Get, "foods?query=pork%20xiao%20long%20bao"));
        Assert.Empty(old.GetProperty("foods").EnumerateArray());
        using var guest = await host.SendAsync(HttpMethod.Get, path, owner: null);
        Assert.Equal(HttpStatusCode.Unauthorized, guest.StatusCode);
        await ProblemAsync(host.SendAsync(HttpMethod.Get, path + "&limit=31"), 400, "invalid_request");
        await ProblemAsync(host.SendAsync(HttpMethod.Get, "foods/references?query=" + new string('a', 121)), 400, "invalid_request");
        var response = await JsonAsync(host.SendAsync(HttpMethod.Get, path));
        var matches = response.GetProperty("matches").EnumerateArray().ToArray();
        var result = Assert.Single(matches, hit => Id(hit.GetProperty("food"), "foodId") == Mila);
        Assert.Equal(("manufacturer", "similar", "MìLà"), (Id(result, "kind"), Id(result, "match"), Id(result, "brand")));
        var label = result.GetProperty("food");
        var src = label.GetProperty("source");
        Assert.Equal(JsonValueKind.Null, src.GetProperty("publishedOn").ValueKind);
        Assert.Equal(("MìLà", "2026-12-07", "https://eatmila.com/products/classic-pork-xiao-long-bao"),
            (Id(src, "publisher"), Id(src, "retrievedOn"), Id(src, "url")));
        Assert.Equal(75_000, label.GetProperty("nutritionServingWeightMg").GetInt64());
        Assert.Equal(14_000, label.GetProperty("nutritionPerServing").GetProperty("carbsMg").GetInt64());
        var laoban = Assert.Single(matches, hit => Id(hit.GetProperty("food"), "foodId") == "fdc-2584783").GetProperty("food");
        Assert.Equal(60000, laoban.GetProperty("servings")[1].GetProperty("milligramsPerUnit").GetInt64());
        Assert.DoesNotContain(laoban.GetProperty("servings").EnumerateArray(), serving => Id(serving, "unit") == "piece");

        var choice = new DiaryItemInput(true, new(4, "piece"), FoodId: Mila, FoodVersion: 1);
        foreach (var invalid in new[] { choice with { FoodId = "fdc-2584783" }, choice with { FoodId = "fdc-2708708" },
            choice with { FoodVersion = 2 } })
            await ProblemAsync(host.SendAsync(HttpMethod.Post, "drafts", Lunch with { Items = [invalid] }), 422, "invalid_diary");
        var draft = await host.CreateAsync(Lunch with { Items = [choice] });
        var saved = Assert.Single(Items(draft));
        Assert.True(JsonElement.DeepEquals(label, saved.GetProperty("food")));
        Assert.Equal(new Nutrition(200000, 18667, 9333, 9333), Totals(Document(draft)));
        var revision = await JsonAsync(host.SendAsync(HttpMethod.Patch, $"drafts/{Id(draft, "draftId")}", new
        {
            expectedRevision = 1,
            document = Lunch with { Items = [choice with { Id = Id(saved, "id"), Portion = new(10, "piece") }] }
        }));
        Assert.True(JsonElement.DeepEquals(label, Items(revision)[0].GetProperty("food")));
        Assert.Equal(new Nutrition(500000, 46667, 23333, 23333), Totals(Document(revision)));
        Assert.Empty((await JsonAsync(host.SendAsync(HttpMethod.Get, "meals"))).GetProperty("meals").EnumerateArray());
    }

    [Fact]
    public void RealCatalogWarmLookupsDoNotMaterializeTheWholeBrandedCatalog()
    {
        var retained = GC.GetTotalMemory(true);
        var watch = Stopwatch.StartNew();
        Assert.NotEmpty(FoodReferenceSearch.Search("pork xiaolongbao", 20));
        output.WriteLine($"First query {watch.Elapsed.TotalMilliseconds:F1} ms; managed live delta {(GC.GetTotalMemory(true) - retained) / 1048576d:F1} MiB.");
        foreach (var query in new[] { "pork xiaolongbao", "Oreo sandwich cookies", "rice", "raw onions", "Moonlight special XJ04" })
        {
            var elapsed = new List<double>();
            var allocated = GC.GetAllocatedBytesForCurrentThread();
            for (var i = 0; i < 10; i++)
            {
                watch.Restart();
                _ = FoodReferenceSearch.Search(query, 20);
                elapsed.Add(watch.Elapsed.TotalMilliseconds);
            }
            var meanBytes = (GC.GetAllocatedBytesForCurrentThread() - allocated) / 10;
            output.WriteLine($"{query}: median {elapsed.Order().ElementAt(5):F2} ms, {meanBytes / 1048576d:F2} MiB allocated/request.");
            Assert.True(meanBytes < 16 * 1024 * 1024, $"Query allocated {meanBytes} bytes.");
        }
    }
}
