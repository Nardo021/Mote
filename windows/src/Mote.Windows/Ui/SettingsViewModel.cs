using System.ComponentModel;
using System.Windows.Media.Imaging;
using Mote.Windows.Cloud;
using System.Runtime.CompilerServices;
using Mote.Windows.Agent;
using Mote.Windows.Networking;
using Mote.Windows.Platform;
using Mote.Windows.Security;
using Mote.Windows.Storage;

namespace Mote.Windows.Ui;

public sealed class SettingsViewModel : INotifyPropertyChanged
{
    private readonly AgentCoordinator? _agent;
    private readonly AgentHost? _host;
    private AgentCoordinator Legacy => _agent ?? throw new InvalidOperationException("Self-host is not active.");
    private readonly SettingsStore _settings;
    private readonly IStartupService _startup;
    private bool _busy;
    private bool _wantsConnection;
    private bool _hasCredential;
    private bool _launchAtLogin;
    private bool _settingsRecovered;
    private bool _showCredentialReplacement;
    private bool _showDisabledHelp;
    private bool _showCompatibilityHelp;
    private bool _showPair;
    private bool _pairingActive;
    private bool _nameEditable = true;
    private string _headline = "";
    private string _detail = "";
    private string _pairingMessage = "";
    private string _notice = "";
    private string _relayUrl = "";
    private string _deviceName = "";
    private string _deviceId = "";
    private string _pairedLabel = "Not paired";
    private string _connectionButton = "Connect";
    private string _heartbeat = "—";
    private string _settingsWarning = "";
    private string _launchNote = "";

    public SettingsViewModel(
        AgentCoordinator agent,
        SettingsStore settings,
        IStartupService startup,
        bool launchAtLoginAvailable,
        string version)
    {
        _agent = agent;
        _settings = settings;
        _startup = startup;
        LaunchAtLoginAvailable = launchAtLoginAvailable;
        Version = version;
        LaunchNote = launchAtLoginAvailable
            ? ""
            : "Launch at login is unavailable while Mote is running under the dotnet host.";
    }

    internal SettingsViewModel(AgentHost host, SettingsStore settings, IStartupService startup,
        bool launchAtLoginAvailable, string version)
    {
        _host = host;
        _agent = host.ActiveMode == DesktopMode.SelfHost ? host.Agent : null;
        _settings = settings;
        _startup = startup;
        LaunchAtLoginAvailable = launchAtLoginAvailable;
        Version = version;
        LaunchNote = launchAtLoginAvailable ? "" :
            "Launch at login is unavailable while Mote is running under the dotnet host.";
    }

    public bool ShowMode => _host?.ModeAware == true;
    public bool IsSelfHost => _host is null || _host.ActiveMode == DesktopMode.SelfHost;
    public bool ShowCloudPanel => !IsSelfHost;
    public bool CanSelectCloud => _host?.CloudConfigured == true;
    public bool CanCloudConnect => _host?.CloudHasIdentity == true;
    public bool CanCloudPair => _host?.CanCloudPair == true && !IsBusy;
    private CloudPairingDisplay? _cloudDisplay;
    private BitmapSource? _cloudQr;
    private string _cloudPairingMessage = "";
    private bool _cloudPairingVisible;
    public BitmapSource? CloudQr
    {
        get => _cloudQr;
        private set { Set(ref _cloudQr, value); PropertyChanged?.Invoke(this, new(nameof(ShowCloudQr))); }
    }
    public bool ShowCloudQr => CloudQr is not null;
    public string CloudVerificationCode => _cloudDisplay?.VerificationCode ?? "";
    public string CloudPairingMessage { get => _cloudPairingMessage; private set => Set(ref _cloudPairingMessage, value); }
    private string _pairingStartText = "";
    public string PairingStartText { get => _pairingStartText; set => Set(ref _pairingStartText, value); }

    private void UpdateCloudDisplay(CloudPairingDisplay? display)
    {
        _cloudDisplay = display;
        CloudQr = display is null ? null : CloudQrRenderer.Render(display);
        PropertyChanged?.Invoke(this, new(nameof(CloudVerificationCode)));
    }

    private void NotifyCloudControls()
    {
        PropertyChanged?.Invoke(this, new(nameof(CanCloudPair)));
        PropertyChanged?.Invoke(this, new(nameof(CanCloudConnect)));
    }

    internal void SetCloudPairingVisible(bool visible)
    {
        _cloudPairingVisible = visible;
        if (!visible) UpdateCloudDisplay(null);
    }

    public async Task BeginCloudPairingAsync()
    {
        if (!_cloudPairingVisible || !CanCloudPair) return;
        var submitted = PairingStartText.Trim();
        PairingStartText = "";
        IsBusy = true;
        try
        {
            var name = Environment.MachineName.Trim();
            if (name.Length == 0) name = "Windows";
            var display = await _host!.BeginOrResumeCloudPairingAsync(name, submitted.Length == 0 ? null : submitted);
            UpdateCloudDisplay(_cloudPairingVisible ? display : null);
            CloudPairingMessage = _host.CloudHasIdentity ? "Paired." :
                display is null ? "No active QR. Start again or check pairing status." :
                "Scan this QR with Mote on your iPhone and compare the six-digit code.";
        }
        catch (CloudPairingException error)
        {
            if (!error.Message.Contains("was not submitted", StringComparison.Ordinal))
                UpdateCloudDisplay(null);
            CloudPairingMessage = error.Message;
        }
        catch (Exception)
        {
            UpdateCloudDisplay(null);
            CloudPairingMessage = "Pairing status uncertain. Resume or cancel the saved attempt.";
        }
        finally { IsBusy = false; NotifyCloudControls(); ProjectLiveState(); }
    }

    internal async Task PollCloudPairingAsync()
    {
        if (!_cloudPairingVisible || IsBusy || _cloudDisplay is null || !CanCloudPair) return;
        if (_cloudDisplay.ExpiresAtMs <= DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
        {
            UpdateCloudDisplay(null);
            CloudPairingMessage = "QR expired locally. Checking server status.";
        }
        await ResolveCloudPairingAsync(false);
    }

    public Task CancelCloudPairingAsync() => ResolveCloudPairingAsync(true);

    private async Task ResolveCloudPairingAsync(bool cancel)
    {
        if (!CanCloudPair) return;
        IsBusy = true;
        try
        {
            var status = await _host!.ResolveCloudPairingAsync(cancel);
            if (status != CloudPairingStatus.Pending) UpdateCloudDisplay(null);
            CloudPairingMessage = status switch
            {
                CloudPairingStatus.Approved => cancel ? "Approved before cancellation. Device remains paired." : "Paired.",
                CloudPairingStatus.Rejected => cancel ? "Pairing cancelled." : "Pairing rejected.",
                CloudPairingStatus.Expired => "Pairing expired.",
                _ => "Waiting for approval.",
            };
        }
        catch (Exception)
        {
            UpdateCloudDisplay(null);
            CloudPairingMessage = "Pairing status uncertain. Resume or cancel the saved attempt.";
        }
        finally { IsBusy = false; NotifyCloudControls(); ProjectLiveState(); }
    }
    public string ActiveModeText => _host?.ActiveMode switch
    {
        DesktopMode.Cloud => "Mote Cloud",
        DesktopMode.Blocked => "Connection mode needs recovery",
        _ => "Self-host (Advanced)",
    };
    public string NextModeText => _host?.NextMode switch
    {
        DesktopMode.Cloud => "Next launch: Mote Cloud",
        DesktopMode.SelfHost => "Next launch: Self-host",
        _ => "Select a mode to recover settings",
    };
    public string CloudModeNote => CanSelectCloud
        ? "Mode changes take effect after quitting and reopening Mote."
        : "Cloud is not available in this build. Self-host remains available.";

    public void SelectMode(bool cloud)
    {
        if (_host is null || IsBusy) return;
        try
        {
            _host.SelectNextMode(cloud ? DesktopMode.Cloud : DesktopMode.SelfHost);
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(NextModeText)));
            Notice = "Mode saved for next launch. Quit and reopen Mote to switch.";
        }
        catch (Exception)
        {
            Notice = "Connection mode could not be saved.";
        }
    }

    internal ConnectionPhase CurrentPhase => _host?.Phase ?? Legacy.Relay.Phase;
    internal string? CurrentError => _host is not null ? _host.LastError : Legacy.Relay.LastError;

    public event PropertyChangedEventHandler? PropertyChanged;

    public bool LaunchAtLoginAvailable { get; }

    public string Version { get; }

    public bool IsBusy
    {
        get => _busy;
        private set { Set(ref _busy, value); NotifyCloudControls(); }
    }

    public bool WantsConnection
    {
        get => _wantsConnection;
        private set => Set(ref _wantsConnection, value);
    }

    public bool HasCredential
    {
        get => _hasCredential;
        private set => Set(ref _hasCredential, value);
    }

    public bool LaunchAtLogin
    {
        get => _launchAtLogin;
        private set => Set(ref _launchAtLogin, value);
    }

    public bool SettingsRecovered
    {
        get => _settingsRecovered;
        private set => Set(ref _settingsRecovered, value);
    }

    public bool ShowCredentialReplacement
    {
        get => _showCredentialReplacement;
        private set => Set(ref _showCredentialReplacement, value);
    }

    public bool ShowDisabledHelp
    {
        get => _showDisabledHelp;
        private set => Set(ref _showDisabledHelp, value);
    }

    public bool ShowCompatibilityHelp
    {
        get => _showCompatibilityHelp;
        private set => Set(ref _showCompatibilityHelp, value);
    }

    public bool ShowPair
    {
        get => _showPair;
        private set => Set(ref _showPair, value);
    }

    public bool PairingActive
    {
        get => _pairingActive;
        private set => Set(ref _pairingActive, value);
    }

    public bool NameEditable
    {
        get => _nameEditable;
        private set => Set(ref _nameEditable, value);
    }

    public string Headline
    {
        get => _headline;
        private set => Set(ref _headline, value);
    }

    public string Detail
    {
        get => _detail;
        private set => Set(ref _detail, value);
    }

    public string PairingMessage
    {
        get => _pairingMessage;
        private set => Set(ref _pairingMessage, value);
    }

    public string Notice
    {
        get => _notice;
        private set => Set(ref _notice, value);
    }

    public string RelayUrlText
    {
        get => _relayUrl;
        set => Set(ref _relayUrl, value);
    }

    public string DeviceNameText
    {
        get => _deviceName;
        set => Set(ref _deviceName, value);
    }

    public string DeviceId
    {
        get => _deviceId;
        private set => Set(ref _deviceId, value);
    }

    public string PairedLabel
    {
        get => _pairedLabel;
        private set => Set(ref _pairedLabel, value);
    }

    public string ConnectionButton
    {
        get => _connectionButton;
        private set => Set(ref _connectionButton, value);
    }

    public string HeartbeatText
    {
        get => _heartbeat;
        private set => Set(ref _heartbeat, value);
    }

    public string SettingsWarning
    {
        get => _settingsWarning;
        private set => Set(ref _settingsWarning, value);
    }

    public string LaunchNote
    {
        get => _launchNote;
        private set => Set(ref _launchNote, value);
    }

    internal string? HeldReplacement { get; private set; }

    public void LoadEditor()
    {
        if (!IsSelfHost)
        {
            LaunchAtLogin = LaunchAtLoginAvailable && _startup.IsEnabled();
            RefreshCredential();
            ProjectLiveState();
            return;
        }
        var loaded = _settings.Load();
        SettingsRecovered = loaded.RecoveredFromCorruption;
        SettingsWarning = loaded.RecoveredFromCorruption
            ? "Settings were reset because the settings file could not be read. The device credential was left in place."
            : "";
        var settings = loaded.Settings;
        RelayUrlText = settings.RelayUrl ?? "";
        DeviceNameText = settings.DeviceName;
        DeviceId = settings.DeviceId;
        if (LaunchAtLoginAvailable)
        {
            var actual = _startup.IsEnabled();
            LaunchAtLogin = actual;
            if (settings.LaunchAtLogin != actual)
            {
                _settings.Save(settings with { LaunchAtLogin = actual });
            }
        }
        else
        {
            LaunchAtLogin = false;
        }

        RefreshCredential();
        ProjectLiveState();
    }

    public void ProjectLiveState()
    {
        if (!IsSelfHost)
        {
            var host = _host!;
            WantsConnection = host.CloudWantsConnection;
            HasCredential = host.CloudHasIdentity;
            Headline = host.ActiveMode == DesktopMode.Blocked ? "Connection mode needs recovery." :
                host.CloudSetupFailed ? "Cloud identity needs recovery." :
                !host.CloudConfigured ? "Mote Cloud is unavailable." :
                !HasCredential ? "Pair this device with Mote Cloud." : StatusCopy.Headline(host.Phase, host.LastError);
            Detail = host.ActiveMode == DesktopMode.Blocked ? "Choose Self-host or an available Cloud mode, then restart." :
                host.CloudSetupFailed ? "The stored Cloud identity could not be read." :
                !host.CloudConfigured ? "No trusted Cloud service is configured in this build." :
                !HasCredential ? "Start or resume pairing and scan the QR with Mote on iPhone." :
                host.Phase == ConnectionPhase.Error ? "Cloud connection needs attention; no Self-host fallback." :
                "Cloud uses its own device identity and connection settings.";
            ConnectionButton = StatusCopy.OffersDisconnect(WantsConnection, host.Phase, HasCredential) ? "Disconnect" : "Connect";
            return;
        }
        var phase = Legacy.Relay.Phase;
        var error = Legacy.Relay.LastError;
        var settings = _settings.Load().Settings;
        WantsConnection = settings.WantsConnection;
        var pairingPhase = Legacy.Pairing.Phase;
        Headline = StatusCopy.Headline(phase, error);
        Detail = StatusCopy.Detail(phase, error);
        ShowCredentialReplacement = StatusCopy.OffersCredentialReplacement(phase, error);
        ShowDisabledHelp = phase == ConnectionPhase.Disabled || error == RelayCloseReason.DeviceDisabled;
        ShowCompatibilityHelp = error == RelayCloseReason.UnsupportedVersion;
        PairingActive = PairingCopy.IsActive(pairingPhase);
        PairingMessage = PairingCopy.For(pairingPhase, Legacy.Pairing.Error);
        ShowPair = !HasCredential && !PairingActive;
        NameEditable = !HasCredential && !PairingActive;
        PairedLabel = HasCredential ? "Paired" : "Not paired";
        ConnectionButton = StatusCopy.OffersDisconnect(settings.WantsConnection, phase, HasCredential)
            ? "Disconnect"
            : "Connect";
        var roundTrip = Legacy.Relay.HeartbeatRoundTripMilliseconds;
        HeartbeatText = roundTrip is null ? "—" : roundTrip + " ms";
        DeviceId = settings.DeviceId;
    }

    public void RefreshCredential()
    {
        if (!IsSelfHost) { HasCredential = _host!.CloudHasIdentity; return; }
        try
        {
            HasCredential = !string.IsNullOrEmpty(Legacy.Credentials.Read());
        }
        catch (CredentialStoreException)
        {
            HasCredential = false;
            Notice = "Credential Manager could not be read.";
        }
    }

    public async Task<ConnectResult> ConnectOrDisconnectAsync()
    {
        if (!IsSelfHost)
        {
            if (IsBusy) return ConnectResult.Started;
            if (!CanCloudConnect) return ConnectResult.PairingRequired;
            IsBusy = true;
            try
            {
                var host = _host!;
                await host.SetCloudConnectionAsync(!StatusCopy.OffersDisconnect(host.CloudWantsConnection, host.Phase, host.CloudHasIdentity));
                ProjectLiveState();
                return ConnectResult.Started;
            }
            catch (Exception) { Notice = "Cloud connection setting could not be saved. Verify before restarting."; ProjectLiveState(); return ConnectResult.CredentialUnreadable; }
            finally { IsBusy = false; }
        }
        if (IsBusy)
        {
            return ConnectResult.Started;
        }

        IsBusy = true;
        try
        {
            var settings = _settings.Load().Settings;
            if (StatusCopy.OffersDisconnect(settings.WantsConnection, Legacy.Relay.Phase, HasCredential))
            {
                await Legacy.DisconnectAsync().ConfigureAwait(true);
                Notice = "Disconnected. This device stays paired.";
                ProjectLiveState();
                return ConnectResult.Started;
            }

            var saved = await Legacy.SaveRelayUrlAsync(RelayUrlText).ConfigureAwait(true);
            if (saved == RelayUrlSaveResult.Invalid)
            {
                Notice = "Enter a valid http or https Relay URL.";
                return ConnectResult.InvalidRelayUrl;
            }

            var result = await Legacy.ConnectAsync().ConfigureAwait(true);
            Notice = result switch
            {
                ConnectResult.Started => "",
                ConnectResult.PairingRequired => "Pair this device before connecting.",
                ConnectResult.InvalidRelayUrl => "Enter a valid http or https Relay URL.",
                ConnectResult.CredentialUnreadable => "Credential Manager could not be read.",
                _ => throw new InvalidOperationException($"Unhandled connect result {result}."),
            };
            ProjectLiveState();
            return result;
        }
        finally
        {
            IsBusy = false;
        }
    }

    public async Task SaveRelayUrlAsync()
    {
        if (!IsSelfHost) return;
        if (IsBusy)
        {
            return;
        }

        IsBusy = true;
        try
        {
            var result = await Legacy.SaveRelayUrlAsync(RelayUrlText).ConfigureAwait(true);
            Notice = result switch
            {
                RelayUrlSaveResult.Saved => "Relay URL saved.",
                RelayUrlSaveResult.Unchanged => "Relay URL saved.",
                RelayUrlSaveResult.Invalid => "Enter a valid http or https Relay URL.",
                _ => throw new InvalidOperationException($"Unhandled relay URL result {result}."),
            };
            if (result != RelayUrlSaveResult.Invalid)
            {
                RelayUrlText = _settings.Load().Settings.RelayUrl ?? "";
            }

            ProjectLiveState();
        }
        finally
        {
            IsBusy = false;
        }
    }

    public async Task PairAsync()
    {
        if (!IsSelfHost) return;
        if (IsBusy || HasCredential || PairingActive)
        {
            return;
        }

        IsBusy = true;
        try
        {
            if (!Legacy.TrySaveDeviceName(DeviceNameText, out var nameError))
            {
                Notice = nameError ?? "Enter a device name.";
                return;
            }

            DeviceNameText = _settings.Load().Settings.DeviceName;
            var saved = await Legacy.SaveRelayUrlAsync(RelayUrlText).ConfigureAwait(true);
            if (saved == RelayUrlSaveResult.Invalid)
            {
                Notice = "Save a valid Relay URL before pairing.";
                return;
            }

            Notice = "";
            ProjectLiveState();
            var result = await Legacy.PairAsync().ConfigureAwait(true);
            RefreshCredential();
            DeviceNameText = _settings.Load().Settings.DeviceName;
            DeviceId = _settings.Load().Settings.DeviceId;
            Notice = result switch
            {
                PairingResult.Approved => "Paired.",
                PairingResult.Rejected => "Pairing was declined in the Dashboard.",
                PairingResult.Expired => "The pairing request expired.",
                PairingResult.Cancelled => "Pairing cancelled.",
                PairingResult.Failed => PairingCopy.For(PairingPhase.Failed, Legacy.Pairing.Error),
                _ => throw new InvalidOperationException($"Unhandled pairing result {result}."),
            };
            ProjectLiveState();
        }
        finally
        {
            IsBusy = false;
        }
    }

    public async Task CancelPairingAsync()
    {
        if (!IsSelfHost) return;
        await Legacy.Pairing.CancelAsync().ConfigureAwait(true);
        RefreshCredential();
        ProjectLiveState();
        Notice = "Pairing cancelled.";
    }

    public async Task ReplaceCredentialAsync(string replacement)
    {
        if (!IsSelfHost) return;
        if (IsBusy)
        {
            return;
        }

        IsBusy = true;
        HeldReplacement = replacement;
        try
        {
            var result = await Legacy.ReplaceCredentialAndReconnectAsync(replacement).ConfigureAwait(true);
            Notice = result switch
            {
                CredentialReplaceResult.Saved => "Credential saved. Connecting…",
                CredentialReplaceResult.Invalid => "The credential is empty or too large to store.",
                CredentialReplaceResult.StoreFailed => "Credential Manager could not store the credential.",
                _ => throw new InvalidOperationException($"Unhandled credential result {result}."),
            };
            if (result == CredentialReplaceResult.Saved)
            {
                RefreshCredential();
            }

            ProjectLiveState();
        }
        finally
        {
            HeldReplacement = null;
            IsBusy = false;
        }
    }

    public async Task SetLaunchAtLoginAsync(bool enabled)
    {
        if (!LaunchAtLoginAvailable)
        {
            LaunchAtLogin = false;
            Notice = LaunchNote;
            return;
        }

        if (IsBusy)
        {
            return;
        }

        IsBusy = true;
        try
        {
            var update = StartupRegistration.Apply(_startup, enabled);
            LaunchAtLogin = update.Enabled;
            if (IsSelfHost)
            {
                var settings = _settings.Load().Settings;
                _settings.Save(settings with { LaunchAtLogin = update.Enabled });
            }
            Notice = update.Error ?? "";
        }
        finally
        {
            IsBusy = false;
        }
    }

    public void SetNotice(string notice) => Notice = notice;

    public IReadOnlyList<string> VisibleText() =>
    [
        Headline,
        Detail,
        PairingMessage,
        Notice,
        RelayUrlText,
        DeviceNameText,
        DeviceId,
        PairedLabel,
        ConnectionButton,
        HeartbeatText,
        SettingsWarning,
        LaunchNote,
        Version,
    ];

    private void Set<T>(ref T field, T value, [CallerMemberName] string? name = null)
    {
        if (EqualityComparer<T>.Default.Equals(field, value))
        {
            return;
        }

        field = value;
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));
    }
}
