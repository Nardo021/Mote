using Mote.Windows.Actions;
using Mote.Windows.Cloud;
using Mote.Windows.Agent;
using Mote.Windows.Networking;
using Mote.Windows.Platform;
using Mote.Windows.Security;
using Mote.Windows.Storage;

namespace Mote.Windows;

public sealed class AgentHost
{
    private AgentCoordinator? _agent;
    private DesktopModeStore? _modeStore;
    private DesktopModePreferences _preferences = new(DesktopMode.SelfHost, true);
    private CloudAgentSession? _cloud;
    private INetworkMonitor? _cloudNetwork;
    private IPowerMonitor? _cloudPower;
    private readonly SemaphoreSlim _lifecycle = new(1, 1);
    private bool _started;
    private bool _shutdown;
    private bool _cloudConfigured;
    private bool _cloudSetupFailed;
    private Func<bool, CloudAgentSession?>? _cloudFactory;
    private CloudPairingCoordinator? _cloudPairing;
    private CloudIdentityStore? _cloudIdentity;
    private IDisposable? _cloudPairingResource;
    private bool _cloudMonitorsAttached;
    public AgentHost()
        : this(
            new SettingsStore(),
            new WindowsCredentialStore(),
            new Win32WorkstationLock(),
            transportFactory: null,
            pairingApi: null,
            network: new NetworkMonitor(),
            power: new PowerMonitor())
    {
    }

    public AgentHost(
        SettingsStore settings,
        ICredentialStore credentials,
        IWorkstationLock workstationLock,
        Func<IMessageTransport>? transportFactory = null,
        IPairingApi? pairingApi = null,
        INetworkMonitor? network = null,
        IPowerMonitor? power = null)
    {
        _agent = new AgentCoordinator(
            settings,
            credentials,
            workstationLock,
            transportFactory,
            pairingApi,
            network: network,
            power: power);
    }

    // Explicit Cloud composition entry point for the future mode selector.
    // The caller must stop the legacy agent before starting this session.
    // No production origin or default Cloud mode is selected in this change.
    internal static CloudAgentSession? CreateCloudSession(
        CloudOrigin origin,
        CloudIdentityStore identityStore,
        IWorkstationLock workstationLock,
        string deviceName,
        bool wantsConnection)
        => CloudAgentSession.FromApproved(origin, identityStore, workstationLock, deviceName, wantsConnection);

    private AgentHost(bool modeAware) { _ = modeAware; }

    // Mode is immutable for the life of a process. Switching is explicit and
    // applied only after quitting/reopening Mote, under the single-instance
    // boundary. Never run both factories, even when Cloud is unavailable.
    internal static AgentHost CreateDesktop(
        DesktopModeStore modes, bool existingLegacy, CloudOrigin? trustedOrigin,
        Func<AgentCoordinator> legacyFactory,
        Func<bool, CloudAgentSession?> cloudFactory,
        INetworkMonitor? cloudNetwork = null, IPowerMonitor? cloudPower = null,
        Func<INetworkMonitor>? cloudNetworkFactory = null, Func<IPowerMonitor>? cloudPowerFactory = null,
        Func<(CloudIdentityStore Store, CloudPairingCoordinator Coordinator, IDisposable Resource)>? pairingFactory = null)
    {
        var selected = modes.Load(existingLegacy, trustedOrigin is not null);
        var host = new AgentHost(modeAware: true)
        {
            _modeStore = modes,
            _preferences = selected,
            ActiveMode = selected.Mode,
            _cloudConfigured = trustedOrigin is not null,
        };
        if (selected.Mode == DesktopMode.SelfHost)
            host._agent = legacyFactory();
        else if (selected.Mode == DesktopMode.Cloud && trustedOrigin is not null)
        {
            host._cloudNetwork = cloudNetwork ?? cloudNetworkFactory?.Invoke();
            host._cloudPower = cloudPower ?? cloudPowerFactory?.Invoke();
            host._cloudFactory = cloudFactory;
            try
            {
                host._cloud = cloudFactory(selected.CloudWantsConnection);
                if (pairingFactory is not null)
                {
                    var pairing = pairingFactory();
                    host._cloudIdentity = pairing.Store;
                    host._cloudPairing = pairing.Coordinator;
                    host._cloudPairingResource = pairing.Resource;
                }
            }
            catch (Exception error) when (error is CredentialStoreException or CloudPairingException)
            { host._cloudSetupFailed = true; }
        }
        return host;
    }

    public AgentCoordinator Agent => _agent ?? throw new InvalidOperationException("Self-host is not active.");
    internal DesktopMode ActiveMode { get; private set; } = DesktopMode.SelfHost;
    internal DesktopMode NextMode => _preferences.Mode;
    internal bool ModeAware => _modeStore is not null;
    internal bool CloudConfigured => _cloudConfigured;
    internal bool CloudHasIdentity => _cloud is not null;
    internal bool CloudWantsConnection => _preferences.CloudWantsConnection;
    internal bool CloudSetupFailed => _cloudSetupFailed;
    internal bool CanCloudPair => ActiveMode == DesktopMode.Cloud && !_cloudSetupFailed && _cloud is null && _cloudPairing is not null;
    internal ConnectionPhase Phase => _agent?.Relay.Phase ?? _cloud?.Relay.Phase ??
        (ActiveMode == DesktopMode.Blocked || _cloudSetupFailed ? ConnectionPhase.Error : ConnectionPhase.NotConfigured);
    internal string? LastError => _agent?.Relay.LastError ?? _cloud?.Relay.LastError;

    internal void SelectNextMode(DesktopMode mode)
    {
        if (_modeStore is null || _shutdown || (mode == DesktopMode.Cloud && !_cloudConfigured))
            throw new InvalidOperationException("This mode is unavailable.");
        var next = _preferences with { Mode = mode };
        _modeStore.Save(next);
        _preferences = next;
    }

    public async Task StartAsync(CancellationToken cancellationToken = default)
    {
        await _lifecycle.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_started || _shutdown) return;
            _started = true;
            if (_agent is not null)
                await _agent.StartAsync(cancellationToken).ConfigureAwait(false);
            else if (ActiveMode == DesktopMode.Cloud)
            {
                AttachCloudMonitors();
                await StartCloudIfPresentAsync(cancellationToken).ConfigureAwait(false);
            }
        }
        finally { _lifecycle.Release(); }
    }

    private PowerTransition? _lastPower;

    private void AttachCloudMonitors()
    {
        if (_cloudMonitorsAttached) return;
        _cloudMonitorsAttached = true;
        if (_cloudNetwork is not null)
        {
            _cloudNetwork.AvailabilityChanged += OnNetwork;
            _cloudNetwork.PathChanged += OnPath;
        }
        if (_cloudPower is not null) _cloudPower.Transitioned += OnPower;
    }

    private async Task StartCloudIfPresentAsync(CancellationToken token)
    {
        if (_cloud is null || _cloudSetupFailed) return;
        if (_cloudNetwork is not null)
            await _cloud.NoteNetworkAsync(_cloudNetwork.Availability).ConfigureAwait(false);
        if (_lastPower == PowerTransition.Suspend)
            await _cloud.NotePowerAsync(PowerTransition.Suspend).ConfigureAwait(false);
        if (_preferences.CloudWantsConnection)
            await _cloud.StartAsync(token).ConfigureAwait(false);
    }

    // Every operation is serialized with startup/shutdown. A persisted pending
    // ticket must be resumed or cancelled; never replace it with a new QR.
    internal async Task<CloudPairingDisplay?> BeginOrResumeCloudPairingAsync(string deviceName, string? pairingStart)
    {
        await _lifecycle.WaitAsync().ConfigureAwait(false);
        try
        {
            RequireCloudPairing();
            var submitted = string.IsNullOrWhiteSpace(pairingStart) ? null : pairingStart.Trim();
            if (_cloudIdentity!.Read() is not null)
            {
                if (submitted is not null)
                    throw new CloudPairingException("This computer is already paired. The new code was not submitted.");
                await AdoptApprovedCloudIdentityAsync().ConfigureAwait(false);
                return null;
            }
            if (_cloudIdentity.ReadPending() is not null)
            {
                if (submitted is not null)
                    throw new CloudPairingException("An existing pairing attempt is still active. The new code was not submitted.");
                var display = await _cloudPairing!.ResumeDisplayAsync().ConfigureAwait(false);
                await AdoptApprovedCloudIdentityAsync().ConfigureAwait(false);
                return display;
            }
            if (submitted is null)
                throw new CloudPairingException("Enter the one-time pairing code from your iPhone.");
            return await _cloudPairing!.BeginAsync(deviceName, submitted).ConfigureAwait(false);
        }
        finally { _lifecycle.Release(); }
    }

    internal async Task<CloudPairingStatus> ResolveCloudPairingAsync(bool cancel)
    {
        await _lifecycle.WaitAsync().ConfigureAwait(false);
        try
        {
            RequireCloudPairing();
            var status = cancel
                ? await _cloudPairing!.CancelAsync().ConfigureAwait(false)
                : await _cloudPairing!.PollAsync().ConfigureAwait(false);
            await AdoptApprovedCloudIdentityAsync().ConfigureAwait(false);
            return status;
        }
        finally { _lifecycle.Release(); }
    }

    private void RequireCloudPairing()
    {
        if (_shutdown || !_started || !CanCloudPair || _cloudIdentity is null || _cloudFactory is null)
            throw new InvalidOperationException("Cloud pairing unavailable.");
    }

    private async Task AdoptApprovedCloudIdentityAsync()
    {
        if (_cloud is not null || _cloudIdentity!.Read() is null) return;
        _cloud = _cloudFactory!(_preferences.CloudWantsConnection)
            ?? throw new CloudPairingException("Approved identity could not be loaded.");
        await StartCloudIfPresentAsync(CancellationToken.None).ConfigureAwait(false);
    }

    internal async Task SetCloudConnectionAsync(bool enabled)
    {
        await _lifecycle.WaitAsync().ConfigureAwait(false);
        try
        {
            if (_shutdown || _cloud is null || _modeStore is null || ActiveMode != DesktopMode.Cloud)
                throw new InvalidOperationException("Cloud connection unavailable.");
            var next = _preferences with { CloudWantsConnection = enabled };
            // Persist before enabling; pause even if persisting a disconnect fails.
            if (!enabled)
            {
                await _cloud.DisconnectAsync().ConfigureAwait(false);
                // Reflect the actual paused state even when the disk write fails.
                _preferences = next;
            }
            _modeStore.Save(next);
            _preferences = next;
            if (enabled) await _cloud.ConnectAsync().ConfigureAwait(false);
        }
        finally { _lifecycle.Release(); }
    }

    public async Task ShutdownAsync(CancellationToken cancellationToken = default)
    {
        await _lifecycle.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_shutdown) return;
            _shutdown = true;
            if (_cloudNetwork is not null)
            {
                _cloudNetwork.AvailabilityChanged -= OnNetwork;
                _cloudNetwork.PathChanged -= OnPath;
            }
            if (_cloudPower is not null) _cloudPower.Transitioned -= OnPower;
            try
            {
                if (_cloud is not null) await _cloud.DisposeAsync().ConfigureAwait(false);
                if (_agent is not null) await _agent.ShutdownAsync(CancellationToken.None).ConfigureAwait(false);
            }
            finally
            {
                _cloudPairingResource?.Dispose();
                _cloudNetwork?.Dispose();
                _cloudPower?.Dispose();
            }
        }
        finally { _lifecycle.Release(); }
    }

    private void OnNetwork(object? sender, NetworkAvailability availability) =>
        _ = ForwardAsync(session => session.NoteNetworkAsync(availability));
    private void OnPath(object? sender, EventArgs args) => _ = ForwardAsync(session => session.NotePathChangedAsync());
    private void OnPower(object? sender, PowerTransition transition) =>
        _ = ForwardPowerAsync(transition);

    private async Task ForwardPowerAsync(PowerTransition transition)
    {
        await _lifecycle.WaitAsync().ConfigureAwait(false);
        try
        {
            if (_shutdown || !_started) return;
            _lastPower = transition;
            if (_cloud is not null) await _cloud.NotePowerAsync(transition).ConfigureAwait(false);
        }
        catch (Exception) { AgentLog.Info("Cloud power update failed"); }
        finally { _lifecycle.Release(); }
    }

    private async Task ForwardAsync(Func<CloudAgentSession, Task> action)
    {
        await _lifecycle.WaitAsync().ConfigureAwait(false);
        try
        {
            if (!_shutdown && _started && _cloud is not null)
                await action(_cloud).ConfigureAwait(false);
        }
        catch (Exception) { AgentLog.Info("Cloud lifecycle update failed"); }
        finally { _lifecycle.Release(); }
    }
}
