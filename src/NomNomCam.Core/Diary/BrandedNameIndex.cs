using System.IO.Compression;
using System.Text;

namespace NomNomCam.Core.Diary;

internal static class BrandedNameIndex
{
    private static readonly Lazy<Dictionary<string, int[]>> Postings = new(Read);

    internal static IEnumerable<int> Candidates(string[] terms)
    {
        if (terms.Length == 0) yield break;
        var lists = terms.Select(term => FoodWords.Forms(term)
                .Select(form => Postings.Value.GetValueOrDefault(form)).OfType<int[]>().ToArray())
            .OrderBy(group => group.Sum(list => list.Length)).ToArray();
        var inspected = 0;
        var found = new HashSet<int>();
        foreach (var list in lists[0])
        foreach (var offset in list)
        {
            if (++inspected > 8192) yield break;
            if (lists.Skip(1).All(group => group.Any(posting => Array.BinarySearch(posting, offset) >= 0)) &&
                found.Add(offset))
            {
                yield return offset;
                if (found.Count >= 128) yield break;
            }
        }
    }

    private static Dictionary<string, int[]> Read()
    {
        using var stream = BrandedFoodCatalog.Resource("branded-names-2026-10-29.bin.gz");
        using var reader = new BinaryReader(new BufferedStream(new GZipStream(stream, CompressionMode.Decompress)));
        var count = reader.ReadInt32();
        var postings = new Dictionary<string, int[]>(count, StringComparer.Ordinal);
        for (var i = 0; i < count; i++)
        {
            var key = Encoding.UTF8.GetString(reader.ReadBytes(reader.ReadUInt16()));
            var offsets = new int[reader.ReadInt32()];
            var previous = 0;
            for (var j = 0; j < offsets.Length; j++) offsets[j] = previous += reader.ReadInt32();
            postings.Add(key, offsets);
        }
        return postings;
    }
}
