namespace NomNomCam.Api.Identity;

internal interface ICopilotCredentials
{
    Task<string> RequireAccessTokenAsync(string owner, CancellationToken cancellationToken);
}
