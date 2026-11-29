using System.IO;
using Mote.Windows.Cloud;
using Mote.Windows.Networking;
using Mote.Windows.Storage;

namespace Mote.Windows.Tests;

public sealed class CloudOnboardingHostTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("mote-onboarding").FullName;
    private readonly CloudOrigin _origin = new(new Uri("https://example.test/"));
    private readonly MemoryCredentialStore _memory = new();
    private readonly FakePairing _api = new();
    private DesktopModeStore Modes => new(Path.Combine(_dir, "connection-mode.json"));
    private int _legacyCalls;
    private readonly ScriptedTransportFactory _transports = new();

    private AgentHost Host()
    {
        var store = new CloudIdentityStore(_origin, _memory);
        return AgentHost.CreateDesktop(Modes, true, _origin,
            () => { _legacyCalls++; throw new InvalidOperationException("Unexpected Self-host factory"); },
            wants => CloudAgentSession.FromApproved(_origin, store, new FakeWorkstationLock(), "PC", wants,
                _ => _transports.Create(), new ManualDelay()),
            pairingFactory: () => (store, new CloudPairingCoordinator(_api, store), _api));
    }

    [Fact]
    public async Task ApprovedPairingAdoptsSessionAndPreservesPausedIntent()
    {
        Modes.Save(new(DesktopMode.Cloud, false));
        var host = Host();
        await host.StartAsync();
        try
        {
            Assert.True(host.CanCloudPair);
            var qr = await host.BeginOrResumeCloudPairingAsync("PC", Start);
            Assert.NotNull(qr);
            Assert.Equal(1, _api.Creates);
            _api.Status = CloudPairingStatus.Approved;
            Assert.Equal(CloudPairingStatus.Approved, await host.ResolveCloudPairingAsync(false));
            Assert.True(host.CloudHasIdentity);
            Assert.False(host.CanCloudPair);
            Assert.Empty(_transports.Snapshot());
            Assert.Equal(0, _legacyCalls);
            Assert.False(Modes.Load(true, true).CloudWantsConnection);
            await host.SetCloudConnectionAsync(true);
            Assert.Single(_transports.Snapshot());
            Assert.True(Modes.Load(true, true).CloudWantsConnection);
        }
        finally { await host.ShutdownAsync(); }
    }

    [Fact]
    public async Task RestartResumesExistingTicketInsteadOfCreatingAnother()
    {
        Modes.Save(new(DesktopMode.Cloud, false));
        var first = Host();
        await first.StartAsync();
        var display = await first.BeginOrResumeCloudPairingAsync("PC", Start);
        await first.ShutdownAsync();
        var second = Host();
        await second.StartAsync();
        try
        {
            var resumed = await second.BeginOrResumeCloudPairingAsync("PC", null);
            Assert.True(display == resumed);
            Assert.Equal(1, _api.Creates);
            _api.Status = CloudPairingStatus.Rejected;
            Assert.Equal(CloudPairingStatus.Rejected, await second.ResolveCloudPairingAsync(true));
            Assert.False(second.CloudHasIdentity);
            Assert.Null(_memory.Value);
        }
        finally { await second.ShutdownAsync(); }
    }

    [Fact]
    public async Task CancelLosingToApprovalRetainsIdentity()
    {
        Modes.Save(new(DesktopMode.Cloud, false));
        var host = Host();
        await host.StartAsync();
        try
        {
            await host.BeginOrResumeCloudPairingAsync("PC", Start);
            _api.Status = CloudPairingStatus.Approved;
            Assert.Equal(CloudPairingStatus.Approved, await host.ResolveCloudPairingAsync(true));
            Assert.True(host.CloudHasIdentity);
            Assert.NotNull(new CloudIdentityStore(_origin, _memory).Read());
            Assert.Equal(1, _api.Cancels);
            Assert.Equal(0, _legacyCalls);
        }
        finally { await host.ShutdownAsync(); }
    }

    private const string Start = "ppppppppppppppppppppppppppppppppppppppppppp";

    [Fact]
    public async Task RestartWithAnotherCodeDoesNotSubmitIt()
    {
        Modes.Save(new(DesktopMode.Cloud, false));
        var first = Host();
        await first.StartAsync();
        await first.BeginOrResumeCloudPairingAsync("PC", Start);
        await first.ShutdownAsync();
        var second = Host();
        await second.StartAsync();
        try
        {
            var error = await Assert.ThrowsAsync<CloudPairingException>(() =>
                second.BeginOrResumeCloudPairingAsync("PC", new string('q', 43)));
            Assert.Contains("was not submitted", error.Message);
            Assert.Equal(1, _api.Creates);
            Assert.Equal(Start, _api.Start);
            Assert.DoesNotContain(new string('q', 43), _memory.Value, StringComparison.Ordinal);
        }
        finally { await second.ShutdownAsync(); }
    }

    private sealed class FakePairing : ICloudPairingTransport, IDisposable
    {
        public int Creates { get; private set; }
        public int Cancels { get; private set; }
        public string? Start { get; private set; }
        public CloudPairingStatus Status { get; set; } = CloudPairingStatus.Pending;
        public Task<CloudTicket> CreateAsync(CloudRegistration registration, string? pairingStart, CancellationToken cancellationToken)
        {
            Creates++;
            Start = pairingStart;
            const string id = "11111111-1111-4111-8111-111111111111";
            var claim = new string('a', 43);
            return Task.FromResult(new CloudTicket(id, claim, CloudProof.Code(id, claim),
                DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 300_000));
        }
        public Task<CloudPairingStatus> PollAsync(string ticketId, string pollSecret, CancellationToken cancellationToken) =>
            Task.FromResult(Status);
        public Task<CloudPairingStatus> CancelAsync(string ticketId, string pollSecret, CancellationToken cancellationToken)
        { Cancels++; return Task.FromResult(Status); }
        public void Dispose() { }
    }

    public void Dispose() => Directory.Delete(_dir, true);
}
