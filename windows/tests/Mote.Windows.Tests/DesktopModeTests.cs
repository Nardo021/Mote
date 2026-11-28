using System.IO;
using Mote.Windows.Cloud;
using Mote.Windows.Storage;
using Mote.Windows.Networking;

namespace Mote.Windows.Tests;

public sealed class DesktopModeTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("mote-mode").FullName;
    private string PathName => Path.Combine(_dir, "connection-mode.json");
    private DesktopModeStore Store => new(PathName);

    [Theory]
    [InlineData(true, true, "SelfHost")]
    [InlineData(false, true, "Cloud")]
    [InlineData(false, false, "SelfHost")]
    public void FreshAndExistingDefaults(bool existing, bool configured, string expected) =>
        Assert.Equal(expected, Store.Load(existing, configured).Mode.ToString());

    [Fact]
    public void ExplicitCloudDoesNotFallBackWhenOriginUnavailable()
    {
        Store.Save(new(DesktopMode.Cloud, false));
        var loaded = Store.Load(true, false);
        Assert.Equal(DesktopMode.Cloud, loaded.Mode);
        Assert.False(loaded.CloudWantsConnection);
        Assert.DoesNotContain("credential", File.ReadAllText(PathName), StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void CorruptModeBlocksWithoutOverwriting()
    {
        File.WriteAllText(PathName, "{");
        Assert.Equal(DesktopMode.Blocked, Store.Load(true, true).Mode);
        Assert.Equal("{", File.ReadAllText(PathName));
    }

    [Fact]
    public async Task CloudUnavailableDoesNotCreateLegacyAgentAndSwitchRequiresRestart()
    {
        Store.Save(new(DesktopMode.Cloud, false));
        var host = AgentHost.CreateDesktop(Store, true, null,
            () => throw new InvalidOperationException("Unexpected legacy factory"),
            _ => throw new InvalidOperationException("Unexpected Cloud factory"));
        await host.StartAsync();
        Assert.Equal(DesktopMode.Cloud, host.ActiveMode);
        Assert.Equal(ConnectionPhase.NotConfigured, host.Phase);
        Assert.False(host.CloudConfigured);
        host.SelectNextMode(DesktopMode.SelfHost);
        Assert.Equal(DesktopMode.Cloud, host.ActiveMode);
        Assert.Equal(DesktopMode.SelfHost, Store.Load(true, false).Mode);
        await host.ShutdownAsync();
    }

    [Fact]
    public async Task CorruptModeRunsNeitherFactory()
    {
        File.WriteAllText(PathName, "{");
        var host = AgentHost.CreateDesktop(Store, true, new CloudOrigin(new Uri("https://example.test/")),
            () => throw new InvalidOperationException("Unexpected legacy factory"),
            _ => throw new InvalidOperationException("Unexpected Cloud factory"));
        await host.StartAsync();
        Assert.Equal(DesktopMode.Blocked, host.ActiveMode);
        Assert.Equal(ConnectionPhase.Error, host.Phase);
        await host.ShutdownAsync();
    }

    public void Dispose() => Directory.Delete(_dir, recursive: true);
}
