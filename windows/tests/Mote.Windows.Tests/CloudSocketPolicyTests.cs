using System.Net.WebSockets;
using System.Text;
using Mote.Windows.Cloud;
using Mote.Windows.Networking;
using Mote.Windows.Protocol;

namespace Mote.Windows.Tests;

public sealed class CloudSocketPolicyTests
{
    private const string Id = "11111111-1111-4111-8111-111111111111";
    private static readonly string Proof = new('a', 43);
    private static CloudSocketPolicy Policy() => new(
        new CloudOrigin(new Uri("https://cloud.example.test/")), new CloudDeviceIdentity(Id, Proof));

    [Fact]
    public async Task SocketRefusesOtherDestinationsBeforeNetwork()
    {
        await using var transport = new WebSocketTransport(Policy());
        await Assert.ThrowsAsync<CloudPairingException>(() => transport.ConnectAsync(
            new Uri("wss://other.example.test/cloud/v1/ws/device/" + Id), default));
    }

    [Fact]
    public void UpgradeAndFirstFrameUseIdenticalProof()
    {
        var policy = Policy();
        policy.RequireUri(policy.DeviceUri);
        Assert.True(policy.Authorization == "Bearer " + Proof);
        Assert.Empty(policy.DeviceUri.Query);
        Assert.False(policy.DeviceUri.AbsoluteUri.Contains(Proof, StringComparison.Ordinal));
        policy.RequireFirstFrame(Encoding.UTF8.GetBytes(ProtocolCodec.Encode(AuthFrame.ForWindows(Id, Proof, "2.0.0"))));
        Assert.Throws<CloudPairingException>(() => policy.RequireFirstFrame(
            Encoding.UTF8.GetBytes(ProtocolCodec.Encode(AuthFrame.ForWindows(Id, new string('b', 43), "2.0.0")))));
        Assert.Throws<CloudPairingException>(() => policy.RequireFirstFrame(Encoding.UTF8.GetBytes("{}")));
    }

    [Theory]
    [InlineData(4401, RelayCloseReason.InvalidCredentials)]
    [InlineData(4409, RelayCloseReason.Superseded)]
    [InlineData(4408, RelayCloseReason.AuthTimeout)]
    public void CloseReasonUsesCodeRatherThanPeerSuppliedText(int code, string expected) =>
        Assert.Equal(expected, CloudSocketPolicy.CloseReason((WebSocketCloseStatus)code));
}
