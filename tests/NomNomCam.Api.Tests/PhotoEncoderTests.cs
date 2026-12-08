using System.Diagnostics;
using System.Net.Http.Headers;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using NomNomCam.Api.Diary;
using NomNomCam.Api.Inference;
using SkiaSharp;
using Xunit;
using Xunit.Abstractions;

namespace NomNomCam.Api.Tests;

public sealed class PhotoEncoderTests(ITestOutputHelper output)
{
    [Fact]
    public async Task PackagedCpuEncoderDistinguishesRealJpegInputs() =>
        Assert.Equal(0, await PhotoEncoderProbe.RunAsync());

    [Fact]
    public void PreprocessingUsesTheImageCenterAndReferenceRgbChannelOrder()
    {
        using var bitmap = new SKBitmap(800, 200);
        using var canvas = new SKCanvas(bitmap);
        using var paint = new SKPaint { Color = SKColors.Red };
        canvas.Clear(SKColors.Blue);
        canvas.DrawRect(300, 0, 200, 200, paint);
        canvas.Flush();
        using var jpeg = bitmap.Encode(SKEncodedImageFormat.Jpeg, 95);
        var features = Assert.IsType<float[]>(DinoPhotoEncoder.Preprocess(jpeg.ToArray(), default));
        const int area = 224 * 224;
        foreach (var center in new[] { 105, area / 2 + 105, area - 106 })
        {
            Assert.InRange(features[center], 2.20f, 2.26f);
            Assert.InRange(features[area + center], -2.05f, -2.00f);
            Assert.InRange(features[2 * area + center], -1.82f, -1.77f);
        }
    }

    [PublicPhotoEvidence]
    public async Task MeasuresPublicCrossCaptureRetrieval()
    {
        var directory = Environment.GetEnvironmentVariable(PublicPhotoEvidenceAttribute.DirectoryVariable)!;
        using var manifest = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(directory, "manifest.json")));
        using var encoder = new DinoPhotoEncoder(new ConfigurationBuilder().Build(), NullLogger<DinoPhotoEncoder>.Instance);
        var comparisons = manifest.RootElement.GetProperty("comparisons").EnumerateArray().ToArray();
        var gallery = comparisons.Select(comparison => comparison.GetProperty("positive").GetString()!).ToArray();
        var images = gallery.Concat(comparisons.Select(comparison => comparison.GetProperty("query").GetString()!));
        var embeddings = new Dictionary<string, float[]>();
        var timings = new List<double>();
        var watch = Stopwatch.StartNew();
        foreach (var file in images.Distinct())
        {
            var jpeg = await SanitizeAsync(Path.Combine(directory, file));
            watch.Restart();
            embeddings[file] = Assert.IsType<float[]>(await encoder.TryEmbedAsync(jpeg, default));
            timings.Add(watch.Elapsed.TotalMilliseconds);
        }

        var warm = timings.Skip(1).Order().ToArray();
        output.WriteLine($"cold {timings[0]:F0} ms; warm median {warm[warm.Length / 2]:F0} ms " +
            $"(range {warm[0]:F0}–{warm[^1]:F0}); cutoff {PhotoMatchIndex.MinimumCosine:F3}");
        foreach (var comparison in comparisons)
        {
            var query = comparison.GetProperty("query").GetString()!;
            var positive = comparison.GetProperty("positive").GetString()!;
            var negative = comparison.GetProperty("lookalike").GetString()!;
            var scores = gallery.Select(file => (File: file, Score: Cosine(embeddings[query], embeddings[file])))
                .OrderByDescending(entry => entry.Score).ToArray();
            var rank = Array.FindIndex(scores, entry => entry.File == positive);
            var bestWrong = scores.First(entry => entry.File != positive);
            output.WriteLine($"{query,-20} positive {scores[rank].Score:F3} rank {rank + 1}/{scores.Length}; " +
                $"lookalike {scores.Single(entry => entry.File == negative).Score:F3}; " +
                $"highest wrong {bestWrong.File} {bestWrong.Score:F3}; " +
                $"accepted {string.Join(", ", scores.Where(entry => entry.Score >= PhotoMatchIndex.MinimumCosine).Select(entry => entry.File))}");
        }
    }

    private static double Cosine(float[] first, float[] second) => first.Zip(second, (a, b) => (double)a * b).Sum();

    private static async Task<byte[]> SanitizeAsync(string path)
    {
        using var multipart = new MultipartFormDataContent();
        using var image = new ByteArrayContent(await File.ReadAllBytesAsync(path));
        image.Headers.ContentType = new MediaTypeHeaderValue(Path.GetExtension(path) == ".png" ? "image/png" : "image/jpeg");
        multipart.Add(image, "image", "public-fixture");
        var request = new DefaultHttpContext().Request;
        request.ContentType = multipart.Headers.ContentType!.ToString();
        request.Body = await multipart.ReadAsStreamAsync();
        using var upload = await PhotoUpload.ReadSingleImage(request, default);
        return upload.Sanitize(default, MealPhotoRow.MaxJpegBytes);
    }
}

public sealed class PublicPhotoEvidenceAttribute : FactAttribute
{
    internal const string DirectoryVariable = "NOMNOMCAM_PHOTO_BENCHMARK_DIRECTORY";

    public PublicPhotoEvidenceAttribute()
    {
        if (Environment.GetEnvironmentVariable(DirectoryVariable) is null)
            Skip = "Run tools/photo-match/benchmark.py to reproduce public-photo retrieval evidence.";
    }
}
