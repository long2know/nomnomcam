using System.Diagnostics;
using System.Diagnostics.Tracing;
using System.Net;
using System.Text.Json;
using NomNomCam.Api.Inference;
using NomNomCam.Core.Diary;
using SkiaSharp;
using Xunit;
using Xunit.Abstractions;
using static NomNomCam.Api.Tests.DiaryIdentityApiTests;

namespace NomNomCam.Api.Tests;

public sealed partial class InferenceApiTests(ITestOutputHelper report)
{
    [PhotoControlFact]
    public async Task AuthorizedLoopbackAnalyzesOneAuthoredPlateWithoutWritingTheDraftOrMeal()
    {
        const string model = "qwen3.5:9b-q4_K_M";
        using var site = new IdentityTestSite();
        using var app = site.Start(Config.Select(row => row.Item1 == Prefix + "Profiles:test:Model"
            ? (row.Item1, model) : row).ToArray());
        using var browser = IdentityTestSite.Browser(app);
        await SignInAsync(browser, site.Mail, Alice);
        var draft = await CreateDraftAsync(browser, Lunch with { Items = [] });
        var path = PathFor(draft);
        using var counter = new LoopbackChats();
        var clock = Stopwatch.StartNew();
        var reply = await JsonAsync(Photo(browser, path, DrawPlate()));
        clock.Stop();
        report.WriteLine($"DevBox loopback {model}, {clock.Elapsed.TotalSeconds:F2}s, {counter.Count} /api/chat.");
        Assert.Equal(1, counter.Count);
        var preview = reply.GetProperty("preview").Deserialize<DiaryDocument>(ProposalContracts.StrictJson)!;
        foreach (var row in preview.Items)
            report.WriteLine($"{row.Name} | {row.Portion.Quantity} {row.Portion.Unit} | included={row.Included} | {row.Origins.KcalMilli.Kind} | " +
                $"kcalMilli/carbsMg/proteinMg/fatMg {row.Nutrition.KcalMilli}/{row.Nutrition.CarbsMg}/{row.Nutrition.ProteinMg}/{row.Nutrition.FatMg}");
        Assert.Contains(preview.Items, row => row.Included && row.EstimateBasis is not null &&
            row.Nutrition is { KcalMilli: > 0, CarbsMg: not null, ProteinMg: not null, FatMg: not null });
        Assert.Equal(draft.GetRawText(), (await JsonAsync(browser.SendAsync(HttpMethod.Get, path))).GetRawText());
        await AssertNoMeal(browser);
    }

    private sealed class PhotoControlFactAttribute : FactAttribute
    {
        public PhotoControlFactAttribute()
        {
            if (Environment.GetEnvironmentVariable("NOMNOMCAM_TEST_PHOTO_NUTRITION_OLLAMA") != "1")
                Skip = "Opt in to the authorized installed loopback model for this synthetic plate only.";
        }
    }

    private sealed class LoopbackChats : EventListener
    {
        internal int Count;
        protected override void OnEventSourceCreated(EventSource source)
        {
            if (source.Name == "System.Net.Http") EnableEvents(source, EventLevel.Informational);
        }
        protected override void OnEventWritten(EventWrittenEventArgs e)
        {
            if (e.EventName == "RequestStart" && e.Payload is [_, "127.0.0.1", 11434, "/api/chat", ..])
                Interlocked.Increment(ref Count);
        }
    }

    // Original overhead illustration: toast with a fried egg, green peas, two halved tomatoes. No labels or scale.
    private static byte[] DrawPlate()
    {
        using var bitmap = new SKBitmap(700, 600);
        using var canvas = new SKCanvas(bitmap);
        using var paint = new SKPaint { IsAntialias = true };
        canvas.Clear(new SKColor(119, 88, 65));
        Oval(37, 17, 665, 586, 0xFFDEDCD5);
        Oval(46, 22, 659, 578, 0xFFFAFAF2);
        Oval(89, 61, 616, 539, 0xFFE7E6DE);
        Oval(97, 69, 608, 531, 0xFFF9F7EF);

        paint.Color = new SKColor(0xFF965127);
        canvas.DrawRoundRect(new SKRect(151, 185, 396, 397), 25, 28, paint);
        Oval(142, 150, 405, 245, 0xFF965127);
        paint.Color = new SKColor(0xFFE9BA77);
        canvas.DrawRoundRect(new SKRect(162, 188, 385, 388), 22, 22, paint);
        Oval(152, 162, 395, 242, 0xFFE9BA77);
        var random = new Random(17);
        for (var i = 0; i < 400; i++)
        {
            var x = random.Next(172, 378); var y = random.Next(189, 381);
            Oval(x, y, x + 3, y + 2, 0xFFB98850);
        }
        Oval(175, 199, 378, 363, 0xFFFAF8E8);
        Oval(180, 218, 350, 370, 0xFFFAF8E8);
        Oval(222, 220, 318, 311, 0xFFECA31A);
        Oval(229, 222, 310, 298, 0xFFFFBD28);
        Oval(241, 232, 261, 243, 0xFFFFD75B);
        for (var i = 0; i < 72; i++)
        {
            var angle = random.NextDouble() * 2 * Math.PI; var r = Math.Sqrt(random.NextDouble());
            var x = 482 + (float)(64 * r * Math.Cos(angle)); var y = 206 + (float)(56 * r * Math.Sin(angle));
            Oval(x - 9, y - 10, x + 10, y + 10, 0xFF426825);
            Oval(x - 7, y - 9, x + 7, y + 7, 0xFF76A441);
            Oval(x - 4, y - 6, x, y - 2, 0xFFA3C65A);
        }
        foreach (var (x, y) in new[] { (449, 377), (528, 326) })
        {
            Oval(x - 43, y - 35, x + 43, y + 38, 0xFFAD2C20);
            Oval(x - 39, y - 31, x + 39, y + 31, 0xFFE95235);
            foreach (var dx in new[] { -17, 17 })
            {
                Oval(x + dx - 11, y - 17, x + dx + 11, y + 17, 0xFFBC3A25);
                for (var i = 0; i < 5; i++)
                    Oval(x + dx - 5 + i % 2 * 6, y - 12 + i * 5, x + dx - 1 + i % 2 * 6, y - 10 + i * 5, 0xFFFFB45C);
            }
        }
        using var image = bitmap.Encode(SKEncodedImageFormat.Jpeg, 90);
        return image.ToArray();

        void Oval(float x1, float y1, float x2, float y2, uint color)
        {
            paint.Color = new SKColor(color);
            canvas.DrawOval(new SKRect(x1, y1, x2, y2), paint);
        }
    }
}
