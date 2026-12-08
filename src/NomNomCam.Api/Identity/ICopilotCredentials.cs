namespace NomNomCam.Api.Identity;

internal interface ICopilotCredentials
{
    // Returns this live owner's opaque GitHub App device access token, not a host or caller-supplied credential.
    Task<string> RequireAccessTokenAsync(string owner, CancellationToken cancellationToken);
}
