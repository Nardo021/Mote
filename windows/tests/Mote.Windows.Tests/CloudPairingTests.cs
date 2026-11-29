using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using Mote.Windows.Cloud;
using Mote.Windows.Security;

namespace Mote.Windows.Tests;

public class CloudPairingTests
{
    private static readonly CloudOrigin Origin = new(new Uri("https://cloud.example.test/"));
    private const string Ticket = "11111111-1111-4111-8111-111111111111";
    private static readonly string Claim = new('x', 43);
    private static readonly string Start = new('p', 43);

    [Theory]
    [InlineData("http://cloud.example.test/")]
    [InlineData("https://cloud.example.test/path")]
    [InlineData("https://cloud.example.test/?a=b")]
    [InlineData("https://user@cloud.example.test/")]
    [InlineData("https://cloud.example.test/#fragment")]
    public void RejectUntrustedOriginShapes(string raw) =>
        Assert.Throws<ArgumentException>(() => new CloudOrigin(new Uri(raw)));

    [Fact]
    public void CloudIdentityNamespaceIsSeparate()
    {
        Assert.StartsWith("me.yanze.mote/cloud/", Origin.CredentialTarget);
        Assert.NotEqual(WindowsCredentialStore.TargetName, Origin.CredentialTarget);
        Assert.NotEqual(new CloudOrigin(new Uri("https://other.example.test/")).CredentialTarget, Origin.CredentialTarget);
        Assert.Equal("wss://cloud.example.test/cloud/v1/ws/device/" + Ticket, Origin.DeviceSocket(Ticket).AbsoluteUri);
    }

    [Fact]
    public async Task QrOnlyExposesClaimAndApprovalPersistsMatchingCredential()
    {
        var api = new FakeApi();
        var saved = new MemoryStore();
        var store = new CloudIdentityStore(Origin, saved);
        var coordinator = new CloudPairingCoordinator(api, store);
        var display = await coordinator.BeginAsync("Windows PC", Start);
        using var qr = JsonDocument.Parse(display.QrPayload);
        var keys = qr.RootElement.EnumerateObject().Select(p => p.Name).Order().ToArray();
        Assert.Equal(new[] { "claimSecret", "ticketId", "type", "version" }, keys);
        Assert.Equal("mote-cloud-pairing", qr.RootElement.GetProperty("type").GetString());
        Assert.Equal(1, qr.RootElement.GetProperty("version").GetInt32());
        Assert.Equal(Ticket, qr.RootElement.GetProperty("ticketId").GetString());
        Assert.True(qr.RootElement.GetProperty("claimSecret").GetString() == Claim);
        Assert.Equal(CloudPairingStatus.Pending, await coordinator.PollAsync());
        Assert.Null(store.Read());
        Assert.NotNull(store.ReadPending());
        Assert.True(api.Registration!.PollSecretHash == CloudProof.Digest(api.PollSecret!));
        Assert.True(api.Registration.DeviceCredentialHash != api.Registration.PollSecretHash);
        Assert.False(display.QrPayload.Contains(api.PollSecret!, StringComparison.Ordinal));
        Assert.False(display.QrPayload.Contains(Start, StringComparison.Ordinal));
        Assert.DoesNotContain(Start, saved.Value, StringComparison.Ordinal);
        Assert.Equal(Start, api.PairingStart);
        api.Status = CloudPairingStatus.Approved;
        Assert.Equal(CloudPairingStatus.Approved, await coordinator.PollAsync());
        var identity = store.Read()!;
        Assert.Equal(api.Registration.DeviceId, identity.DeviceId);
        Assert.True(api.Registration.DeviceCredentialHash == CloudProof.Digest(identity.Credential));
        Assert.False(display.QrPayload.Contains(identity.Credential, StringComparison.Ordinal));
        Assert.False(identity.ToString().Contains(identity.Credential, StringComparison.Ordinal));
        await Assert.ThrowsAsync<CloudPairingException>(() => coordinator.BeginAsync("New PC", Start));
    }

    [Fact]
    public async Task FailedPersistenceNeverReportsApprovalAndCanRetryPoll()
    {
        var api = new FakeApi { Status = CloudPairingStatus.Approved };
        var saved = new MemoryStore();
        var store = new CloudIdentityStore(Origin, saved);
        var coordinator = new CloudPairingCoordinator(api, store);
        await coordinator.BeginAsync("PC", Start);
        saved.Fail = true;
        await Assert.ThrowsAsync<CredentialStoreException>(() => coordinator.PollAsync());
        Assert.NotNull(store.ReadPending());
        Assert.Null(store.Read());
        saved.Fail = false;
        Assert.Equal(CloudPairingStatus.Approved, await coordinator.PollAsync());
        Assert.NotNull(saved.Value);
    }

    [Fact]
    public async Task ExistingOrUnreadableIdentityIsNeverOverwritten()
    {
        var api = new FakeApi();
        var saved = new MemoryStore { Value = "invalid" };
        var coordinator = new CloudPairingCoordinator(api, new CloudIdentityStore(Origin, saved));
        await Assert.ThrowsAsync<CloudPairingException>(() => coordinator.BeginAsync("PC", Start));
        Assert.Null(api.Registration);
        Assert.Equal("invalid", saved.Value);
    }

    [Fact]
    public async Task PendingAttemptCannotBeReplacedAndExpiredAttemptCanRestart()
    {
        var api = new FakeApi();
        var coordinator = new CloudPairingCoordinator(api, new CloudIdentityStore(Origin, new MemoryStore()));
        await coordinator.BeginAsync("PC", Start);
        var first = api.Registration!.DeviceId;
        await Assert.ThrowsAsync<CloudPairingException>(() => coordinator.BeginAsync("PC", Start));
        api.Status = CloudPairingStatus.Expired;
        Assert.Equal(CloudPairingStatus.Expired, await coordinator.PollAsync());
        await coordinator.BeginAsync("PC", Start);
        Assert.NotEqual(first, api.Registration!.DeviceId);
    }

    [Fact]
    public async Task InvalidTicketCodeNeverProducesQr()
    {
        var api = new FakeApi { InvalidCode = true };
        var saved = new MemoryStore();
        var coordinator = new CloudPairingCoordinator(api, new CloudIdentityStore(Origin, saved));
        await Assert.ThrowsAsync<CloudPairingException>(() => coordinator.BeginAsync("PC", Start));
        Assert.Null(saved.Value);
    }

    [Fact]
    public async Task TransportUsesExactPathsAndIndependentProofOnlyInBody()
    {
        var handler = new FakeHandler();
        using var transport = new CloudPairingTransport(Origin, handler);
        var hash = new string('a', 64);
        var pollHash = new string('b', 64);
        var ticket = await transport.CreateAsync(new CloudRegistration(Ticket, "PC", hash, pollHash), Start, default);
        Assert.Equal(Ticket, ticket.TicketId);
        Assert.Equal(CloudPairingStatus.Approved, await transport.PollAsync(Ticket, Claim, default));
        Assert.Equal("/cloud/v1/pairings", handler.Paths[0]);
        Assert.Equal("/cloud/v1/pairings/" + Ticket + "/status", handler.Paths[1]);
        using var registration = JsonDocument.Parse(handler.Bodies[0]);
        Assert.Equal("windows", registration.RootElement.GetProperty("platform").GetString());
        Assert.True(registration.RootElement.GetProperty("deviceCredentialHash").GetString() == hash);
        Assert.True(registration.RootElement.GetProperty("pollSecretHash").GetString() == pollHash);
        Assert.Equal(Start, registration.RootElement.GetProperty("pairingStart").GetString());
        Assert.DoesNotContain(Start, ticket.ToString(), StringComparison.Ordinal);
        using var status = JsonDocument.Parse(handler.Bodies[1]);
        Assert.Single(status.RootElement.EnumerateObject());
        Assert.True(status.RootElement.GetProperty("pollSecret").GetString() == Claim);
    }

    [Theory]
    [InlineData(302)]
    [InlineData(503)]
    [InlineData(200)]
    public async Task CreateRejectsUnexpectedHttpStatus(int status)
    {
        using var transport = new CloudPairingTransport(Origin, new FakeHandler { ForceStatus = status });
        await Assert.ThrowsAsync<CloudPairingException>(() => transport.CreateAsync(
            new CloudRegistration(Ticket, "PC", new string('a', 64), new string('b', 64)), Start, default));
    }

    [Fact]
    public async Task FailedPendingSaveNeverDisplaysQr()
    {
        var saved = new MemoryStore { Fail = true };
        var coordinator = new CloudPairingCoordinator(new FakeApi(), new CloudIdentityStore(Origin, saved));
        await Assert.ThrowsAsync<CredentialStoreException>(() => coordinator.BeginAsync("PC", Start));
        Assert.Null(saved.Value);
    }

    [Fact]
    public async Task RestartRecoversApprovedIdentityWithoutNewRegistration()
    {
        var saved = new MemoryStore();
        var api = new FakeApi();
        var first = new CloudPairingCoordinator(api, new CloudIdentityStore(Origin, saved));
        await first.BeginAsync("PC", Start);
        var id = api.Registration!.DeviceId;
        api.Status = CloudPairingStatus.Approved;
        var store = new CloudIdentityStore(Origin, saved);
        var restarted = new CloudPairingCoordinator(api, store);
        Assert.Null(await restarted.ResumeDisplayAsync());
        Assert.Equal(id, store.Read()!.DeviceId);
        Assert.Null(store.ReadPending());
    }

    [Fact]
    public async Task RestartCanResumePendingQrOnlyAfterPoll()
    {
        var api = new FakeApi();
        var saved = new MemoryStore();
        var first = new CloudPairingCoordinator(api, new CloudIdentityStore(Origin, saved));
        var display = await first.BeginAsync("PC", Start);
        var second = new CloudPairingCoordinator(api, new CloudIdentityStore(Origin, saved));
        Assert.True(display == await second.ResumeDisplayAsync());
        Assert.NotNull(api.PollSecret);
    }

    [Theory]
    [InlineData(CloudPairingStatus.Rejected)]
    [InlineData(CloudPairingStatus.Approved)]
    public async Task CancelRespectsServerWinner(CloudPairingStatus result)
    {
        var api = new FakeApi { Status = result };
        var store = new CloudIdentityStore(Origin, new MemoryStore());
        var coordinator = new CloudPairingCoordinator(api, store);
        await coordinator.BeginAsync("PC", Start);
        Assert.Equal(result, await coordinator.CancelAsync());
        Assert.Null(store.ReadPending());
        Assert.Equal(result == CloudPairingStatus.Approved, store.Read() is not null);
    }

    [Fact]
    public async Task ShortCodeIsRejectedAndNativeFailureDoesNotUseLegacyFixture()
    {
        var handler = new FakeHandler();
        using var transport = new CloudPairingTransport(Origin, handler);
        var registration = new CloudRegistration(Ticket, "PC", new string('a', 64), new string('b', 64));
        var rejected = await Assert.ThrowsAsync<CloudPairingException>(() => transport.CreateAsync(registration, "123456", default));
        Assert.Contains("43-character", rejected.Message);
        Assert.Empty(handler.Paths);
        handler.ForceStatus = 409;
        var unavailable = await Assert.ThrowsAsync<CloudPairingException>(() => transport.CreateAsync(registration, Start, default));
        Assert.Equal("One-time pairing authorization was not accepted.", unavailable.Message);
        Assert.DoesNotContain("busy", unavailable.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Single(handler.Paths);
        handler.ForceStatus = 429;
        var limited = await Assert.ThrowsAsync<CloudPairingException>(() => transport.CreateAsync(registration, Start, default));
        Assert.Contains("rate limited", limited.Message);
        Assert.DoesNotContain("busy", limited.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(2, handler.Paths.Count);
    }

    [Fact]
    public async Task LegacyFixtureOmitsPairingStartAndRejectsANativeCode()
    {
        var handler = new FakeHandler();
        using var transport = new CloudPairingTransport(Origin, handler, CloudPairingContract.LegacyFixture);
        var registration = new CloudRegistration(Ticket, "PC", new string('a', 64), new string('b', 64));
        await transport.CreateAsync(registration, null, default);
        using var body = JsonDocument.Parse(handler.Bodies[0]);
        Assert.False(body.RootElement.TryGetProperty("pairingStart", out _));
        await Assert.ThrowsAsync<CloudPairingException>(() => transport.CreateAsync(registration, Start, default));
        Assert.Single(handler.Paths);
    }

    [Fact]
    public async Task DuplicateSubmitDoesNotSendAnotherCode()
    {
        var api = new FakeApi();
        var saved = new MemoryStore();
        var coordinator = new CloudPairingCoordinator(api, new CloudIdentityStore(Origin, saved));
        await coordinator.BeginAsync("PC", Start);
        var second = new string('q', 43);
        var error = await Assert.ThrowsAsync<CloudPairingException>(() => coordinator.BeginAsync("PC", second));
        Assert.Equal("Cloud pairing already exists.", error.Message);
        Assert.DoesNotContain(second, error.Message, StringComparison.Ordinal);
        Assert.Equal(Start, api.PairingStart);
        Assert.DoesNotContain(second, saved.Value, StringComparison.Ordinal);
        Assert.DoesNotContain(Start, saved.Value, StringComparison.Ordinal);
    }

    private sealed class MemoryStore : ICredentialStore
    {
        public string? Value { get; set; }
        public bool Fail { get; set; }
        public string? Read() => Value;
        public void Save(string credential)
        {
            if (Fail) throw new CredentialStoreException("Test save failed.");
            Value = credential;
        }
        public void Delete() => Value = null;
    }
    private sealed class FakeApi : ICloudPairingTransport
    {
        public CloudRegistration? Registration { get; private set; }
        public string? PollSecret { get; private set; }
        public CloudPairingStatus Status { get; set; }
        public bool InvalidCode { get; set; }
        public string? PairingStart { get; private set; }
        public Task<CloudTicket> CreateAsync(CloudRegistration registration, string? pairingStart, CancellationToken cancellationToken)
        {
            Registration = registration;
            PairingStart = pairingStart;
            return Task.FromResult(new CloudTicket(Ticket, Claim, InvalidCode ? "bad" : CloudProof.Code(Ticket, Claim),
                DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 300_000));
        }
        public Task<CloudPairingStatus> CancelAsync(string ticketId, string pollSecret, CancellationToken cancellationToken) =>
            PollAsync(ticketId, pollSecret, cancellationToken);
        public Task<CloudPairingStatus> PollAsync(string ticketId, string pollSecret, CancellationToken cancellationToken)
        {
            PollSecret = pollSecret;
            return Task.FromResult(Status);
        }
    }
    private sealed class FakeHandler : HttpMessageHandler
    {
        public List<string> Paths { get; } = new();
        public List<string> Bodies { get; } = new();
        public int? ForceStatus { get; set; }
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Paths.Add(request.RequestUri!.PathAndQuery);
            Bodies.Add(await request.Content!.ReadAsStringAsync(cancellationToken));
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Empty(request.RequestUri.Query);
            var create = Paths.Count == 1;
            var json = create ? JsonSerializer.Serialize(new
            {
                ticketId = Ticket, claimSecret = Claim, verificationCode = CloudProof.Code(Ticket, Claim),
                expiresAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 300_000,
            }) : """{"status":"approved"}""";
            return new HttpResponseMessage((HttpStatusCode)(ForceStatus ?? (create ? 201 : 200)))
            { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        }
    }
}
