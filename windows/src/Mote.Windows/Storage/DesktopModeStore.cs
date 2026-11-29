using System.IO;
using System.Text.Json;

namespace Mote.Windows.Storage;

internal enum DesktopMode { SelfHost, Cloud, Blocked }
internal sealed record DesktopModePreferences(DesktopMode Mode, bool CloudWantsConnection);

/// Independent nonsecret preferences. Never read the legacy Relay URL as a
/// Cloud origin. A corrupt mode file blocks startup rather than falling back.
internal sealed class DesktopModeStore(string path)
{
    internal static string DefaultPath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Mote", "connection-mode.json");

    internal DesktopModePreferences Load(bool existingLegacy, bool cloudConfigured)
    {
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                root.EnumerateObject().Count() != 2 ||
                !root.TryGetProperty("mode", out var mode) ||
                mode.ValueKind != JsonValueKind.String ||
                !root.TryGetProperty("cloud_wants_connection", out var wants) ||
                wants.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                return Blocked();
            return mode.GetString() switch
            {
                "self_host" => new(DesktopMode.SelfHost, wants.GetBoolean()),
                "cloud" => new(DesktopMode.Cloud, wants.GetBoolean()),
                _ => Blocked(),
            };
        }
        catch (FileNotFoundException) { return Default(existingLegacy, cloudConfigured); }
        catch (DirectoryNotFoundException) { return Default(existingLegacy, cloudConfigured); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        { return Blocked(); }
    }

    private static DesktopModePreferences Default(bool existingLegacy, bool configured) =>
        new(existingLegacy || !configured ? DesktopMode.SelfHost : DesktopMode.Cloud, true);
    private static DesktopModePreferences Blocked() => new(DesktopMode.Blocked, false);

    internal void Save(DesktopModePreferences value)
    {
        if (value.Mode is not (DesktopMode.Cloud or DesktopMode.SelfHost))
            throw new InvalidOperationException("Select a valid connection mode.");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temp = path + ".tmp";
        File.WriteAllText(temp, JsonSerializer.Serialize(new
        {
            mode = value.Mode == DesktopMode.Cloud ? "cloud" : "self_host",
            cloud_wants_connection = value.CloudWantsConnection,
        }));
        File.Move(temp, path, overwrite: true);
    }
}
