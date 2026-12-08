using Microsoft.Copilot;

namespace NomNomCam.Api.Inference;

internal static class CopilotRuntimeProbe
{
    internal static async Task<int> RunAsync()
    {
        try
        {
            CopilotSdk.RequireIsolationPaths();
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await using var client = new CopilotClient(CopilotSdk.ClientOptions(null, null));
            await client.StartAsync(timeout.Token);
            var status = await client.GetStatusAsync(timeout.Token);
            _ = await client.PingAsync(cancellationToken: timeout.Token);
            if (status.Version == CopilotSdk.RuntimeVersion)
            {
                Console.WriteLine($"Copilot SDK in-process runtime {CopilotSdk.RuntimeVersion} is available.");
                return 0;
            }
        }
        catch (Exception)
        {
            // This probe must not emit SDK internals, even on a broken image.
        }
        Console.Error.WriteLine("The pinned GitHub Copilot in-process runtime did not start.");
        return 1;
    }
}
