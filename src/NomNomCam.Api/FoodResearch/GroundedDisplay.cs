using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace NomNomCam.Api.FoodResearch;

internal sealed record ResearchLinkV1(string Title, string Href);
internal sealed record ResearchCitationV1(int Start, int End, string Text, int[] Sources);
internal sealed record ResearchSuggestionsV1(string Template, ResearchLinkV1[] Links);
internal sealed record GroundedFoodV1(string Text, ResearchLinkV1[] Sources, ResearchCitationV1[] Citations, ResearchSuggestionsV1 Suggestions);

internal static partial class GroundedDisplay
{
    // Audited *presentation only*, from Google's public REST cookbook. No results, links or queries are pinned.
    // See docs/food-research.md. A changed template must fail closed instead of losing Google attribution.
    internal const string TemplateHash = "293ddb194480dae46bd4c32f716935a830d94caaf49c94a6079a71b9551c3da9";
    private const string Carousel = "<div class=\"carousel\">";
    private static readonly UTF8Encoding Utf8 = new(false, true);

    internal static GroundedFoodV1 Read(ReadOnlyMemory<byte> bytes)
    {
        try
        {
            using var doc = JsonDocument.Parse(bytes, new() { AllowDuplicateProperties = false, MaxDepth = 24 });
            var root = doc.RootElement;
            var candidates = Entries(root, "candidates", 1);
            var candidate = candidates[0];
            if (candidate.GetProperty("finishReason").GetString() != "STOP" || !candidate.TryGetProperty("groundingMetadata", out var meta))
                throw Ungrounded();
            if (candidate.TryGetProperty("citationMetadata", out var other) && other.EnumerateObject().Any() ||
                candidate.TryGetProperty("groundingAttributions", out _))
                throw ResearchProblem.Unsupported(); // Additional attribution formats aren't silently dropped.
            var part = Entries(candidate.GetProperty("content"), "parts", 1)[0];
            if (part.EnumerateObject().Any(p => p.Name is not ("text" or "thoughtSignature"))) throw ResearchProblem.Unsupported();
            var text = String(part.GetProperty("text"), 12000, multiline: true);
            if (text.Contains("://", StringComparison.Ordinal) || text.Contains("](", StringComparison.Ordinal))
                throw ResearchProblem.Unsupported(); // Don't flatten an embedded destination to unclickable prose.
            var contentBytes = Utf8.GetBytes(text);
            var sources = Entries(meta, "groundingChunks", 32).Select(chunk =>
            {
                var web = chunk.GetProperty("web");
                return Link(String(web.GetProperty("title"), 300), String(web.GetProperty("uri"), 4096));
            }).ToArray();
            var citations = Entries(meta, "groundingSupports", 64).Select(support =>
            {
                var segment = support.GetProperty("segment");
                var start = segment.TryGetProperty("startIndex", out var first) ? first.GetInt32() : 0;
                var end = segment.GetProperty("endIndex").GetInt32();
                if (segment.TryGetProperty("partIndex", out var partIndex) && partIndex.GetInt32() != 0 ||
                    start < 0 || start >= end || end > contentBytes.Length) throw ResearchProblem.Unsupported();
                // Google offsets count UTF-8 bytes within the part, not JS string/surrogate indices.
                var begin = Utf8.GetCharCount(contentBytes.AsSpan(0, start));
                var fragment = Utf8.GetString(contentBytes, start, end - start);
                if (segment.GetProperty("text").GetString() != fragment) throw ResearchProblem.Unsupported();
                var refs = Entries(support, "groundingChunkIndices", 32).Select(i => i.GetInt32()).ToArray();
                if (refs.Any(i => i < 0 || i >= sources.Length)) throw ResearchProblem.Unsupported();
                return new ResearchCitationV1(begin, begin + fragment.Length, fragment, refs);
            }).ToArray();
            var queries = Entries(meta, "webSearchQueries", 16).Select(q => String(q, 300)).ToArray();
            if (!meta.TryGetProperty("searchEntryPoint", out var point) || !point.TryGetProperty("renderedContent", out var rendered))
                throw Ungrounded();
            var suggestions = ReadSuggestions(String(rendered, 32000, multiline: true), queries);
            return new(text, sources, citations, suggestions);
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or KeyNotFoundException or
            FormatException or ArgumentException or OverflowException) { throw ResearchProblem.Unsupported(); }
    }

    private static ResearchSuggestionsV1 ReadSuggestions(string html, string[] queries)
    {
        html = html.Replace("\r\n", "\n", StringComparison.Ordinal);
        var index = html.IndexOf(Carousel, StringComparison.Ordinal);
        if (index < 0) throw ResearchProblem.Unsupported();
        var begin = index + Carousel.Length;
        var end = html.IndexOf("</div>", begin, StringComparison.Ordinal);
        if (end < 0) throw ResearchProblem.Unsupported();
        var template = html[..begin].Trim() + html[end..].Trim();
        if (Convert.ToHexStringLower(SHA256.HashData(Utf8.GetBytes(template))) != TemplateHash) throw ResearchProblem.Unsupported();
        var region = html[begin..end];
        var offset = 0;
        var links = new List<ResearchLinkV1>();
        foreach (var query in queries)
        {
            var match = Chip().Match(region, offset);
            if (!match.Success || match.Index != offset) throw ResearchProblem.Unsupported();
            var label = WebUtility.HtmlDecode(match.Groups[2].Value);
            if (label != query) throw ResearchProblem.Unsupported();
            links.Add(Link(label, match.Groups[1].Value));
            offset += match.Length;
        }
        if (region[offset..] != "\n  ") throw ResearchProblem.Unsupported();
        return new(template, [.. links]);
    }

    private static ResearchLinkV1 Link(string title, string href) => ProviderRedirect().IsMatch(href)
        ? new(title, href) : throw ResearchProblem.Unsupported();

    private static JsonElement[] Entries(JsonElement obj, string name, int max)
    {
        if (!obj.TryGetProperty(name, out var array)) throw Ungrounded();
        var length = array.GetArrayLength();
        if (length == 0) throw Ungrounded();
        if (length > max) throw ResearchProblem.Unsupported();
        return [.. array.EnumerateArray()];
    }

    private static string String(JsonElement value, int max, bool multiline = false) =>
        value.GetString() is { } text && text.Length <= max && !string.IsNullOrWhiteSpace(text) &&
        !text.Any(c => char.IsControl(c) && !(multiline && c is '\r' or '\n' or '\t')) ? text : throw ResearchProblem.Unsupported();

    private static ResearchProblem Ungrounded() => new(422, "research_not_grounded");

    [GeneratedRegex("""\G\n    <a class="chip" href="([^"<>]{1,4096})">([^<>]{1,1024})</a>""", RegexOptions.CultureInvariant)]
    private static partial Regex Chip();
    [GeneratedRegex(@"\Ahttps://vertexaisearch\.cloud\.google\.com/grounding-api-redirect/[a-zA-Z0-9_-]{1,4000}={0,2}\z", RegexOptions.CultureInvariant)]
    private static partial Regex ProviderRedirect();
}
