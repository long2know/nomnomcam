using System.Buffers;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal sealed record PhotoContext(int RemainingItems);
internal sealed record EditScope(string Intent, string? ItemId, Portion? Portion, string? ReplacementFood = null);

internal interface ILocalInference
{
    Task Qualify(OllamaProfile profile, InferenceCapability capability, CancellationToken cancellation);
    Task<string> AnalyzePhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, PhotoContext context, CancellationToken cancellation);
    Task<string> ProposeEdit(OllamaProfile profile, DiaryDocument draft, string message, EditScope context, CancellationToken cancellation);
    Task<string> InterpretMeal(OllamaProfile profile, MealTurn turn, CancellationToken cancellation);
    Task<string> ReadMenuPhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, CancellationToken cancellation);
}

internal sealed partial class OllamaAdapter(HttpClient http, ProposalContracts contracts) : IRecipeInference, IDisposable
{
    private static readonly TimeSpan DefaultRetryDelay = TimeSpan.FromMilliseconds(100);
    private static readonly TimeSpan MaxRetryDelay = TimeSpan.FromSeconds(2);
    private readonly InferencePrompts prompts = new(contracts);
    private static readonly string[] MemoryErrors =
    [
        "out of memory", "out_of_memory", "outofmemory", "\"oom\"", "requires more system memory",
        "not enough memory", "insufficient memory", "not enough vram", "failed to allocate"
    ];

    internal static HttpClient CreateClient() => new(new SocketsHttpHandler
    {
        UseProxy = false,
        UseCookies = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        ConnectTimeout = TimeSpan.FromSeconds(4),
        PooledConnectionLifetime = TimeSpan.FromMinutes(2),
        MaxResponseHeadersLength = 16,
        ConnectCallback = ConnectPrivate
    }) { Timeout = Timeout.InfiniteTimeSpan };

    public async Task Qualify(OllamaProfile profile, InferenceCapability capability, CancellationToken cancellation)
    {
        using var tags = await Send(profile, HttpMethod.Get, "tags", null, 256 * 1024, cancellation);
        if (!tags.RootElement.TryGetProperty("models", out var models) || models.ValueKind != JsonValueKind.Array)
            throw Failure(InferenceReason.Unavailable);
        var matches = models.EnumerateArray().Where(model =>
            Text(model, "model") == profile.Model || Text(model, "name") == profile.Model).Take(2).ToArray();
        if (matches.Length == 0)
            throw Failure(InferenceReason.ModelNotInstalled);
        if (matches.Length != 1)
            throw Failure(profile.Digest is null ? InferenceReason.Unavailable : InferenceReason.DigestMismatch);
        if (Remote(matches[0]))
            throw Failure(InferenceReason.ModelNotLocal);
        if (profile.Digest is { } pin && InferenceProfiles.NormalizeDigest(Text(matches[0], "digest")) != pin)
            throw Failure(InferenceReason.DigestMismatch);

        using var show = await Send(profile, HttpMethod.Post, "show", new { model = profile.Model, verbose = false },
            512 * 1024, cancellation);
        var metadata = show.RootElement;
        if (Remote(metadata))
            throw Failure(InferenceReason.ModelNotLocal);
        if (!metadata.TryGetProperty("capabilities", out var capabilities) || capabilities.ValueKind != JsonValueKind.Array)
            throw Failure(capability == InferenceCapability.Vision ? InferenceReason.VisionRequired : InferenceReason.CompletionRequired);
        var names = capabilities.EnumerateArray().Where(value => value.ValueKind == JsonValueKind.String)
            .Select(value => value.GetString()).ToHashSet(StringComparer.Ordinal);
        if (capability == InferenceCapability.Vision && !names.Contains("vision"))
            throw Failure(InferenceReason.VisionRequired);
        if (!names.Contains("completion"))
            throw Failure(InferenceReason.CompletionRequired);
    }

    public Task<string> AnalyzePhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, PhotoContext context,
        CancellationToken cancellation) =>
        Chat(profile, InferenceRoute.AnalyzePhoto, prompts.AnalyzePhoto(image, context), cancellation);

    public Task<string> ProposeEdit(OllamaProfile profile, DiaryDocument draft, string message, EditScope context,
        CancellationToken cancellation) =>
        Chat(profile, InferenceRoute.ProposeEdit, prompts.ProposeEdit(draft, message, context), cancellation);

    public Task<string> InterpretMeal(OllamaProfile profile, MealTurn turn, CancellationToken cancellation) =>
        Chat(profile, InferenceRoute.InterpretMeal, prompts.InterpretMeal(turn), cancellation, contracts.DialogueFormat(turn));

    public Task<string> ReadMenuPhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, CancellationToken cancellation) =>
        Chat(profile, InferenceRoute.ReadMenuPhoto, prompts.ReadMenuPhoto(image), cancellation);

    private async Task<string> Chat(OllamaProfile profile, InferenceRoute route, InferencePrompt prompt,
        CancellationToken cancellation, JsonElement? format = null)
    {
        object user = prompt.Image.IsEmpty ? new { role = "user", content = prompt.User } :
            new { role = "user", content = prompt.User, images = new[] { Convert.ToBase64String(prompt.Image.Span) } };
        var payload = new
        {
            model = profile.Model,
            stream = false,
            think = false,
            format = format ?? contracts.Format(route),
            messages = new object[] { new { role = "system", content = prompt.System }, user },
            options = new { temperature = 0, num_ctx = route switch
                { InferenceRoute.InterpretMeal => 1536, InferenceRoute.DescribeMeal or InferenceRoute.RefineMeal or InferenceRoute.ReviewContextPortion => 2048, _ => 4096 },
                num_predict = prompt.MaxTokens, num_thread = profile.Threads }
        };
        using var reply = await Send(profile, HttpMethod.Post, "chat", payload, 96 * 1024, cancellation,
            retryRejectedChat: route is not (InferenceRoute.ProposeEdit or InferenceRoute.InterpretMeal or InferenceRoute.ReviewComparison
                or InferenceRoute.SuggestFoodAliases or InferenceRoute.DescribeMeal or InferenceRoute.RefineMeal or InferenceRoute.ReviewContextPortion));
        var envelope = reply.RootElement;
        if (Remote(envelope))
            throw Failure(InferenceReason.ModelNotLocal);
        if (Text(envelope, "model") != profile.Model ||
            !envelope.TryGetProperty("done", out var done) || done.ValueKind != JsonValueKind.True)
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Envelope);
        if (Text(envelope, "done_reason") == "length")
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Truncated);
        if (!envelope.TryGetProperty("message", out var message) || message.ValueKind != JsonValueKind.Object ||
            Text(message, "role") != "assistant" || message.TryGetProperty("tool_calls", out _) ||
            message.TryGetProperty("images", out _) || Text(message, "content") is not { Length: > 0 } content)
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Envelope);
        return content;
    }

    private async Task<JsonDocument> Send(OllamaProfile profile, HttpMethod method, string operation, object? payload,
        int maxBytes, CancellationToken cancellation, bool retryRejectedChat = true)
    {
        InferenceFailure InvalidReply(InferenceOutputStage stage) => operation == "chat"
            ? InferenceFailure.InvalidOutput(stage) : Failure(InferenceReason.Unavailable);
        try
        {
            for (TimeSpan? retry = null; ;)
            {
                if (retry is { } wait)
                    await Task.Delay(wait, cancellation);
                cancellation.ThrowIfCancellationRequested();
                using var request = new HttpRequestMessage(method, new Uri(profile.Endpoint, $"api/{operation}"));
                if (payload is not null)
                    request.Content = JsonContent.Create(payload);
                using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellation);
                if (!response.IsSuccessStatusCode)
                {
                    if (retryRejectedChat && operation == "chat" && retry is null && RetryDelay(response) is { } delay &&
                        await IsRetryableRejection(response.Content, cancellation))
                    {
                        retry = delay;
                        continue;
                    }
                    throw Failure(operation == "show" && response.StatusCode == HttpStatusCode.NotFound
                        ? InferenceReason.ModelNotInstalled : InferenceReason.Unavailable);
                }
                if (response.Content.Headers.ContentLength > maxBytes)
                    throw InvalidReply(InferenceOutputStage.ResponseLimit);
                await using var input = await response.Content.ReadAsStreamAsync(cancellation);
                using var bytes = new MemoryStream();
                if (!await BoundedRead.Copy(input, bytes, maxBytes, cancellation))
                    throw InvalidReply(InferenceOutputStage.ResponseLimit);
                var document = JsonDocument.Parse(bytes.GetBuffer().AsMemory(0, (int)bytes.Length),
                    new JsonDocumentOptions { MaxDepth = 32, AllowDuplicateProperties = false });
                if (document.RootElement.ValueKind == JsonValueKind.Object)
                    return document;
                document.Dispose();
                throw InvalidReply(InferenceOutputStage.Envelope);
            }
        }
        catch (HttpRequestException error) when (error.InnerException is InferenceFailure)
        {
            throw Failure(((InferenceFailure)error.InnerException).Reason);
        }
        catch (Exception error) when (error is HttpRequestException or IOException)
        {
            throw Failure(InferenceReason.Unavailable);
        }
        catch (JsonException)
        {
            throw InvalidReply(InferenceOutputStage.EnvelopeJson);
        }
    }

    private static TimeSpan? RetryDelay(HttpResponseMessage response)
    {
        if (response.StatusCode is not (HttpStatusCode.TooManyRequests or HttpStatusCode.ServiceUnavailable))
            return null;
        if (!response.Headers.NonValidated.TryGetValues("Retry-After", out var values))
            return DefaultRetryDelay;
        if (values.Count != 1 || !RetryConditionHeaderValue.TryParse(values.Single(), out var hint))
            return null;
        var delay = hint.Delta ?? hint.Date.GetValueOrDefault() - DateTimeOffset.UtcNow;
        return delay > MaxRetryDelay ? null : delay < TimeSpan.Zero ? TimeSpan.Zero : delay;
    }

    private static async Task<bool> IsRetryableRejection(HttpContent content, CancellationToken cancellation)
    {
        // A provider can report a permanent allocation failure with a transient HTTP status.
        const int maxErrorBytes = 4 * 1024;
        if (content.Headers.ContentLength > maxErrorBytes || content.Headers.ContentEncoding.Count > 0)
            return false;
        await using var input = await content.ReadAsStreamAsync(cancellation);
        using var bytes = new MemoryStream();
        if (!await BoundedRead.Copy(input, bytes, maxErrorBytes, cancellation))
            return false;
        var error = Encoding.UTF8.GetString(bytes.GetBuffer(), 0, (int)bytes.Length);
        return !MemoryErrors.Any(phrase => error.Contains(phrase, StringComparison.OrdinalIgnoreCase));
    }

    private static string? Text(JsonElement value, string name) =>
        value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var property) &&
        property.ValueKind == JsonValueKind.String ? property.GetString() : null;

    private static bool Remote(JsonElement value) => value.ValueKind == JsonValueKind.Object &&
        (HasRemote(value, "remote_model") || HasRemote(value, "remote_host"));

    private static bool HasRemote(JsonElement value, string name) => value.TryGetProperty(name, out var remote) &&
        remote.ValueKind != JsonValueKind.Null && !(remote.ValueKind == JsonValueKind.String && remote.GetString() == "");

    private static async ValueTask<Stream> ConnectPrivate(SocketsHttpConnectionContext context, CancellationToken cancellation)
    {
        var endpoint = context.DnsEndPoint;
        var addresses = IPAddress.TryParse(endpoint.Host, out var literal)
            ? [literal] : await Dns.GetHostAddressesAsync(endpoint.Host, cancellation);
        if (addresses.Length == 0 || addresses.Any(address => !InferenceProfiles.IsPrivate(address)))
            throw Failure(InferenceReason.Misconfigured);

        foreach (var address in addresses)
        {
            var socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
            try
            {
                await socket.ConnectAsync(address, endpoint.Port, cancellation);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch (SocketException)
            {
                socket.Dispose();
            }
            catch
            {
                socket.Dispose();
                throw;
            }
        }
        throw Failure(InferenceReason.Unavailable);
    }

    private static InferenceFailure Failure(InferenceReason reason) => new(reason);
    public void Dispose() => http.Dispose();
}

internal static class BoundedRead
{
    internal static async Task<bool> Copy(Stream source, Stream destination, int limit, CancellationToken cancellation)
    {
        var buffer = ArrayPool<byte>.Shared.Rent(16 * 1024);
        try
        {
            for (var remaining = limit; ;)
            {
                var read = await source.ReadAsync(buffer.AsMemory(0, Math.Min(buffer.Length, remaining + 1)), cancellation);
                if (read == 0)
                    return true;
                if (read > remaining)
                    return false;
                await destination.WriteAsync(buffer.AsMemory(0, read), cancellation);
                remaining -= read;
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer, clearArray: true);
        }
    }
}
