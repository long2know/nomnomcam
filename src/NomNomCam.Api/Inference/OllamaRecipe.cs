namespace NomNomCam.Api.Inference;

internal interface IRecipeInference : ILocalInference
{
    Task<string> ReadRecipePhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, CancellationToken cancellation);
    Task<string> ReadRecipeText(OllamaProfile profile, string text, CancellationToken cancellation);
}

internal sealed partial class OllamaAdapter
{
    public Task<string> ReadRecipePhoto(OllamaProfile profile, ReadOnlyMemory<byte> image, CancellationToken cancellation) =>
        Chat(profile, InferenceRoute.ReadRecipePhoto, prompts.ReadRecipePhoto(image), cancellation);

    public Task<string> ReadRecipeText(OllamaProfile profile, string text, CancellationToken cancellation) =>
        Chat(profile, InferenceRoute.ReadRecipeText, prompts.ReadRecipeText(text), cancellation);
}
