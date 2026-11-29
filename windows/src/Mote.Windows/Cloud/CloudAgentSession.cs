using Mote.Windows.Actions;
using Mote.Windows.Commands;
using Mote.Windows.Networking;
using Mote.Windows.Platform;
using Mote.Windows.Protocol;
using Mote.Windows.Storage;

namespace Mote.Windows.Cloud;

// Explicit, single-mode session composition. It never reads or writes the
// Self-host SettingsStore, RelayUrl or legacy credential. The production
// mode selector must ensure only one agent/session is live at a time.
internal sealed class CloudAgentSession : IAsyncDisposable
{
    private readonly CloudIdentityStore _store;
    private readonly CloudDeviceIdentity _identity;
    private int _wantsConnection;
    private readonly AppSettings _projection;
    private int _disposed;

    private CloudAgentSession(
        CloudOrigin origin,
        CloudIdentityStore store,
        CloudDeviceIdentity identity,
        IWorkstationLock workstation,
        string deviceName,
        bool wantsConnection,
        Func<CloudSocketPolicy, IMessageTransport>? transportFactory,
        IAsyncDelay? delay,
        ReconnectPolicy? reconnect,
        Func<long>? now)
    {
        _store = store;
        _identity = identity;
        _wantsConnection = wantsConnection ? 1 : 0;
        _projection = new AppSettings
        {
            DeviceId = identity.DeviceId,
            DeviceName = deviceName,
            RelayUrl = origin.Uri.AbsoluteUri,
        };
        var socket = new CloudSocketPolicy(origin, identity);
        var processor = new CommandProcessor(identity.DeviceId, new LockAction(workstation), now);
        Relay = new RelayClient(socket,
            () => transportFactory is null ? new WebSocketTransport(socket) : transportFactory(socket),
            () => _projection with { WantsConnection = Volatile.Read(ref _wantsConnection) != 0 },
            ReadCurrentCredential, command => ProcessIfCurrent(processor, command, now),
            reconnect, delay, now);
    }

    internal RelayClient Relay { get; }

    internal static CloudAgentSession? FromApproved(
        CloudOrigin origin, CloudIdentityStore store, IWorkstationLock workstation,
        string deviceName, bool wantsConnection,
        Func<CloudSocketPolicy, IMessageTransport>? transportFactory = null,
        IAsyncDelay? delay = null, ReconnectPolicy? reconnect = null, Func<long>? now = null)
    {
        var identity = store.Read();
        return identity is null ? null : new CloudAgentSession(
            origin, store, identity, workstation, deviceName, wantsConnection,
            transportFactory, delay, reconnect, now);
    }

    // Re-read the approved identity before each connection. A removed or
    // replaced item requires a new composition; never silently switch identity.
    private string? ReadCurrentCredential() => _store.Read() == _identity ? _identity.Credential : null;

    private CommandResultFrame ProcessIfCurrent(CommandProcessor processor, CommandFrame command, Func<long>? now)
    {
        if (Volatile.Read(ref _wantsConnection) == 0 || _store.Read() != _identity)
            return CommandResultFrame.Create(command.Id, CommandResultStatuses.Invalid,
                now?.Invoke() ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        return processor.Process(command);
    }

    internal Task StartAsync(CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        return Relay.StartAsync(cancellationToken);
    }

    internal Task ConnectAsync(CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        Volatile.Write(ref _wantsConnection, 1);
        return Relay.StartAsync(cancellationToken);
    }

    internal async Task DisconnectAsync(CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        Volatile.Write(ref _wantsConnection, 0);
        await Relay.StopAsync(intentional: true, cancellationToken).ConfigureAwait(false);
    }

    internal Task NoteNetworkAsync(NetworkAvailability availability) => Relay.NoteNetworkAsync(availability);
    internal Task NotePathChangedAsync() => Relay.NotePathChangedAsync();
    internal Task NotePowerAsync(PowerTransition transition) => Relay.NotePowerAsync(transition);

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        Volatile.Write(ref _wantsConnection, 0);
        await Relay.StopAsync(intentional: true).ConfigureAwait(false);
    }
}
