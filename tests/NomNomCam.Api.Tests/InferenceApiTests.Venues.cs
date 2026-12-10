using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests
{
    private const string VenueSearchPath = "/venues/search";
    private const string KentVenueId = "osm:way:396483301", RentonVenueId = "osm:way:222980659";

    [Fact]
    public async Task PublicVenueSearchIsPrivateBoundedAndIndependentOfMenusOrModels()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider();
        var log = new VenueLog();
        using var app = site.StartWith(services =>
        {
            Services(fake)(services);
            services.AddSingleton<ILoggerProvider>(log);
        });
        using var browser = IdentityTestSite.Browser(app);
        await browser.BootstrapAsync();
        var area = new { area = "Renton, Washington", name = "red robin" };
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, VenueSearchPath, area), HttpStatusCode.Unauthorized, "authentication_required");
        await SignInAsync(browser, site.Mail, Alice);
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, VenueSearchPath, area, r => r.Headers.Remove("X-CSRF-Token")),
            HttpStatusCode.Forbidden, "invalid_csrf");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, VenueSearchPath + "?area=invalid", area), HttpStatusCode.BadRequest, "invalid_request");
        var point = new { latitude = 47.38201983, longitude = -122.23401871 }; // Synthetic grid point, deliberately not a pin.
        foreach (var invalid in new object[] { new { area = "Kent", point }, new { name = "name alone" },
            new { point = new { latitude = -91, longitude = 0 } }, new { point, radius = 30 }, new { area = "Kent", name = (string?)null } })
            await ProblemAsync(browser.SendAsync(HttpMethod.Post, VenueSearchPath, invalid), HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, VenueSearchPath, new { area = new string('x', 5000) }),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");

        var nearby = await Search(new { point, name = "Starbucks" });
        var hits = nearby.GetProperty("venues").EnumerateArray().ToArray();
        Assert.InRange(hits.Length, 2, 12);
        Assert.Equal("osm:node:3590888651", Text(hits[0].GetProperty("venue"), "placeId"));
        Assert.Equal("210 Washington Avenue South", Text(hits[0], "publicAddress"));
        Assert.Equal("osm_node", Text(hits[0], "publicPointSource"));
        Assert.Equal(1000, hits[0].GetProperty("approximateDistanceMeters").GetInt32());
        var buckets = hits.Select(hit => hit.GetProperty("approximateDistanceMeters").GetInt32()).ToArray();
        Assert.Equal(buckets.Order(), buckets);
        Assert.All(buckets, bucket => { Assert.InRange(bucket, 100, 5000); Assert.Equal(0, bucket % 100); });
        Assert.DoesNotContain("47.38201983", nearby.GetRawText());
        Assert.DoesNotContain("-122.23401871", nearby.GetRawText());

        var renton = await Search(area);
        var branch = Assert.Single(renton.GetProperty("venues").EnumerateArray());
        Assert.Equal(RentonVenueId, Text(branch.GetProperty("venue"), "placeId"));
        Assert.Equal("Renton", Text(branch.GetProperty("venue"), "locality"));
        Assert.Equal("osm_way_bounds_center", Text(branch, "publicPointSource"));
        Assert.False(branch.TryGetProperty("approximateDistanceMeters", out _));
        Assert.Equal("© OpenStreetMap contributors", Text(renton, "attribution"));
        Assert.Equal("https://www.openstreetmap.org/copyright", Text(renton, "attributionUrl"));
        var kent = Assert.Single((await Search(new { area = "98030", name = "Red Robin" })).GetProperty("venues").EnumerateArray());
        Assert.Equal(KentVenueId, Text(kent.GetProperty("venue"), "placeId"));
        var missing = await Search(new { area = "Kent WA", name = "Synthetic Notebook Only Bistro" });
        Assert.Equal("no_match", Text(missing, "status"));
        Assert.Empty(missing.GetProperty("venues").EnumerateArray());
        Assert.Contains("partial", Text(missing, "coverage"));
        foreach (var input in new object[] { new { area = "Kent OH" }, new { point = new { latitude = 0, longitude = 0 } } })
            Assert.Equal("outside_coverage", Text(await Search(input), "status"));
        var menu = await JsonAsync(browser.SendAsync(HttpMethod.Post, "/restaurants/lookup", new { restaurant = "Red Robin", dish = "Royal Burger" }));
        Assert.Equal("no_match", Text(menu, "match"));
        Assert.Empty(menu.GetProperty("foods").EnumerateArray());

        await using var db = IdentityTestSite.OpenDatabase(app);
        await using var counts = db.CreateCommand();
        counts.CommandText = "SELECT (SELECT count(*) FROM diary_drafts) + (SELECT count(*) FROM diary_meals)";
        Assert.Equal(0L, await counts.ExecuteScalarAsync());
        Assert.Equal(0, fake.Qualifications + fake.Generations);
        app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("VenueFixture").LogWarning("Venue fixture log check");
        Assert.Contains(log.Messages, line => line.Contains("Venue fixture log check"));
        Assert.DoesNotContain(log.Messages, line => line.Contains("47.38201983") || line.Contains("-122.23401871") ||
            line.Contains("Synthetic Notebook Only Bistro"));

        Task<JsonElement> Search(object body) => JsonAsync(browser.SendAsync(HttpMethod.Post, VenueSearchPath, body));
    }

    [Fact]
    public async Task SelectedVenueChainsFromSignedPhotoButOnlyExplicitApplyKeepsThePublicRef()
    {
        using var site = new IdentityTestSite();
        var fake = new FakeProvider { Photo = (_, _, _) => Task.FromResult(RicePhoto()) };
        using var app = site.StartWith(Services(fake), Config);
        using var browser = IdentityTestSite.Browser(app);
        using var other = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        await SignInAsync(other, site.Mail, Bob);
        var draft = await CreateDraftAsync(browser, Lunch with { Metadata = new("Synthetic dish", "Earlier name", "User note.", "Kent WA") });
        var path = PathFor(draft);
        var pendingPhoto = await JsonAsync(Photo(browser, path, Encode(16, 16, SKEncodedImageFormat.Jpeg)));
        var photo = Source(pendingPhoto);
        var pick = new { baseRevision = 1, sourceProposal = photo, placeId = KentVenueId };
        await ProblemAsync(other.SendAsync(HttpMethod.Post, path + "/venue", pick), HttpStatusCode.NotFound, "not_found");
        var otherDraft = await CreateDraftAsync(browser, Lunch);
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, PathFor(otherDraft) + "/venue", pick), HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        await ProblemAsync(Choose(new { baseRevision = 2, placeId = KentVenueId }), HttpStatusCode.Conflict, "draft_revision_conflict");
        await ProblemAsync(Choose(new { baseRevision = 1 }), HttpStatusCode.BadRequest, "invalid_request");
        var padding = new string(' ', 8200);
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, path + "/venue", change: r => r.Content =
            new StringContent(padding + """{"baseRevision":1,"placeId":null}""", Encoding.UTF8, "application/json")),
            HttpStatusCode.RequestEntityTooLarge, "request_too_large");
        await ProblemAsync(Choose(new { baseRevision = 1, placeId = KentVenueId, label = "forged" }), HttpStatusCode.BadRequest, "invalid_request");
        await ProblemAsync(Choose(new { baseRevision = 1, placeId = "osm:node:988877766655544433" }), HttpStatusCode.UnprocessableEntity, "unknown_venue");
        await ProblemAsync(Choose(new { baseRevision = 1, placeId = RentonVenueId, sourceProposal = photo, useVenueDetails = true }), HttpStatusCode.UnprocessableEntity, "venue_area_conflict");
        var selected = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/venue", change: r => r.Content =
            new StringContent(padding + JsonSerializer.Serialize(pick, JsonSerializerOptions.Web), Encoding.UTF8, "application/json")));
        var preview = selected.GetProperty("preview");
        var kept = preview.GetProperty("metadata").GetProperty("venue");
        Assert.Equal(new[] { "label", "locality", "placeId" }, kept.EnumerateObject().Select(p => p.Name).Order());
        Assert.Equal((KentVenueId, "Red Robin", "Kent"), (Text(kept, "placeId"), Text(kept, "label"), Text(kept, "locality")));
        var withoutLink = JsonNode.Parse(preview.GetRawText())!;
        withoutLink["metadata"]!.AsObject().Remove("venue");
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse(pendingPhoto.GetProperty("preview").GetRawText()), withoutLink));
        var cleared = await JsonAsync(Choose(new { baseRevision = 1, placeId = (string?)null, sourceProposal = Source(selected) }));
        Assert.True(JsonElement.DeepEquals(pendingPhoto.GetProperty("preview"), cleared.GetProperty("preview")));
        var withDetails = await JsonAsync(Choose(new { baseRevision = 1, sourceProposal = photo, placeId = KentVenueId, useVenueDetails = true }));
        var expected = JsonNode.Parse(preview.GetRawText())!;
        expected["metadata"]!["restaurantName"] = "Red Robin";
        expected["metadata"]!["locality"] = "Kent";
        Assert.True(JsonNode.DeepEquals(expected, JsonNode.Parse(withDetails.GetProperty("preview").GetRawText())));
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
        var payload = Source(selected);
        await ProblemAsync(browser.SendAsync(HttpMethod.Patch, path, new { expectedRevision = 1, payload.ProposalToken,
            document = payload.Document with { Metadata = payload.Document.Metadata! with { Venue = null } } }),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        var applied = await Apply(browser, path, withDetails);
        Assert.True(JsonElement.DeepEquals(withDetails.GetProperty("preview"), applied.GetProperty("document")));
        await ProblemAsync(Choose(pick), HttpStatusCode.Conflict, "draft_revision_conflict");
        var clear = new { baseRevision = 2, placeId = (string?)null };
        var expiring = await JsonAsync(Choose(clear));
        site.Clock.Advance(TimeSpan.FromMinutes(16));
        await ProblemAsync(Choose(new { baseRevision = 2, placeId = (string?)null, sourceProposal = Source(expiring) }),
            HttpStatusCode.UnprocessableEntity, "invalid_proposal_token");
        var final = await Apply(browser, path, await JsonAsync(Choose(clear)));
        Assert.False(final.GetProperty("document").GetProperty("metadata").TryGetProperty("venue", out _));
        Assert.Equal("Kent", Text(final.GetProperty("document").GetProperty("metadata"), "locality"));
        await AssertNoMeal(browser);
        Assert.Equal(1, fake.Generations);

        Task<HttpResponseMessage> Choose(object body) => browser.SendAsync(HttpMethod.Post, path + "/venue", body);
    }

    [Fact]
    public async Task MissingVenueDirectoryIsNotReportedAsNoMatchAndCannotPreventClearingALink()
    {
        using var site = new IdentityTestSite();
        using var app = site.StartWith(s => s.AddSingleton(new Lazy<PublicVenueCatalog>(() => throw new InvalidDataException())));
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, VenueSearchPath, new { area = "Kent" }),
            HttpStatusCode.ServiceUnavailable, "venue_catalog_unavailable");
        var path = PathFor(await CreateDraftAsync(browser, Lunch));
        await ProblemAsync(browser.SendAsync(HttpMethod.Post, path + "/venue", new { baseRevision = 1, placeId = KentVenueId }),
            HttpStatusCode.ServiceUnavailable, "venue_catalog_unavailable");
        var clear = await JsonAsync(browser.SendAsync(HttpMethod.Post, path + "/venue", new { baseRevision = 1, placeId = (string?)null }));
        Assert.False(clear.GetProperty("preview").TryGetProperty("metadata", out _));
        await AssertNoMeal(browser);
    }

    [Fact]
    public void SyntheticVenueTiesAreStableAndTheSearchCapDoesNotTurnAreasIntoPoints()
    {
        using var manifest = new MemoryStream("""{"coverage":"Synthetic square","bounds":{"south":0,"west":0,"north":1,"east":1},"areaSuffixes":["ZZ"]}"""u8.ToArray());
        var rows = Enumerable.Range(1, 13).Select(i => $"osm:node:{i}\tTwin Café\tTest City\t12345\t\t50000\t50000");
        using var table = new StringReader(string.Join('\n', rows.Prepend("placeId\tlabel\tlocality\tpostalCode\tpublicAddress\tlatitudeE5\tlongitudeE5")
            .Append("osm:node:14\tFar Café\tTest City\t12345\t\t60000\t50000")));
        var catalog = PublicVenueCatalog.Read(manifest, table);
        var close = catalog.Search(new(.5, .5), null, "café");
        Assert.True(close.HasMore);
        Assert.Equal(Enumerable.Range(1, 13).Select(i => $"osm:node:{i}").Order(StringComparer.Ordinal).Take(12),
            close.Venues.Select(hit => hit.Venue.PlaceId));
        Assert.All(close.Venues, hit => Assert.Equal(100, hit.ApproximateDistanceMeters));
        Assert.Equal("no_match", catalog.Search(new(.5, .5), null, "far").Status);
        Assert.Null(Assert.Single(catalog.Search(null, "test city, ZZ", "far").Venues).ApproximateDistanceMeters);
    }

    private sealed class VenueLog : ILoggerProvider, ILogger
    {
        internal ConcurrentQueue<string> Messages { get; } = new();
        public ILogger CreateLogger(string categoryName) => this;
        public bool IsEnabled(LogLevel logLevel) => true;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? ex, Func<TState, Exception?, string> format) =>
            Messages.Enqueue(format(state, ex));
        public void Dispose() { }
    }
}
