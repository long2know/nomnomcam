using System.Text;
using Microsoft.Copilot;
using Microsoft.Copilot.Rpc;

#pragma warning disable MCPSDK001 // The pinned SDK's virtual filesystem prevents host-backed session persistence.

namespace NomNomCam.Api.Inference;

// The SDK's session filesystem is virtual; even transcript and approval writes never reach the host.
internal sealed class CopilotSessionFiles : SessionFsProvider
{
    internal const string Workspace = "/nomnomcam-copilot-workspace";
    internal const string State = "/nomnomcam-copilot-session";
    private const int MaxEntries = 64;
    private const int MaxTextChars = 2 * 1024 * 1024;
    private readonly Dictionary<string, string?> entries = new(StringComparer.Ordinal) { [Workspace] = null, [State] = null };
    private int textChars;

    protected override Task<string> ReadFileAsync(string path, CancellationToken cancellationToken) =>
        Access(cancellationToken, () => entries.TryGetValue(path, out var text) && text is not null ? text : throw Missing());

    protected override Task<bool> ExistsAsync(string path, CancellationToken cancellationToken) =>
        Access(cancellationToken, () => entries.ContainsKey(path));

    protected override Task<SessionFsStatResult> StatAsync(string path, CancellationToken cancellationToken) =>
        Access(cancellationToken, () => entries.TryGetValue(path, out var text) ? new SessionFsStatResult
        {
            IsDirectory = text is null, IsFile = text is not null, Size = text is null ? 0 : Encoding.UTF8.GetByteCount(text)
        } : throw Missing());

    protected override Task WriteFileAsync(string path, string content, int? mode, CancellationToken cancellationToken) =>
        Access(cancellationToken, () => Put(path, content, append: false));

    protected override Task AppendFileAsync(string path, string content, int? mode, CancellationToken cancellationToken) =>
        Access(cancellationToken, () => Put(path, content, append: true));

    protected override Task MakeDirectoryAsync(string path, bool recursive, int? mode, CancellationToken cancellationToken) =>
        Access(cancellationToken, () =>
        {
            if (path != Workspace)
                MakeDirectory(StatePath(path), recursive);
            return true;
        });

    protected override Task<IList<string>> ReadDirectoryAsync(string path, CancellationToken cancellationToken) =>
        Access<IList<string>>(cancellationToken, () => Children(path).Select(entry => entry.Key[(path.Length + 1)..]).ToArray());

    protected override Task<IList<SessionFsReaddirWithTypesEntry>> ReadDirectoryWithTypesAsync(string path, CancellationToken cancellationToken) =>
        Access<IList<SessionFsReaddirWithTypesEntry>>(cancellationToken, () => Children(path).Select(entry => new SessionFsReaddirWithTypesEntry
        {
            Name = entry.Key[(path.Length + 1)..],
            Type = entry.Value is null ? SessionFsReaddirWithTypesEntryType.Directory : SessionFsReaddirWithTypesEntryType.File
        }).ToArray());

    protected override Task RemoveAsync(string path, bool recursive, bool force, CancellationToken cancellationToken) =>
        Access(cancellationToken, () =>
        {
            StatePath(path);
            if (path == State || !entries.ContainsKey(path) && !force)
                throw Missing();
            var descendants = entries.Keys.Where(key => key.StartsWith(path + "/", StringComparison.Ordinal)).ToArray();
            if (!recursive && descendants.Length > 0)
                throw new IOException("Session directory is not empty.");
            foreach (var key in descendants.Append(path))
                Drop(key);
            return true;
        });

    protected override Task RenameAsync(string src, string dest, CancellationToken cancellationToken) =>
        Access(cancellationToken, () =>
        {
            if (!entries.TryGetValue(StatePath(src), out var text) || text is null)
                throw Missing();
            Put(dest, text, append: false);
            if (src != dest)
                Drop(src);
            return true;
        });

    private bool Put(string path, string content, bool append)
    {
        StatePath(path);
        if (entries.TryGetValue(path, out var previous) && previous is null)
            throw new IOException("Session path is not a file.");
        var oldLength = previous?.Length ?? 0;
        var size = textChars + (long)content.Length - (append ? 0 : oldLength);
        if (size > MaxTextChars)
            throw new IOException("Session storage limit reached.");
        MakeDirectory(path[..path.LastIndexOf('/')], recursive: true);
        CheckEntries(path);
        entries[path] = append ? previous + content : content;
        textChars = (int)size;
        return true;
    }

    private void Drop(string path)
    {
        if (entries.Remove(path, out var text))
            textChars -= text?.Length ?? 0;
    }

    private void MakeDirectory(string path, bool recursive)
    {
        if (entries.TryGetValue(path, out var entry))
        {
            if (entry is not null)
                throw new IOException("Session path is not a directory.");
            return;
        }
        var parent = path[..path.LastIndexOf('/')];
        if (recursive)
            MakeDirectory(parent, true);
        else if (!entries.TryGetValue(parent, out entry) || entry is not null)
            throw Missing();
        CheckEntries(path);
        entries.Add(path, null);
    }

    private IEnumerable<KeyValuePair<string, string?>> Children(string path)
    {
        if (!entries.TryGetValue(path, out var entry) || entry is not null)
            throw Missing();
        var prefix = path + "/";
        return entries.Where(pair => pair.Key.StartsWith(prefix, StringComparison.Ordinal) &&
            !pair.Key.AsSpan(prefix.Length).Contains('/'));
    }

    private void CheckEntries(string path)
    {
        if (entries.Count >= MaxEntries && !entries.ContainsKey(path))
            throw new IOException("Session storage limit reached.");
    }

    private static string StatePath(string path)
    {
        if (path == State || path.Length <= 512 && path.StartsWith(State + "/", StringComparison.Ordinal) &&
            path[(State.Length + 1)..].Split('/').All(part => part is not ("" or "." or "..") &&
                part.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.')))
            return path;
        throw Missing();
    }

    private Task<T> Access<T>(CancellationToken cancellation, Func<T> operation)
    {
        lock (entries)
        {
            cancellation.ThrowIfCancellationRequested();
            return Task.FromResult(operation());
        }
    }

    private static FileNotFoundException Missing() => new("No file is available in this session.");
}
