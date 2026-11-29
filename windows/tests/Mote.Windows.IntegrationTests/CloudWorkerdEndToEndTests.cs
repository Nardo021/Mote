using System.Net;
using System.Net.Http;
using System.Net.Security;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Mote.Windows.Cloud;
using Mote.Windows.Networking;
using Mote.Windows.Security;

namespace Mote.Windows.IntegrationTests;

public sealed class CloudWorkerdEndToEndTests
{
    [Fact]
    public async Task PairApproveAuthenticateLockDisconnectAndRevoke()
    {
        // Deliberately fail outside the isolated harness; do not silently pass.
        var origin = new CloudOrigin(new Uri(Required("MOTE_CLOUD_E2E_ORIGIN")));
        if (Environment.GetEnvironmentVariable("CI") != "true" ||
            origin.Uri.Host != "127.0.0.1" || origin.Uri.Port == 443)
            throw new InvalidOperationException("Cloud integration requires disposable CI loopback.");
        var pin = Required("MOTE_CLOUD_E2E_PIN");
        var owner = Required("MOTE_CLOUD_E2E_OWNER_TOKEN");
        var other = Required("MOTE_CLOUD_E2E_OTHER_TOKEN");
        bool Validate(X509Certificate? cert, SslPolicyErrors errors) =>
            cert is not null &&
            (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) == SslPolicyErrors.None &&
            Convert.ToHexString(SHA256.HashData(cert.GetRawCertData())).Equals(pin, StringComparison.OrdinalIgnoreCase);
        HttpClientHandler Handler() => new()
        {
            UseCookies = false, AllowAutoRedirect = false, UseProxy = false,
            ServerCertificateCustomValidationCallback = (_, cert, _, errors) => Validate(cert, errors),
        };
        SocketsHttpHandler SocketHandler() => new()
        {
            UseProxy = false,
            SslOptions = new SslClientAuthenticationOptions
            {
                RemoteCertificateValidationCallback = (_, cert, _, errors) => Validate(cert, errors),
            },
        };

        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(2));
        var token = timeout.Token;
        using var transport = new CloudPairingTransport(origin, Handler(), CloudPairingContract.LegacyFixture);
        using var http = new HttpClient(Handler()) { BaseAddress = origin.Uri };
        async Task<HttpResponseMessage> Post(string path, string session, object? body = null)
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, path);
            req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", session);
            if (body is not null) req.Content = JsonContent.Create(body);
            return await http.SendAsync(req, token);
        }

        var credentials = new WindowsCredentialStore("me.yanze.mote.e2e/cloud/" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new CloudIdentityStore(origin, credentials);
            var pairing = new CloudPairingCoordinator(transport, store);
            var first = await pairing.BeginLegacyFixtureAsync("CI Windows", token);
            Assert.NotNull(first);
            Assert.Equal(CloudPairingStatus.Rejected, await pairing.CancelAsync(token));
            Assert.Null(store.ReadPending());

            var display = await pairing.BeginLegacyFixtureAsync("CI Windows", token);
            using var qr = JsonDocument.Parse(display.QrPayload);
            var ticket = qr.RootElement.GetProperty("ticketId").GetString()!;
            var claim = qr.RootElement.GetProperty("claimSecret").GetString()!;
            Assert.Equal(CloudPairingStatus.Pending, await pairing.PollAsync(token));
            using (var approved = await Post($"cloud/v1/pairings/{ticket}/approve", owner,
                new { claimSecret = claim, confirmedCode = display.VerificationCode }))
                Assert.Equal(HttpStatusCode.OK, approved.StatusCode);

            // Reconstruct the coordinator and recover durable approved identity.
            var recovered = new CloudPairingCoordinator(transport, new CloudIdentityStore(origin, credentials));
            Assert.Null(await recovered.ResumeDisplayAsync(token));
            var identity = store.Read() ?? throw new InvalidOperationException("Approved identity missing.");
            Assert.Null(store.ReadPending());
            var workstation = new RecordingWorkstationLock();
            await using var agent = CloudAgentSession.FromApproved(origin, store, workstation, "CI Windows", true,
                policy => new WebSocketTransport(policy, SocketHandler))
                ?? throw new InvalidOperationException("Cloud agent unavailable.");
            await agent.StartAsync(token);
            var deadline = Environment.TickCount64 + 20_000;
            while (!agent.Relay.IsAuthenticated && Environment.TickCount64 < deadline)
                await Task.Delay(100, token);
            Assert.True(agent.Relay.IsAuthenticated, "Cloud socket did not authenticate.");

            var commands = $"cloud/v1/devices/{identity.DeviceId}/commands";
            using (var denied = await Post(commands, other, new { action = "lock" }))
                Assert.Equal(HttpStatusCode.NotFound, denied.StatusCode);
            using (var completed = await Post(commands, owner, new { action = "lock" }))
            {
                Assert.Equal(HttpStatusCode.OK, completed.StatusCode);
                using var body = JsonDocument.Parse(await completed.Content.ReadAsStringAsync(token));
                Assert.Equal("completed", body.RootElement.GetProperty("status").GetString());
            }
            Assert.Equal(1, workstation.Calls);
            await agent.DisconnectAsync(token);
            // Workerd may deliver socket close asynchronously; wait for
            // offline via the non-mutating state of the disconnected client,
            // then verify the owner request is rejected without executing.
            Assert.False(agent.Relay.IsAuthenticated);
            await Task.Delay(750, token);
            using (var offline = await Post(commands, owner, new { action = "lock" }))
                Assert.Equal(HttpStatusCode.Conflict, offline.StatusCode);

            var revoke = $"cloud/v1/devices/{identity.DeviceId}/revoke";
            using (var denied = await Post(revoke, other))
                Assert.Equal(HttpStatusCode.NotFound, denied.StatusCode);
            using (var revoked = await Post(revoke, owner))
                Assert.Equal(HttpStatusCode.NoContent, revoked.StatusCode);
            await agent.ConnectAsync(token);
            Assert.False(agent.Relay.IsAuthenticated);
            Assert.Equal(ConnectionPhase.Error, agent.Relay.Phase);
            Assert.Equal(RelayCloseReason.InvalidCredentials, agent.Relay.LastError);
            Assert.Equal(1, workstation.Calls);
        }
        finally { credentials.Delete(); }
    }

    private static string Required(string name) => Environment.GetEnvironmentVariable(name) is { Length: > 0 } value
        ? value : throw new InvalidOperationException("Missing isolated Cloud integration configuration.");
}
