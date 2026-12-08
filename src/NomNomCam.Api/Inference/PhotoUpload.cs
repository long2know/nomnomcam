using System.Buffers.Binary;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Net.Http.Headers;
using NomNomCam.Api.Diary;
using SkiaSharp;

namespace NomNomCam.Api.Inference;

internal sealed class PhotoUpload(int? baseRevision, string mediaType, MemoryStream data,
    ChatSourceProposal? candidateA = null, ChatSourceProposal? candidateB = null) : IDisposable
{
    internal const int MaxImageBytes = 10 * 1024 * 1024;
    internal const int MaxRequestBytes = MaxImageBytes + 8 * 1024;
    internal const int MaxComparisonBytes = MaxRequestBytes + 2 * DiaryEndpoints.MaxBodyBytes;
    internal const int LongEdge = 1600;
    private const long MaxPixels = 24_000_000;

    internal int BaseRevision => baseRevision ?? throw new InvalidOperationException("This upload has no draft revision.");
    internal (ChatSourceProposal A, ChatSourceProposal B) Candidates => candidateA is not null && candidateB is not null
        ? (candidateA, candidateB) : throw new InvalidOperationException("This upload has no comparison pair.");

    internal static Task<PhotoUpload> Read(HttpRequest request, CancellationToken cancellation) =>
        Read(request, UploadKind.Draft, cancellation);

    internal static Task<PhotoUpload> ReadSingleImage(HttpRequest request, CancellationToken cancellation) =>
        Read(request, UploadKind.Image, cancellation);

    internal static Task<PhotoUpload> ReadComparison(HttpRequest request, CancellationToken cancellation) =>
        Read(request, UploadKind.Comparison, cancellation);

    private enum UploadKind { Draft, Image, Comparison }

    private static async Task<PhotoUpload> Read(HttpRequest request, UploadKind kind, CancellationToken cancellation)
    {
        var requiresRevision = kind != UploadKind.Image;
        var comparison = kind == UploadKind.Comparison;
        BoundBody(request, comparison ? MaxComparisonBytes : MaxRequestBytes);
        if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var type) ||
            !type.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase))
            throw new DiaryFailure(415, "unsupported_media_type", comparison
                ? "Send image, baseRevision, candidateA and candidateB as multipart/form-data." : requiresRevision
                ? "Send one image and baseRevision as multipart/form-data." : "Send one image as multipart/form-data.");
        var boundary = HeaderUtilities.RemoveQuotes(type.Boundary).Value;
        if (boundary is not { Length: > 0 and <= 70 } ||
            boundary.Any(c => !char.IsAsciiLetterOrDigit(c) && !"'+_,-./:=?()".Contains(c)))
            throw InvalidMultipart();

        // Also bound chunked comparison bodies (including multipart framing) on hosts without Kestrel's feature.
        using var limited = comparison && request.ContentLength is null ? new LimitedBody(request.Body, MaxComparisonBytes) : null;
        var reader = new MultipartReader(boundary, limited ?? request.Body)
        {
            HeadersCountLimit = 3,
            HeadersLengthLimit = 2048
        };
        MemoryStream? data = null;
        string? mediaType = null;
        int? revision = null;
        ChatSourceProposal? a = null, b = null;
        try
        {
            while (await reader.ReadNextSectionAsync(cancellation) is { } section)
            {
                if (!ContentDispositionHeaderValue.TryParse(section.ContentDisposition, out var disposition) ||
                    !disposition.DispositionType.Equals("form-data", StringComparison.OrdinalIgnoreCase) ||
                    section.Headers!.Keys.Any(key => !key.Equals("Content-Type", StringComparison.OrdinalIgnoreCase) &&
                        !key.Equals("Content-Disposition", StringComparison.OrdinalIgnoreCase)) ||
                    section.Headers.Any(header => header.Value.Count != 1))
                    throw InvalidMultipart();
                var name = HeaderUtilities.RemoveQuotes(disposition.Name).Value;
                var file = disposition.FileName.HasValue || disposition.FileNameStar.HasValue;
                if (requiresRevision && name == "baseRevision" && !file && revision is null)
                {
                    using var number = new MemoryStream(10);
                    if (!await BoundedRead.Copy(section.Body, number, 10, cancellation) ||
                        !int.TryParse(Encoding.ASCII.GetString(number.GetBuffer(), 0, (int)number.Length), NumberStyles.None,
                            CultureInfo.InvariantCulture, out var value) || value <= 0)
                        throw InvalidMultipart();
                    revision = value;
                }
                else if (comparison && !file && name == "candidateA" && a is null)
                    a = await ReadCandidate(section, cancellation);
                else if (comparison && !file && name == "candidateB" && b is null)
                    b = await ReadCandidate(section, cancellation);
                else if (name == "image" && file && data is null)
                {
                    if (!MediaTypeHeaderValue.TryParse(section.ContentType, out var imageType) || imageType.Parameters.Count != 0 ||
                        imageType.MediaType.Value?.ToLowerInvariant() is not ("image/jpeg" or "image/png" or "image/webp"))
                        throw Unsupported();
                    mediaType = imageType.MediaType.Value!.ToLowerInvariant();
                    data = new MemoryStream();
                    if (!await BoundedRead.Copy(section.Body, data, MaxImageBytes, cancellation))
                        throw TooLarge();
                }
                else
                    throw InvalidMultipart();
            }

            if (data is null || requiresRevision && revision is null || comparison && (a is null || b is null))
                throw InvalidMultipart();
            var result = new PhotoUpload(revision, mediaType!, data, a, b);
            data = null;
            return result;
        }
        catch (BadHttpRequestException error) when (error.StatusCode == 413)
        {
            throw TooLarge();
        }
        catch (Exception error) when (!cancellation.IsCancellationRequested && error is not BadHttpRequestException &&
            error is IOException or InvalidDataException)
        {
            throw InvalidMultipart();
        }
        finally
        {
            if (data is not null)
                DisposeData(data);
        }

        DiaryFailure InvalidMultipart() => new(400, "invalid_multipart", comparison
            ? "Send one image, one positive baseRevision, and candidateA and candidateB as signed proposal JSON fields." : requiresRevision
            ? "Send exactly one image file and one positive baseRevision." : "Send exactly one image file.");
    }

    private static async Task<ChatSourceProposal> ReadCandidate(MultipartSection section, CancellationToken cancellation)
    {
        static DiaryFailure Invalid() => new(400, "invalid_multipart", "Supply the unchanged document and proposalToken as a UTF-8 JSON text field.");
        if (section.ContentType is { } type && (!MediaTypeHeaderValue.TryParse(type, out var parsed) ||
            parsed.MediaType.Value?.ToLowerInvariant() is not ("text/plain" or "application/json") ||
            parsed.Parameters.Count > 1 || parsed.Parameters.Any(p => !p.Name.Equals("charset", StringComparison.OrdinalIgnoreCase) ||
                !HeaderUtilities.RemoveQuotes(p.Value).Equals("utf-8", StringComparison.OrdinalIgnoreCase))))
            throw Invalid();
        using var bytes = new MemoryStream();
        try
        {
            if (!await BoundedRead.Copy(section.Body, bytes, DiaryEndpoints.MaxBodyBytes, cancellation))
                throw new DiaryFailure(413, "request_too_large", "Each signed candidate is limited to 256 KiB.");
            return JsonSerializer.Deserialize<ChatSourceProposal>(
                bytes.GetBuffer().AsSpan(0, (int)bytes.Length), ProposalContracts.StrictJson) ?? throw Invalid();
        }
        catch (JsonException)
        {
            throw Invalid();
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes.GetBuffer().AsSpan(0, (int)bytes.Length));
        }
    }

    private sealed class LimitedBody(Stream source, int remaining) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override int Read(byte[] buffer, int offset, int count) => Count(source.Read(buffer, offset, Math.Min(count, remaining + 1)));
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
            ReadAsync(buffer.AsMemory(offset, count), ct).AsTask();
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) =>
            Count(await source.ReadAsync(buffer[..Math.Min(buffer.Length, remaining + 1)], ct));

        private int Count(int read)
        {
            if (read > remaining)
                throw new DiaryFailure(413, "request_too_large", "The comparison exceeds the multipart request limit.");
            remaining -= read;
            return read;
        }
    }

    internal ReadOnlyMemory<byte> Sanitize(CancellationToken cancellation) => Sanitize(cancellation, int.MaxValue);

    internal byte[] Sanitize(CancellationToken cancellation, int maxEncodedBytes)
    {
        if (!HasSignature(out var contiguous))
            throw Unsupported();
        if (!contiguous)
            throw InvalidImage();

        cancellation.ThrowIfCancellationRequested();
        data.Position = 0;
        using var codec = SKCodec.Create(new SKManagedStream(data, disposeManagedStream: false)) ?? throw InvalidImage();
        var (width, height) = (codec.Info.Width, codec.Info.Height);
        if (width < 1 || height < 1)
            throw InvalidImage();
        if ((long)width * height > MaxPixels)
            throw TooLarge();

        var pixels = new SKImageInfo(width, height, SKColorType.Rgba8888, SKAlphaType.Premul);
        using var decoded = new SKBitmap();
        if (!decoded.TryAllocPixels(pixels) ||
            codec.GetPixels(pixels, decoded.GetPixels(), decoded.RowBytes, SKCodecOptions.Default) != SKCodecResult.Success)
            throw InvalidImage();
        cancellation.ThrowIfCancellationRequested();
        var origin = codec.EncodedOrigin;
        var (displayWidth, displayHeight) = origin is SKEncodedOrigin.LeftTop or SKEncodedOrigin.RightTop or
            SKEncodedOrigin.RightBottom or SKEncodedOrigin.LeftBottom ? (height, width) : (width, height);
        var scale = Math.Min(1d, (double)LongEdge / Math.Max(displayWidth, displayHeight));
        // Draw pixels into a fresh bitmap: encoded metadata and color profiles are not passed on.
        using var clean = new SKBitmap(Math.Max(1, (int)Math.Round(displayWidth * scale)),
            Math.Max(1, (int)Math.Round(displayHeight * scale)));
        using var canvas = new SKCanvas(clean);
        canvas.Clear(SKColors.White);
        using var snapshot = SKImage.FromBitmap(decoded);
        canvas.Scale((float)clean.Width / displayWidth, (float)clean.Height / displayHeight);
        canvas.Concat(Orientation(origin, width, height));
        canvas.DrawImage(snapshot, 0, 0, new SKSamplingOptions(SKFilterMode.Linear));
        canvas.Flush();
        cancellation.ThrowIfCancellationRequested();
        using var encoded = clean.Encode(SKEncodedImageFormat.Jpeg, 85) ?? throw InvalidImage();
        cancellation.ThrowIfCancellationRequested();
        if (encoded.Size > maxEncodedBytes)
            throw new DiaryFailure(413, "request_too_large", "The sanitized photo exceeds the size limit.");
        return encoded.ToArray();
    }

    private static SKMatrix Orientation(SKEncodedOrigin origin, int width, int height) => origin switch
    {
        SKEncodedOrigin.TopRight => new(-1, 0, width, 0, 1, 0, 0, 0, 1),
        SKEncodedOrigin.BottomRight => new(-1, 0, width, 0, -1, height, 0, 0, 1),
        SKEncodedOrigin.BottomLeft => new(1, 0, 0, 0, -1, height, 0, 0, 1),
        SKEncodedOrigin.LeftTop => new(0, 1, 0, 1, 0, 0, 0, 0, 1),
        SKEncodedOrigin.RightTop => new(0, -1, height, 1, 0, 0, 0, 0, 1),
        SKEncodedOrigin.RightBottom => new(0, -1, height, -1, 0, width, 0, 0, 1),
        SKEncodedOrigin.LeftBottom => new(0, 1, 0, -1, 0, width, 0, 0, 1),
        _ => SKMatrix.Identity
    };

    internal static void BoundBody(HttpRequest request, int maxBytes)
    {
        if (request.ContentLength > maxBytes)
            throw TooLarge();
        var size = request.HttpContext.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (size is { IsReadOnly: false } && (size.MaxRequestBodySize is null || size.MaxRequestBodySize > maxBytes))
            size.MaxRequestBodySize = maxBytes;
    }

    private bool HasSignature(out bool contiguous)
    {
        var bytes = data.GetBuffer().AsSpan(0, (int)data.Length);
        contiguous = false;
        switch (mediaType)
        {
            case "image/jpeg" when bytes.StartsWith(new byte[] { 0xFF, 0xD8, 0xFF }):
                contiguous = IsSingleJpeg(bytes);
                return true;
            case "image/png" when bytes.StartsWith(new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A }):
                contiguous = IsSinglePng(bytes);
                return true;
            case "image/webp" when bytes.Length >= 12 && bytes.StartsWith("RIFF"u8) && bytes[8..].StartsWith("WEBP"u8):
                contiguous = IsSingleWebp(bytes);
                return true;
            default:
                return false;
        }
    }

    private static bool IsSinglePng(ReadOnlySpan<byte> bytes)
    {
        var imageData = false;
        for (var start = 8; start <= bytes.Length - 12;)
        {
            var length = BinaryPrimitives.ReadUInt32BigEndian(bytes[start..]);
            if (length > bytes.Length - start - 12)
                return false;
            var tag = bytes.Slice(start + 4, 4);
            if (start == 8 && (!tag.SequenceEqual("IHDR"u8) || length != 13))
                return false;
            if (tag.SequenceEqual("acTL"u8) || tag.SequenceEqual("fcTL"u8) || tag.SequenceEqual("fdAT"u8))
                return false;
            start += 12 + (int)length;
            if (tag.SequenceEqual("IEND"u8))
                return imageData && length == 0 && start == bytes.Length;
            imageData |= tag.SequenceEqual("IDAT"u8);
        }
        return false;
    }

    private static bool IsSingleWebp(ReadOnlySpan<byte> bytes)
    {
        if (BinaryPrimitives.ReadUInt32LittleEndian(bytes[4..]) != bytes.Length - 8)
            return false;
        var frames = 0;
        var start = 12;
        for (; start <= bytes.Length - 8;)
        {
            var tag = bytes.Slice(start, 4);
            var length = BinaryPrimitives.ReadUInt32LittleEndian(bytes[(start + 4)..]);
            if (length + (long)(length & 1) > bytes.Length - start - 8 ||
                tag.SequenceEqual("ANIM"u8) || tag.SequenceEqual("ANMF"u8) ||
                tag.SequenceEqual("VP8X"u8) && (length != 10 || (bytes[start + 8] & 2) != 0))
                return false;
            if (tag.SequenceEqual("VP8 "u8) || tag.SequenceEqual("VP8L"u8))
                frames++;
            start += 8 + (int)length + (int)(length & 1);
        }
        return start == bytes.Length && frames == 1;
    }

    private static bool IsSingleJpeg(ReadOnlySpan<byte> bytes)
    {
        var scan = false;
        var sawScan = false;
        for (var position = 2; position < bytes.Length;)
        {
            if (scan)
            {
                var marker = bytes[position..].IndexOf((byte)0xFF);
                if (marker < 0)
                    return false;
                position += marker;
            }
            if (bytes[position++] != 0xFF)
                return false;
            while (position < bytes.Length && bytes[position] == 0xFF)
                position++;
            if (position == bytes.Length)
                return false;
            var type = bytes[position++];
            if (scan && type is 0 or (>= 0xD0 and <= 0xD7))
                continue;
            if (type == 0xD9)
                return sawScan && position == bytes.Length;
            if (type is 0 or (>= 0xD0 and <= 0xD8) || bytes.Length - position < 2)
                return false;
            var length = BinaryPrimitives.ReadUInt16BigEndian(bytes[position..]);
            if (length < 2 || length > bytes.Length - position)
                return false;
            position += length;
            scan = type == 0xDA;
            sawScan |= scan;
        }
        return false;
    }

    private static DiaryFailure Unsupported() => new(415, "unsupported_image", "Convert the photo to a still JPEG, PNG, or WebP and try again.");
    private static DiaryFailure InvalidImage() => new(422, "invalid_image", "Use a single intact, non-animated image without trailing data.");
    private static DiaryFailure TooLarge() => new(413, "request_too_large", "Use an image at most 10 MiB and 24 megapixels.");

    private static void DisposeData(MemoryStream data)
    {
        CryptographicOperations.ZeroMemory(data.GetBuffer().AsSpan(0, (int)data.Length));
        data.Dispose();
    }

    public void Dispose() => DisposeData(data);
}
