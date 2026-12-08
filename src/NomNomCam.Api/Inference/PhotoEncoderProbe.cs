using Microsoft.Extensions.Logging.Abstractions;
using SkiaSharp;

namespace NomNomCam.Api.Inference;

internal static class PhotoEncoderProbe
{
    internal static async Task<int> RunAsync()
    {
        using var encoder = new DinoPhotoEncoder(new ConfigurationBuilder().Build(), NullLogger<DinoPhotoEncoder>.Instance);
        var jpeg = Sample(false);
        var first = await encoder.TryEmbedAsync(jpeg, default);
        var same = await encoder.TryEmbedAsync(jpeg, default);
        var different = await encoder.TryEmbedAsync(Sample(true), default);
        if (!IsUnit(first) || !IsUnit(same) || !IsUnit(different) ||
            Dot(first!, same!) < 0.99999 || Dot(first!, different!) >= 0.98)
        {
            Console.Error.WriteLine("The bundled CPU photo encoder failed its image/vector contract.");
            return 1;
        }
        Console.WriteLine($"Bundled CPU photo encoder verified: {encoder.Version}, {first!.Length} finite unit features.");
        return 0;
    }

    private static bool IsUnit(float[]? vector) => vector is { Length: DinoPhotoEncoder.Dimensions } &&
        vector.All(float.IsFinite) && Math.Abs(Dot(vector, vector) - 1) < 1e-4;

    private static double Dot(float[] first, float[] second) => first.Zip(second, (a, b) => (double)a * b).Sum();

    private static byte[] Sample(bool other)
    {
        using var bitmap = new SKBitmap(320, 260);
        using var canvas = new SKCanvas(bitmap);
        using var paint = new SKPaint { Color = other ? SKColors.Blue : SKColors.Orange };
        canvas.Clear(other ? SKColors.LightSteelBlue : SKColors.White);
        if (other)
        {
            for (var x = 60; x < 280; x += 20)
                canvas.DrawRect(x, 32, 8, 196, paint);
        }
        else
        {
            canvas.DrawCircle(135, 120, 78, paint);
            paint.Color = SKColors.DarkGreen;
            canvas.DrawCircle(174, 143, 39, paint);
        }
        canvas.Flush();
        using var jpeg = bitmap.Encode(SKEncodedImageFormat.Jpeg, 85);
        return jpeg.ToArray();
    }
}
