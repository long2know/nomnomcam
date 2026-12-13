using System.Net;
using System.Text;
using System.Text.Json;
using NomNomCam.Api.Diary;

namespace NomNomCam.Api.Inference;

internal sealed class AzureChatRequest(AzureChatSettings settings, HttpClient http, Func<CancellationToken, Task> requireSession,
    bool photo = false)
    : IHostedInferenceRequest
{
    internal const string ClientName = "azure-meal-chat";
    private const int MaxEnvelope = 64 * 1024;
    internal static void Register(IServiceCollection services)
    {
        services.AddSingleton<AzureChatSettings>();
        services.AddHttpClient(ClientName, c => c.Timeout = Timeout.InfiniteTimeSpan).RemoveAllLoggers()
            .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
            {
                AllowAutoRedirect = false, UseCookies = false, UseProxy = false, ActivityHeadersPropagator = null, MaxResponseHeadersLength = 16,
                ConnectTimeout = TimeSpan.FromSeconds(5), PooledConnectionLifetime = TimeSpan.FromMinutes(5)
            });
    }

    public async Task<string> Complete(InferenceSelection selection, InferencePrompt prompt, CancellationToken cancellation)
    {
        if (photo != (prompt.Image.Length > 0) || prompt.Image.Length > PhotoUpload.MaxImageBytes) throw InferenceSelection.Invalid();
        using var request = settings.Request(selection);
        var instructions = prompt.AdditionalSchema is null ? prompt.System :
            $"{prompt.System}\n\nReturn only a JSON object matching this schema:\n{prompt.AdditionalSchema}";
        // The diary schemas contain optional fields and unions outside Azure's strict-schema subset.
        // Request JSON mode, supply the full schema, and leave authoritative validation to ProposalContracts.
        var format = new { type = "json_object" };
        var model = selection.Model;
        var tokens = Math.Clamp(prompt.MaxTokens * 4, 1024, 4096);
        object content = prompt.User;
        if (photo)
        {
            var url = "data:image/jpeg;base64," + Convert.ToBase64String(prompt.Image.Span);
            content = settings.Responses
                ? new object[] { new { type = "input_text", text = prompt.User }, new { type = "input_image", image_url = url } }
                : new object[] { new { type = "text", text = prompt.User }, new { type = "image_url", image_url = new { url } } };
        }
        var messages = new[] { new { role = "system", content = (object)instructions }, new { role = "user", content } };
        request.Content = settings.Responses
            ? JsonContent.Create(new { model, input = messages, text = new { format }, max_output_tokens = tokens, stream = false, store = false })
            : JsonContent.Create(new { model, messages, response_format = format, max_completion_tokens = tokens, stream = false });

        await requireSession(cancellation);
        try
        {
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellation);
            if (!response.IsSuccessStatusCode) throw Failure(response.StatusCode, photo);
            if (response.Content.Headers.ContentLength > MaxEnvelope) throw Invalid(InferenceOutputStage.ResponseLimit);
            using var bytes = new MemoryStream();
            await using var stream = await response.Content.ReadAsStreamAsync(cancellation);
            if (!await BoundedRead.Copy(stream, bytes, MaxEnvelope, cancellation)) throw Invalid(InferenceOutputStage.ResponseLimit);
            var result = ReadEnvelope(bytes.GetBuffer().AsMemory(0, (int)bytes.Length), settings.Responses);
            await requireSession(cancellation);
            return result;
        }
        catch (Exception e) when (e is IOException or HttpRequestException)
        {
            cancellation.ThrowIfCancellationRequested();
            throw Failure(HttpStatusCode.ServiceUnavailable);
        }
    }

    private static string ReadEnvelope(ReadOnlyMemory<byte> bytes, bool responses)
    {
        try
        {
            using var json = JsonDocument.Parse(bytes, new() { AllowDuplicateProperties = false, MaxDepth = 24 });
            var root = json.RootElement;
            if (root.ValueKind != JsonValueKind.Object || Present(root, "error")) throw Invalid();
            return responses ? ResponsesText(root) : CompletionText(root);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException)
        {
            throw Invalid(InferenceOutputStage.EnvelopeJson);
        }
    }

    private static string CompletionText(JsonElement root)
    {
        var choices = Array(root, "choices");
        if (choices.GetArrayLength() != 1 || Text(choices[0], "finish_reason") != "stop") throw Invalid(InferenceOutputStage.Truncated);
        if (!choices[0].TryGetProperty("message", out var message) || Text(message, "role") != "assistant" ||
            RejectedMessage(message)) throw Invalid();
        return Text(message, "content");
    }

    private static string ResponsesText(JsonElement root)
    {
        if (Text(root, "status") != "completed" || Present(root, "incomplete_details")) throw Invalid(InferenceOutputStage.Truncated);
        StringBuilder? result = null;
        foreach (var item in Array(root, "output").EnumerateArray())
        {
            var type = Text(item, "type");
            if (type == "reasoning") continue; // Internal reasoning is never forwarded or stored.
            if (type != "message" || result is not null || Text(item, "role") != "assistant" || Text(item, "status") != "completed" ||
                RejectedMessage(item)) throw Invalid();
            var phase = Present(item, "phase") ? Text(item, "phase") : null;
            if (phase is not (null or "final_answer" or "commentary")) throw Invalid();
            if (phase != "commentary") result = new();
            foreach (var part in Array(item, "content").EnumerateArray())
            {
                if (Text(part, "type") != "output_text") throw Invalid();
                var text = Text(part, "text");
                result?.Append(text);
            }
        }
        return result is { Length: > 0 } ? result.ToString() : throw Invalid(InferenceOutputStage.NoFinalText);
    }

    private static JsonElement Array(JsonElement parent, string key) =>
        parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.Array ? value : throw Invalid();
    private static string Text(JsonElement parent, string key) =>
        parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String &&
        value.GetString() is { Length: > 0 } text ? text : throw Invalid();
    private static bool Present(JsonElement parent, string key) => parent.TryGetProperty(key, out var value) && value.ValueKind != JsonValueKind.Null;
    private static bool RejectedMessage(JsonElement message) => Present(message, "refusal") || Present(message, "function_call") ||
        message.TryGetProperty("tool_calls", out var calls) && calls.ValueKind != JsonValueKind.Null &&
        (calls.ValueKind != JsonValueKind.Array || calls.GetArrayLength() != 0);
    private static InferenceFailure Invalid(InferenceOutputStage stage = InferenceOutputStage.Envelope) => InferenceFailure.InvalidOutput(stage);
    private static DiaryFailure Failure(HttpStatusCode status, bool photo = false) => status switch
    {
        HttpStatusCode.BadRequest or HttpStatusCode.UnsupportedMediaType or HttpStatusCode.UnprocessableEntity when photo =>
            new(422, "azure_image_rejected", "Azure rejected the photo request. Ask the operator to check that the deployment accepts images with the configured API mode and version. No text retry or fallback was attempted."),
        HttpStatusCode.Unauthorized => new(503, "azure_authentication_failed", "Azure rejected the operator credential. Ask the notebook operator to check the API key."),
        HttpStatusCode.Forbidden => new(403, "azure_access_denied", "Azure denied access to the deployment. Ask the notebook operator to check access."),
        HttpStatusCode.TooManyRequests => new(429, "azure_rate_limited", "Azure reported a rate or quota limit. Nothing was retried."),
        HttpStatusCode.RequestTimeout or HttpStatusCode.GatewayTimeout => new(504, "azure_timeout", "Azure did not finish in time. Nothing was retried."),
        _ => new(503, "azure_unavailable", "Azure OpenAI could not complete the request. Ask the notebook operator to check the deployment, API mode and version.")
    };

    public ValueTask DisposeAsync() { http.Dispose(); return ValueTask.CompletedTask; }
}
