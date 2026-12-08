namespace NomNomCam.Api.Identity;

internal sealed class PersonalCopilotGrant(string token, Func<CancellationToken, Task> requireCurrent)
{
    internal string Token { get; } = token;
    internal Func<CancellationToken, Task> RequireCurrent { get; } = requireCurrent;
}

internal interface ICopilotCredentials
{
    // Returns this live owner's opaque GitHub App device access token, not a host or caller-supplied credential.
    Task<PersonalCopilotGrant> RequireGrantAsync(string owner, CancellationToken cancellationToken);
}
