using System.Net;
using System.Text.Json;
using NomNomCam.Core.Diary;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed class RestaurantLookupApiTests
{
    private const string Lookup = "/restaurants/lookup";
    private const string Serving = "listed_serving";
    private const string Burger = "Cheeseburger Protein Style";
    private const string Restaurant = "In-N-Out Burger";
    private const string Revision = "c5f7089b534fc794e89ac612c8866d735080ada2";
    private static readonly object Phrase = new { query = "Cheeseburger Protein Style from In-N-Out" };

    [Fact]
    public async Task PrivateLookupDistinguishesRestaurantsSizesAndUnresolvedPublishedRowsWithoutWriting()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var browser = IdentityTestSite.Browser(app);
        await browser.BootstrapAsync();
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, Lookup, Phrase),
            HttpStatusCode.Unauthorized, "authentication_required");
        await SignInAsync(browser, site.Mail, "restaurant-lookup@example.test");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, Lookup, Phrase, request => request.Headers.Remove("X-CSRF-Token")),
            HttpStatusCode.Forbidden, "invalid_csrf");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, Lookup + "?dish=fries", Phrase),
            HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, Lookup, new { query = "Burger", restaurant = Restaurant }),
            HttpStatusCode.BadRequest, "invalid_request");

        var exact = await Search(browser, Phrase);
        Assert.Equal("exact", Text(exact, "match"));
        var food = Assert.Single(exact.GetProperty("foods").EnumerateArray());
        Assert.Equal(Restaurant, Text(food, "restaurant"));
        Assert.Equal(Burger, Text(food, "name"));
        Assert.Equal(JsonValueKind.Null, food.GetProperty("per100Grams").ValueKind);
        var serving = Assert.Single(food.GetProperty("servings").EnumerateArray());
        Assert.Equal(Serving, Text(serving, "unit"));
        Assert.Equal(JsonValueKind.Null, serving.GetProperty("milligramsPerUnit").ValueKind);
        AssertNutrition(food.GetProperty("nutritionPerServing"), 280000, 11000, 16000, 19000);
        var source = food.GetProperty("source");
        Assert.Equal("Snackly", Text(source, "publisher"));
        Assert.Equal("https://caloaiapp.com/coach-score-index", Text(source, "url"));
        Assert.Equal("2026-12-06", Text(source, "publishedOn"));
        Assert.Equal("CC BY 4.0", Text(source, "license"));
        Assert.Equal("https://creativecommons.org/licenses/by/4.0/", Text(source, "licenseUrl"));
        Assert.Equal(Revision, Text(source, "revision"));
        Assert.Contains(Revision, Text(source, "snapshotUrl"));

        foreach (var phrase in new[] { $"{Burger} from In-N-Out in Kent, WA.", $"I had the {Burger} from In N Out in Kent WA",
            $"{Burger} from In-N-Out Burger in Salt Lake City,UT" })
        {
            var located = await Search(browser, new { query = phrase });
            Assert.True(JsonElement.DeepEquals(exact, located), phrase);
        }
        foreach (var phrase in new[]
        {
            "I had the Royal Burger with steak fries and ranch dressing from Red Robin in Kent WA",
            $"{Burger} from In-N-Out in a bowl", $"{Burger} from In-N-Out in the Box in Kent, WA",
            $"{Burger} from In-N-Out in Kent ZZ"
        })
        {
            var result = await Search(browser, new { query = phrase });
            Assert.Equal("no_match", Text(result, "match"));
            Assert.Empty(result.GetProperty("foods").EnumerateArray());
        }
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, Lookup, new { query = $"{Burger} from one from another in Kent WA" }),
            HttpStatusCode.BadRequest, "invalid_request");

        var ambiguous = await Search(browser, new { restaurant = " in‑n‑out BURGER ", dish = "cheeseburger" });
        Assert.Equal("candidates", Text(ambiguous, "match"));
        var candidates = ambiguous.GetProperty("foods").EnumerateArray().ToArray();
        Assert.Equal(3, candidates.Length);
        Assert.All(candidates, candidate => Assert.Equal(Restaurant, Text(candidate, "restaurant")));
        Assert.Contains(candidates, candidate => Text(candidate, "name") == Burger);
        Assert.Contains(candidates, candidate => Text(candidate, "name") == "Cheeseburger w/ Onion");
        var withOnion = await Search(browser, new { restaurant = "In N Out", dish = "Cheeseburger with Onion" });
        Assert.Equal("exact", Text(withOnion, "match"));
        Assert.Equal("Cheeseburger w/ Onion", Text(Assert.Single(withOnion.GetProperty("foods").EnumerateArray()), "name"));

        var otherChain = await Search(browser, new { restaurant = "Popeye’s", dish = "Chicken Sandwich classic" });
        Assert.Equal("exact", Text(otherChain, "match"));
        var chicken = Assert.Single(otherChain.GetProperty("foods").EnumerateArray());
        Assert.Equal("Popeyes Louisiana Kitchen", Text(chicken, "restaurant"));
        Assert.Equal("Chicken Sandwich-classic", Text(chicken, "name"));
        AssertNutrition(chicken.GetProperty("nutritionPerServing"), 700000, 50000, 28000, 42000);

        foreach (var missing in new[]
        {
            new { restaurant = "Five Guys", dish = Burger },
            new { restaurant = Restaurant, dish = Burger + " large" },
            new { restaurant = "McDonald’s", dish = "Big Mac" }
        })
        {
            var result = await Search(browser, missing);
            Assert.Equal("no_match", Text(result, "match"));
            Assert.Empty(result.GetProperty("foods").EnumerateArray());
        }
        var unresolved = await Search(browser, new { restaurant = "Cheesecake Factory", dish = "Coke" });
        Assert.Equal("candidates", Text(unresolved, "match"));
        Assert.Contains(unresolved.GetProperty("foods").EnumerateArray(), entry => Text(entry, "name") == "Diet Coke®");
        Assert.DoesNotContain(unresolved.GetProperty("foods").EnumerateArray(), entry => Text(entry, "name") is "Coke®" or "Coke ®");

        var generic = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/foods?query=cheeseburger"));
        Assert.All(generic.GetProperty("foods").EnumerateArray(), entry =>
            Assert.False(Text(entry, "foodId").StartsWith("restaurant-", StringComparison.Ordinal)));
        await using var db = IdentityTestSite.OpenDatabase(app);
        await using var counts = db.CreateCommand();
        counts.CommandText = "SELECT (SELECT count(*) FROM diary_drafts) + (SELECT count(*) FROM diary_meals)";
        Assert.Equal(0L, await counts.ExecuteScalarAsync());
    }

    [Fact]
    public async Task ExplicitHalfServingIsServerScaledAndItsSourceAndMetadataSurviveConfirmationAndCorrection()
    {
        using var site = new IdentityTestSite();
        using var app = site.Start();
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, "restaurant-diary@example.test");
        var reference = Assert.Single((await Search(browser, Phrase)).GetProperty("foods").EnumerateArray());
        var version = reference.GetProperty("version").GetInt32();
        var item = new DiaryItemInput(true, new(0.5m, Serving), FoodId: Text(reference, "foodId"), FoodVersion: version);
        var input = new DiaryDocumentInput("Restaurant lunch", "2026-12-05T12:00:00Z", new(2026, 12, 5), [item],
            Metadata: new("  My cheeseburger  ", "  In-N-Out  ", "  Half of the lettuce-wrapped burger.  ", "  Example City  "));

        foreach (var invalid in new[]
        {
            item with { Portion = new(0.5m, "g") },
            item with { FoodVersion = version + 1 },
            item with { ManualPerUnit = new(10, 10, 10, 10) }
        })
        {
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, "/drafts", input with { Items = [invalid] }),
                HttpStatusCode.UnprocessableEntity, "invalid_diary");
        }
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, "/drafts",
            input with { Metadata = new(Description: new string('x', 241)) }),
            HttpStatusCode.UnprocessableEntity, "invalid_diary");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, "/drafts", input with { Metadata = new(Locality: new string('x', 121)) }),
            HttpStatusCode.UnprocessableEntity, "invalid_diary");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, "/drafts", input with
            { Metadata = new(Venue: new("osm:node:5", "Sample Bistro", "Example City")) }),
            HttpStatusCode.UnprocessableEntity, "invalid_diary");

        var draft = await CreateDraftAsync(browser, input);
        var draftDocument = draft.GetProperty("document");
        var savedItem = Assert.Single(draftDocument.GetProperty("items").EnumerateArray());
        Assert.Equal(Burger, Text(savedItem, "name"));
        Assert.Equal(0.5m, savedItem.GetProperty("portion").GetProperty("quantity").GetDecimal());
        Assert.Equal(JsonValueKind.Null, savedItem.GetProperty("weightMg").ValueKind);
        Assert.Equal(reference.GetRawText(), savedItem.GetProperty("food").GetRawText());
        AssertNutrition(savedItem.GetProperty("nutrition"), 140000, 5500, 8000, 9500);
        AssertNutrition(draftDocument.GetProperty("totals"), 140000, 5500, 8000, 9500);
        var metadata = draftDocument.GetProperty("metadata");
        Assert.Equal("My cheeseburger", Text(metadata, "dishName"));
        Assert.Equal("In-N-Out", Text(metadata, "restaurantName"));
        Assert.Equal("Half of the lettuce-wrapped burger.", Text(metadata, "description"));
        Assert.Equal("Example City", Text(metadata, "locality"));
        Assert.False(metadata.TryGetProperty("venue", out _));
        var day = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/diary?date=2026-12-05"));
        Assert.Equal(0, day.GetProperty("mealCount").GetInt32());

        var confirmed = await Confirm(browser, draft, 1, "restaurant-half");
        var mealPath = $"/meals/{Text(confirmed, "mealId")}";
        var history = await JsonAsync(browser.SendAsync(HttpMethod.Get, "/meals?from=2026-12-05&to=2026-12-05"));
        var summary = Assert.Single(history.GetProperty("meals").EnumerateArray());
        Assert.Equal(Text(confirmed, "mealId"), Text(summary, "mealId"));
        Assert.Equal(Text(metadata, "description"), Text(summary, "description"));
        var meal = await JsonAsync(browser.SendAsync(HttpMethod.Get, mealPath));
        Assert.Equal(draftDocument.GetRawText(), meal.GetProperty("document").GetRawText());
        var repeated = await JsonAsync(browser.SendAsync(HttpMethod.Post, mealPath + "/repeat-draft", new { expectedVersion = 1 }),
            HttpStatusCode.Created);
        var repeatedDetails = repeated.GetProperty("document").GetProperty("metadata");
        Assert.False(repeatedDetails.TryGetProperty("locality", out _));
        Assert.Equal(Text(metadata, "restaurantName"), Text(repeatedDetails, "restaurantName"));

        var savedReference = meal.GetProperty("document").GetProperty("items")[0].GetProperty("food");
        var reusable = input with
        {
            Items = [item with { FoodId = Text(savedReference, "foodId"), FoodVersion = savedReference.GetProperty("version").GetInt32() }],
            Metadata = meal.GetProperty("document").GetProperty("metadata").Deserialize<MealMetadata>(JsonSerializerOptions.Web)
        };
        var reused = (await CreateDraftAsync(browser, reusable)).GetProperty("document");
        Assert.NotEqual(Text(savedItem, "id"), Text(reused.GetProperty("items")[0], "id"));
        Assert.Equal(savedReference.GetRawText(), reused.GetProperty("items")[0].GetProperty("food").GetRawText());
        Assert.Equal(metadata.GetRawText(), reused.GetProperty("metadata").GetRawText());

        var correction = await JsonAsync(browser.SendAsync(HttpMethod.Post, mealPath + "/edit-draft", new { expectedVersion = 1 }),
            HttpStatusCode.Created);
        Assert.Equal(draftDocument.GetRawText(), correction.GetProperty("document").GetRawText());
        var change = input with { Metadata = null, Items = [item with { Id = Text(savedItem, "id"), Portion = new(0.75m, Serving) }] };
        var correctionPath = $"/drafts/{Text(correction, "draftId")}";
        var edited = await JsonAsync(browser.SendAsync(HttpMethod.Patch, correctionPath,
            new { expectedRevision = 1, document = change }));
        var editedDocument = edited.GetProperty("document");
        Assert.Equal(metadata.GetRawText(), editedDocument.GetProperty("metadata").GetRawText());
        AssertNutrition(editedDocument.GetProperty("totals"), 210000, 8250, 12000, 14250);

        var cleared = await JsonAsync(browser.SendAsync(HttpMethod.Patch, correctionPath,
            new { expectedRevision = 2, document = change with { Metadata = new() } }));
        var clearedDocument = cleared.GetProperty("document");
        Assert.False(clearedDocument.TryGetProperty("metadata", out _));
        Assert.Equal(reference.GetRawText(), clearedDocument.GetProperty("items")[0].GetProperty("food").GetRawText());
        var corrected = await Confirm(browser, correction, 3, "restaurant-correction");
        Assert.Equal(Text(confirmed, "mealId"), Text(corrected, "mealId"));
        Assert.Equal(2, corrected.GetProperty("version").GetInt32());
        Assert.Equal(clearedDocument.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, mealPath)))
            .GetProperty("document").GetRawText());
    }

    private static Task<JsonElement> Search(BrowserClient browser, object input) =>
        JsonAsync(browser.SendAsync(HttpMethod.Post, Lookup, input));

    private static Task<JsonElement> Confirm(BrowserClient browser, JsonElement draft, int revision, string key) =>
        JsonAsync(browser.SendAsync(HttpMethod.Post, $"/drafts/{Text(draft, "draftId")}/confirm",
            new { expectedRevision = revision }, request => request.Headers.Add("Idempotency-Key", key)));

    private static string Text(JsonElement json, string property) => json.GetProperty(property).GetString()!;

    private static void AssertNutrition(JsonElement nutrition, long kcal, long carbs, long protein, long fat)
    {
        Assert.Equal(kcal, nutrition.GetProperty("kcalMilli").GetInt64());
        Assert.Equal(carbs, nutrition.GetProperty("carbsMg").GetInt64());
        Assert.Equal(protein, nutrition.GetProperty("proteinMg").GetInt64());
        Assert.Equal(fat, nutrition.GetProperty("fatMg").GetInt64());
    }
}
