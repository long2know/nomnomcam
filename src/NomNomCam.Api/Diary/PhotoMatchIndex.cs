using System.Buffers.Binary;
using Microsoft.EntityFrameworkCore;
using NomNomCam.Api.Inference;

namespace NomNomCam.Api.Diary;

internal sealed record SavedPhotoEmbedding(string Version, byte[] Vector);
internal sealed record KeptMealPhoto(byte[] Jpeg, SavedPhotoEmbedding? Embedding);
internal sealed record PhotoMatchCandidate(string MealId, string Title, DateOnly DiaryDate);

internal sealed class PhotoMatchIndex(DiaryDbContext db, IPhotoEncoder encoder)
{
    internal const int MaxCandidates = 3;
    internal const double MinimumCosine = 0.83;
    private const int MaxRankedPhotos = 1000;
    private const double NormTolerance = 0.002;

    internal async Task<KeptMealPhoto> PrepareKeptPhotoAsync(byte[] jpeg, CancellationToken ct)
    {
        var features = await encoder.TryEmbedAsync(jpeg, ct);
        if (!IsUnitVector(features))
            return new(jpeg, null);

        var vector = new byte[features!.Length * sizeof(float)];
        for (var i = 0; i < features.Length; i++)
            BinaryPrimitives.WriteSingleLittleEndian(vector.AsSpan(i * sizeof(float)), features[i]);
        return new(jpeg, new(encoder.Version, vector));
    }

    internal async Task<PhotoMatchCandidate[]> FindAsync(string owner, byte[] jpeg, CancellationToken ct)
    {
        var features = await encoder.TryEmbedAsync(jpeg, ct);
        if (!IsUnitVector(features))
            throw new DiaryFailure(503, "photo_matches_unavailable",
                "Local photo matching is unavailable. You can still analyze as new or log manually.");

        var version = encoder.Version;
        var recent = (from embedding in db.MealPhotoEmbeddings.AsNoTracking()
                      where embedding.OwnerId == owner && embedding.ModelVersion == version
                      join meal in db.Meals.AsNoTracking() on new { embedding.OwnerId, Id = embedding.MealId }
                          equals new { meal.OwnerId, meal.Id }
                      orderby meal.EatenAtUtcTicks descending, meal.Id descending
                      select new { meal.Id, meal.Title, meal.DiaryDate, embedding.Vector }).Take(MaxRankedPhotos);

        var ranked = new List<(double Score, PhotoMatchCandidate Candidate)>();
        await foreach (var row in recent.AsAsyncEnumerable().WithCancellation(ct))
        {
            if (TryCosine(features!, row.Vector, out var score) && score >= MinimumCosine)
                ranked.Add((score, new(row.Id, row.Title, row.DiaryDate)));
        }

        return ranked.OrderByDescending(row => row.Score).Take(MaxCandidates).Select(row => row.Candidate).ToArray();
    }

    private static bool IsUnitVector(float[]? vector) => vector is { Length: DinoPhotoEncoder.Dimensions } &&
        Math.Abs(vector.Sum(value => (double)value * value) - 1) <= NormTolerance;

    private static bool TryCosine(ReadOnlySpan<float> query, ReadOnlySpan<byte> vector, out double cosine)
    {
        cosine = 0;
        if (vector.Length != query.Length * sizeof(float))
            return false;
        double squaredNorm = 0;
        for (var i = 0; i < query.Length; i++)
        {
            var value = BinaryPrimitives.ReadSingleLittleEndian(vector[(i * sizeof(float))..]);
            squaredNorm += (double)value * value;
            cosine += (double)query[i] * value;
        }
        if (!(Math.Abs(squaredNorm - 1) <= NormTolerance))
            return false;
        cosine /= Math.Sqrt(squaredNorm);
        return true;
    }
}
