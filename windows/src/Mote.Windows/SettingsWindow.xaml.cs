using System.Windows;
using System.Windows.Threading;
using Mote.Windows.Ui;

namespace Mote.Windows;

public partial class SettingsWindow : Window
{
    private readonly SettingsViewModel _model;
    private readonly Action _hideRequested;
    private bool _allowClose;
    private bool _suppressLaunch;
    private readonly DispatcherTimer _cloudPoll = new() { Interval = TimeSpan.FromSeconds(2) };

    public SettingsWindow(SettingsViewModel model, Action hideRequested)
    {
        _model = model;
        _hideRequested = hideRequested;
        InitializeComponent();
        DataContext = model;
        Closing += OnClosing;
        IsVisibleChanged += (_, _) =>
        {
            _model.SetCloudPairingVisible(IsVisible);
            if (IsVisible) _cloudPoll.Start(); else _cloudPoll.Stop();
        };
        _cloudPoll.Tick += async (_, _) => await _model.PollCloudPairingAsync();
    }

    public void SyncFromModel()
    {
        _suppressLaunch = true;
        LaunchBox.IsChecked = _model.LaunchAtLogin;
        LaunchBox.IsEnabled = _model.LaunchAtLoginAvailable && !_model.IsBusy;
        _suppressLaunch = false;
    }

    public void ClearCredentialInput() => CredentialBox.Clear();

    public void AllowClose() { _allowClose = true; _cloudPoll.Stop(); _model.SetCloudPairingVisible(false); }

    private void OnClosing(object? sender, System.ComponentModel.CancelEventArgs e)
    {
        if (_allowClose)
        {
            return;
        }

        e.Cancel = true;
        ClearCredentialInput();
        Hide();
        _hideRequested();
    }

    private void OnSelectCloud(object sender, RoutedEventArgs e) => _model.SelectMode(true);
    private void OnSelectSelfHost(object sender, RoutedEventArgs e) => _model.SelectMode(false);

    private async void OnCloudPair(object sender, RoutedEventArgs e) => await _model.BeginCloudPairingAsync();
    private async void OnCloudCancel(object sender, RoutedEventArgs e) => await _model.CancelCloudPairingAsync();

    private async void OnSaveUrl(object sender, RoutedEventArgs e)
    {
        await _model.SaveRelayUrlAsync();
    }

    private async void OnConnect(object sender, RoutedEventArgs e)
    {
        await _model.ConnectOrDisconnectAsync();
    }

    private async void OnPair(object sender, RoutedEventArgs e)
    {
        await _model.PairAsync();
    }

    private async void OnCancelPairing(object sender, RoutedEventArgs e)
    {
        await _model.CancelPairingAsync();
    }

    private async void OnSaveCredential(object sender, RoutedEventArgs e)
    {
        var replacement = CredentialBox.Password;
        CredentialBox.Clear();
        await _model.ReplaceCredentialAsync(replacement);
    }

    private void OnCopyDeviceId(object sender, RoutedEventArgs e)
    {
        try
        {
            Clipboard.SetText(_model.DeviceId);
            _model.SetNotice("Device ID copied.");
        }
        catch (Exception)
        {
            _model.SetNotice("The device ID could not be copied.");
        }
    }

    private async void OnLaunchChanged(object sender, RoutedEventArgs e)
    {
        if (_suppressLaunch)
        {
            return;
        }

        await _model.SetLaunchAtLoginAsync(LaunchBox.IsChecked == true);
        SyncFromModel();
    }
}
