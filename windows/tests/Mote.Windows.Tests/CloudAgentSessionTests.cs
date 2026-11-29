using System.Text.Json;
using Mote.Windows.Cloud;
using Mote.Windows.Networking;
using Mote.Windows.Platform;
using Mote.Windows.Protocol;

namespace Mote.Windows.Tests;

public sealed class CloudAgentSessionTests
{
    private const string Device = "11111111-1111-4111-8111-111111111111";
    private static readonly string Proof = new('p', 43);
    private static readonly CloudOrigin Origin = new(new Uri("https://cloud.example.test/"));

    private static MemoryCredentialStore Approved() => new()
    {
        Value = JsonSerializer.Serialize(new { state = "approved", origin = Origin.Uri.AbsoluteUri,
            deviceId = Device, credential = Proof }),
    };

    private static CloudAgentSession Create(MemoryCredentialStore saved, FakeWorkstationLock workstation,
        ScriptedTransportFactory transports, ManualDelay delay, bool wants = true) =>
        CloudAgentSession.FromApproved(Origin, new CloudIdentityStore(Origin, saved), workstation, "PC", wants,
            _ => transports.Create(), delay, new ReconnectPolicy(() => 0), () => SessionHarness.Now)!;

    [Fact]
    public void MissingIdentityDoesNotCompose()
    {
        Assert.Null(CloudAgentSession.FromApproved(Origin, new CloudIdentityStore(Origin, new MemoryCredentialStore()),
            new FakeWorkstationLock(), "PC", true));
    }

    [Fact]
    public async Task CloudSessionUsesCloudIdentityAndExistingLockBoundary()
    {
        var saved = Approved();
        var workstation = new FakeWorkstationLock { Succeeds = true };
        var transports = new ScriptedTransportFactory();
        await using var session = Create(saved, workstation, transports, new ManualDelay());
        await session.StartAsync();
        var socket = Assert.Single(transports.Snapshot());
        Assert.Equal(Origin.DeviceSocket(Device), socket.ConnectedUri);
        using var auth = JsonDocument.Parse(Assert.Single(socket.Sent()));
        Assert.Equal(Device, auth.RootElement.GetProperty("device_id").GetString());
        SecretAssert.Equal(Proof, auth.RootElement.GetProperty("credential").GetString());
        await session.Relay.HandleIncomingAsync(session.Relay.Generation, TestFrames.Command("pre-auth", Device, "lock", SessionHarness.Now));
        Assert.Equal(0, workstation.Calls);
        socket.Enqueue("""{"type":"auth_result","version":1,"status":"ok"}""");
        await TestWait.Until(() => session.Relay.IsAuthenticated);
        socket.Enqueue(TestFrames.Command("cloud-lock", Device, "lock", SessionHarness.Now));
        await TestWait.Until(() => socket.Sent().Any(f => TestFrames.TypeOf(f) == "command_result"));
        Assert.Equal(1, workstation.Calls);
        Assert.Equal(CommandResultStatuses.Completed, socket.Sent().Select(TestFrames.ResultOf).OfType<CommandResultFrame>().Single().Status);
    }

    [Fact]
    public async Task SuspendResumeKeepsSameIdentityAndFencesOldGeneration()
    {
        var workstation = new FakeWorkstationLock();
        var transports = new ScriptedTransportFactory();
        await using var session = Create(Approved(), workstation, transports, new ManualDelay());
        await session.StartAsync();
        var first = Assert.Single(transports.Snapshot());
        first.Enqueue("""{"type":"auth_result","version":1,"status":"ok"}""");
        await TestWait.Until(() => session.Relay.IsAuthenticated);
        var old = session.Relay.Generation;
        await session.NotePowerAsync(PowerTransition.Suspend);
        Assert.True(first.IsClosed);
        await session.NotePowerAsync(PowerTransition.Resume);
        Assert.Equal(2, transports.Snapshot().Length);
        var second = transports.Snapshot()[1];
        Assert.Equal(first.ConnectedUri, second.ConnectedUri);
        second.Enqueue("""{"type":"auth_result","version":1,"status":"ok"}""");
        await TestWait.Until(() => session.Relay.IsAuthenticated);
        await session.Relay.HandleIncomingAsync(old, TestFrames.Command("stale", Device, "lock", SessionHarness.Now));
        Assert.Equal(0, workstation.Calls);
        await session.DisconnectAsync();
        await session.NotePowerAsync(PowerTransition.Suspend);
        await session.NotePowerAsync(PowerTransition.Resume);
        Assert.Equal(2, transports.Snapshot().Length);
    }

    [Fact]
    public async Task RemovedIdentityCannotExecuteOrReconnect()
    {
        var saved = Approved();
        var workstation = new FakeWorkstationLock();
        var transports = new ScriptedTransportFactory();
        await using var session = Create(saved, workstation, transports, new ManualDelay());
        await session.StartAsync();
        var socket = Assert.Single(transports.Snapshot());
        socket.Enqueue("""{"type":"auth_result","version":1,"status":"ok"}""");
        await TestWait.Until(() => session.Relay.IsAuthenticated);
        saved.Delete();
        socket.Enqueue(TestFrames.Command("removed", Device, "lock", SessionHarness.Now));
        await TestWait.Until(() => socket.Sent().Any(f => TestFrames.TypeOf(f) == "command_result"));
        Assert.Equal(0, workstation.Calls);
        await session.NoteNetworkAsync(NetworkAvailability.Unavailable);
        await session.NoteNetworkAsync(NetworkAvailability.Available);
        Assert.Single(transports.Snapshot());
        Assert.False(session.Relay.IsAuthenticated);
    }

    [Fact]
    public async Task RejectedUpgradeDoesNotAutomaticallyReconnect()
    {
        var delay = new ManualDelay();
        var saved = Approved();
        var attempts = 0;
        await using var session = CloudAgentSession.FromApproved(Origin, new CloudIdentityStore(Origin, saved),
            new FakeWorkstationLock(), "PC", true, _ => { attempts++; return new RejectUpgrade(); }, delay)!;
        await session.StartAsync();
        Assert.Equal(ConnectionPhase.Error, session.Relay.Phase);
        Assert.Equal(RelayCloseReason.InvalidCredentials, session.Relay.LastError);
        await session.NoteNetworkAsync(NetworkAvailability.Unavailable);
        await session.NoteNetworkAsync(NetworkAvailability.Available);
        Assert.Equal(1, attempts);
        Assert.False(delay.IsPending(TimeSpan.FromSeconds(1)));
        Assert.NotNull(saved.Value);
    }

    private sealed class RejectUpgrade : IMessageTransport
    {
        public Task ConnectAsync(Uri uri, CancellationToken cancellationToken) => throw new TransportException(
            TransportFailure.Closed, "Rejected.", RelayCloseReason.InvalidCredentials);
        public Task SendAsync(ReadOnlyMemory<byte> payload, CancellationToken cancellationToken) => throw new InvalidOperationException();
        public Task<byte[]> ReceiveAsync(CancellationToken cancellationToken) => throw new InvalidOperationException();
        public Task CloseAsync(string? reason, CancellationToken cancellationToken) => Task.CompletedTask;
    }
}
