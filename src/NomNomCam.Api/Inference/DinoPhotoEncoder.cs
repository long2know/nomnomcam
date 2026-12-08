using System.Security.Cryptography;
using System.Threading.RateLimiting;
using Microsoft.ML.OnnxRuntime;
using SkiaSharp;
using OrtSessionOptions = Microsoft.ML.OnnxRuntime.SessionOptions;

namespace NomNomCam.Api.Inference;

internal interface IPhotoEncoder
{
    string Version { get; }
    ValueTask<float[]?> TryEmbedAsync(byte[] jpeg, CancellationToken ct);
}

internal sealed class DinoPhotoEncoder : IPhotoEncoder, IDisposable
{
    private const string Input = "pixel_values";
    private const string Output = "last_hidden_state";
    private const string ModelHash = "3afdc8bc63b50558d6e5770f5b799bb82455c2311183a2de43803f343a29d917";
    private const int ModelBytes = 24_451_943;
    private const int ResizeShortEdge = 256;
    private const int CropEdge = 224;
    private const int PatchEdge = 14;
    private const int Tokens = 1 + (CropEdge / PatchEdge) * (CropEdge / PatchEdge);
    internal const int Dimensions = 384;
    internal const string ModelFile = "dinov2-small-int8.onnx";
    internal const string EmbeddingVersion = "dinov2-small-3afdc8bc-cls-skia-v1";

    private static readonly float[] Mean = [0.485f, 0.456f, 0.406f];
    private static readonly float[] Std = [0.229f, 0.224f, 0.225f];
    private static readonly long[] InputShape = [1, 3, CropEdge, CropEdge];
    private static readonly string[] OutputNames = [Output];

    private readonly Lazy<InferenceSession?> session;
    private readonly ILogger<DinoPhotoEncoder> logger;
    private readonly TimeSpan timeout;
    private readonly bool enabled;
    private readonly ConcurrencyLimiter slots = new(new ConcurrencyLimiterOptions
    {
        PermitLimit = 1,
        QueueLimit = 2,
        QueueProcessingOrder = QueueProcessingOrder.OldestFirst
    });

    public DinoPhotoEncoder(IConfiguration configuration, ILogger<DinoPhotoEncoder> logger)
    {
        this.logger = logger;
        var settings = configuration.GetSection("NomNomCam:PhotoMatch");
        enabled = !bool.TryParse(settings["Enabled"], out var setting) || setting;
        var threads = BoundedSetting(settings["CpuThreads"], 2, 1, 4);
        timeout = TimeSpan.FromSeconds(BoundedSetting(settings["TimeoutSeconds"], 5, 1, 15));
        session = new(() => Load(threads));
    }

    public string Version => EmbeddingVersion;

    public async ValueTask<float[]?> TryEmbedAsync(byte[] jpeg, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!enabled)
            return null;

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(timeout);
        try
        {
            using var slot = await slots.AcquireAsync(1, deadline.Token);
            if (!slot.IsAcquired || session.Value is not { } encoder)
                return null;
            deadline.Token.ThrowIfCancellationRequested();
            return Embed(encoder, jpeg, deadline.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return null;
        }
        catch (OnnxRuntimeException)
        {
            ct.ThrowIfCancellationRequested();
            if (!deadline.IsCancellationRequested)
                logger.LogWarning("Local photo encoder inference failed.");
            return null;
        }
    }

    private static float[]? Embed(InferenceSession encoder, byte[] jpeg, CancellationToken ct)
    {
        var pixels = Preprocess(jpeg, ct);
        if (pixels is null)
            return null;

        using var input = OrtValue.CreateTensorValueFromMemory(pixels, InputShape);
        using var options = new RunOptions { LogSeverityLevel = OrtLoggingLevel.ORT_LOGGING_LEVEL_FATAL };
        using var cancellation = ct.UnsafeRegister(static value => ((RunOptions)value!).Terminate = true, options);
        using var outputs = encoder.Run(options, new Dictionary<string, OrtValue> { [Input] = input }, OutputNames);
        ct.ThrowIfCancellationRequested();
        var output = outputs.Single();
        var shape = output.GetTensorTypeAndShape().Shape;
        if (!shape.AsSpan().SequenceEqual([1L, Tokens, Dimensions]))
            return null;
        // Token 0 of the final LayerNorm is CLS; the remaining tokens describe individual patches.
        return UnitVector(output.GetTensorDataAsSpan<float>()[..Dimensions]);
    }

    private InferenceSession? Load(int threads)
    {
        try
        {
            var path = Path.Combine(AppContext.BaseDirectory, "Models", ModelFile);
            using var file = File.OpenRead(path);
            if (file.Length != ModelBytes)
                throw new InvalidDataException();
            var weights = new byte[ModelBytes];
            file.ReadExactly(weights);
            if (!Convert.ToHexString(SHA256.HashData(weights)).Equals(ModelHash, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException();

            using var options = new OrtSessionOptions
            {
                ExecutionMode = ExecutionMode.ORT_SEQUENTIAL,
                GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
                IntraOpNumThreads = threads,
                InterOpNumThreads = 1,
                LogSeverityLevel = OrtLoggingLevel.ORT_LOGGING_LEVEL_FATAL,
                EnableMemoryPattern = false
            };
            options.AddSessionConfigEntry("session.intra_op.allow_spinning", "0");
            options.AppendExecutionProvider_CPU(useArena: 0);
            var encoder = new InferenceSession(weights, options);
            if (encoder.InputMetadata.Count == 1 && HasShape(encoder.InputMetadata, Input, 1, 3, CropEdge, CropEdge) &&
                HasShape(encoder.OutputMetadata, Output, 1, Tokens, Dimensions))
                return encoder;

            encoder.Dispose();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidDataException
            or DllNotFoundException or EntryPointNotFoundException or BadImageFormatException or TypeInitializationException
            or PlatformNotSupportedException or OnnxRuntimeException)
        {
            // Native errors may carry filesystem paths or model internals; don't forward them to app logs.
        }

        logger.LogWarning("Local photo encoder is unavailable. Diary and photo keeping remain available.");
        return null;
    }

    private static bool HasShape(IReadOnlyDictionary<string, NodeMetadata> metadata, string name, params int[] shape)
    {
        if (!metadata.TryGetValue(name, out var tensor) || !tensor.IsTensor ||
            tensor.ElementType != typeof(float) || tensor.Dimensions.Length != shape.Length)
            return false;
        for (var axis = 0; axis < shape.Length; axis++)
            if (tensor.Dimensions[axis] != -1 && tensor.Dimensions[axis] != shape[axis])
                return false;
        return true;
    }

    internal static float[]? Preprocess(byte[] jpeg, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        using var data = SKData.CreateCopy(jpeg);
        using var codec = SKCodec.Create(data);
        if (codec is null || codec.EncodedFormat != SKEncodedImageFormat.Jpeg ||
            codec.Info.Width is < 1 or > PhotoUpload.LongEdge || codec.Info.Height is < 1 or > PhotoUpload.LongEdge)
            return null;
        using var source = SKBitmap.Decode(codec);
        if (source is null)
            return null;

        var shortEdge = Math.Min(source.Width, source.Height);
        var width = source.Width * ResizeShortEdge / shortEdge;
        var height = source.Height * ResizeShortEdge / shortEdge;
        var left = -(width - CropEdge) / 2;
        var top = -(height - CropEdge) / 2;
        var cropInfo = new SKImageInfo(CropEdge, CropEdge, SKColorType.Rgba8888, SKAlphaType.Opaque);
        using var crop = new SKBitmap(cropInfo);
        using var canvas = new SKCanvas(crop);
        using var image = SKImage.FromBitmap(source);
        // Render just the center crop, so even narrow panoramas don't allocate the full resized image.
        canvas.DrawImage(image, new SKRect(left, top, left + width, top + height),
            new SKSamplingOptions(SKCubicResampler.CatmullRom));
        canvas.Flush();

        const int area = CropEdge * CropEdge;
        var tensor = new float[3 * area];
        var rgba = crop.GetPixelSpan();
        for (var y = 0; y < CropEdge; y++)
        {
            ct.ThrowIfCancellationRequested();
            for (var x = 0; x < CropEdge; x++)
            {
                var pixel = y * crop.RowBytes + x * 4;
                var site = y * CropEdge + x;
                for (var channel = 0; channel < 3; channel++)
                    tensor[channel * area + site] = (rgba[pixel + channel] / 255f - Mean[channel]) / Std[channel];
            }
        }
        return tensor;
    }

    private static float[]? UnitVector(ReadOnlySpan<float> values)
    {
        double squaredNorm = 0;
        foreach (var value in values)
        {
            if (!float.IsFinite(value))
                return null;
            squaredNorm += (double)value * value;
        }
        if (squaredNorm <= 1e-12)
            return null;
        var norm = Math.Sqrt(squaredNorm);
        var vector = new float[values.Length];
        for (var i = 0; i < vector.Length; i++)
            vector[i] = (float)(values[i] / norm);
        return vector;
    }

    private static int BoundedSetting(string? setting, int fallback, int min, int max) =>
        int.TryParse(setting, out var value) ? Math.Clamp(value, min, max) : fallback;

    public void Dispose()
    {
        slots.Dispose();
        if (session.IsValueCreated)
            session.Value?.Dispose();
    }
}
