using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace NomNomCam.Core.Diary;

public sealed record VenuePoint(double Latitude, double Longitude)
{
    public bool IsValid() => Latitude is >= -90 and <= 90 && Longitude is >= -180 and <= 180;
}

public sealed record VenueHit(PublicVenueRef Venue, VenuePoint PublicPoint, string PublicPointSource,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? PublicAddress,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? ApproximateDistanceMeters);

public sealed record VenueSearch(string Status, string Coverage, VenueHit[] Venues, bool HasMore)
{
    public string Source => "OpenStreetMap";
    public string Attribution => "© OpenStreetMap contributors";
    public string AttributionUrl => "https://www.openstreetmap.org/copyright";
}

public sealed class PublicVenueCatalog
{
    private const int Limit = 12;
    private const int RadiusMeters = 5000;
    private const string Header = "placeId\tlabel\tlocality\tpostalCode\tpublicAddress\tlatitudeE5\tlongitudeE5";
    private readonly Region region;
    private readonly Dictionary<string, Row> rows;
    private readonly Dictionary<string, Row[]> areas;
    private readonly string[] suffixes;

    private PublicVenueCatalog(Region region, Dictionary<string, Row> rows)
    {
        this.region = region;
        this.rows = rows;
        suffixes = region.AreaSuffixes.Select(FoodWords.Literal).OrderByDescending(key => key.Length).ToArray();
        areas = rows.Values.SelectMany(row => new[] { FoodWords.Literal(row.Venue.Locality), FoodWords.Literal(row.PostalCode) }
                .Where(key => key.Length != 0).Distinct().Select(key => (key, row)))
            .GroupBy(pair => pair.key, StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.Select(pair => pair.row).ToArray(), StringComparer.Ordinal);
    }

    public static PublicVenueCatalog Installed()
    {
        var root = Path.Combine(AppContext.BaseDirectory, "PublicVenues");
        using var region = File.OpenRead(Path.Combine(root, "region.json"));
        using var rows = File.OpenText(Path.Combine(root, "venues.tsv"));
        return Read(region, rows);
    }

    public static PublicVenueCatalog Read(Stream manifest, TextReader table)
    {
        var region = JsonSerializer.Deserialize<Region>(manifest, new JsonSerializerOptions(JsonSerializerDefaults.Web)
            { RespectNullableAnnotations = true, RespectRequiredConstructorParameters = true, AllowDuplicateProperties = false });
        if (region is null || !Plain(region.Coverage, 160) || region.AreaSuffixes.Length > 8 ||
            region.AreaSuffixes.Any(name => !Plain(name, 120)) || !region.Bounds.Valid || table.ReadLine() != Header)
            throw Malformed();
        var rows = new Dictionary<string, Row>(StringComparer.Ordinal);
        while (table.ReadLine() is { } line)
        {
            var f = line.Split('\t');
            if (rows.Count >= 20000 || f.Length != 7 || !PublicVenueRef.IsValidPlaceId(f[0]) ||
                !(f[0].StartsWith("osm:node:", StringComparison.Ordinal) || f[0].StartsWith("osm:way:", StringComparison.Ordinal)) ||
                !Plain(f[1], 160) || !Plain(f[2], 120) || (f[3].Length != 0 && !Plain(f[3], 24)) ||
                (f[4].Length != 0 && !Plain(f[4], 240)) || !Coordinate(f[5], out var latitude) || !Coordinate(f[6], out var longitude))
                throw Malformed();
            var point = new VenuePoint(latitude, longitude);
            if (!point.IsValid() || !region.Bounds.Contains(point) || !rows.TryAdd(f[0],
                new(new(f[0], f[1], f[2]), FoodWords.Literal(f[1]), f[3], f[4].Length == 0 ? null : f[4], point)))
                throw Malformed();
        }
        return rows.Count == 0 ? throw Malformed() : new(region, rows);
    }

    public PublicVenueRef? Find(string placeId) => rows.GetValueOrDefault(placeId)?.Venue;

    public bool MatchesArea(string placeId, string area) =>
        areas.TryGetValue(AreaKey(area), out var matches) && matches.Any(row => row.Venue.PlaceId == placeId);

    public VenueSearch Search(VenuePoint? point, string? area, string? name)
    {
        var filter = name is null ? "" : FoodWords.Literal(name);
        bool Named(Row row) => row.NameKey.Contains(filter, StringComparison.Ordinal);
        IEnumerable<(Row Row, double? Distance)> ordered;
        if (point is not null)
        {
            if (!region.Bounds.Contains(point)) return Empty("outside_coverage");
            ordered = rows.Values.Where(Named).Select(row => (Row: row, Distance: (double?)Meters(point, row.Point)))
                .Where(hit => hit.Distance <= RadiusMeters).OrderBy(hit => hit.Distance)
                .ThenBy(hit => hit.Row.Venue.PlaceId, StringComparer.Ordinal);
        }
        else
        {
            if (area is null || !areas.TryGetValue(AreaKey(area), out var matches)) return Empty("outside_coverage");
            ordered = matches.Where(Named).OrderBy(row => row.NameKey, StringComparer.Ordinal)
                .ThenBy(row => row.Venue.PlaceId, StringComparer.Ordinal).Select(row => (row, (double?)null));
        }
        var hits = ordered.Take(Limit + 1).ToArray();
        return hits.Length == 0 ? Empty("no_match") : new("matches", region.Coverage, hits.Take(Limit).Select(hit =>
            new VenueHit(hit.Row.Venue, hit.Row.Point,
                hit.Row.Venue.PlaceId.StartsWith("osm:node:", StringComparison.Ordinal) ? "osm_node" : "osm_way_bounds_center",
                hit.Row.Address, hit.Distance is double d ? Math.Max(1, (int)Math.Ceiling(d / 100)) * 100 : null)).ToArray(), hits.Length > Limit);
    }

    private string AreaKey(string area)
    {
        var key = FoodWords.Literal(area);
        foreach (var suffix in suffixes)
            if (key.EndsWith(" " + suffix, StringComparison.Ordinal)) return key[..^(suffix.Length + 1)];
        return key;
    }

    private VenueSearch Empty(string status) => new(status, region.Coverage, [], false);

    private static double Meters(VenuePoint a, VenuePoint b)
    {
        const double rad = Math.PI / 180;
        var lat = Math.Sin((a.Latitude - b.Latitude) * rad / 2);
        var lon = Math.Sin((a.Longitude - b.Longitude) * rad / 2);
        var hav = lat * lat + Math.Cos(a.Latitude * rad) * Math.Cos(b.Latitude * rad) * lon * lon;
        return 2 * 6371008.8 * Math.Asin(Math.Sqrt(Math.Clamp(hav, 0, 1)));
    }

    private static bool Coordinate(string field, out double degrees)
    {
        var ok = int.TryParse(field, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var e5);
        degrees = e5 / 100000d;
        return ok;
    }

    private static bool Plain(string text, int limit) =>
        !string.IsNullOrWhiteSpace(text) && text.Length <= limit && !text.Any(char.IsControl);
    private static InvalidDataException Malformed() => new("Malformed public venue directory.");
    private sealed record Region(string Coverage, Bounds Bounds, string[] AreaSuffixes);
    private sealed record Bounds(double South, double West, double North, double East)
    {
        public bool Valid => South >= -90 && North <= 90 && South < North && West >= -180 && East <= 180 && West < East;
        public bool Contains(VenuePoint p) => p.Latitude >= South && p.Latitude <= North && p.Longitude >= West && p.Longitude <= East;
    }
    private sealed record Row(PublicVenueRef Venue, string NameKey, string PostalCode, string? Address, VenuePoint Point);
}
