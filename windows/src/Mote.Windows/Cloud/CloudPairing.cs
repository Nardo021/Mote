using System.Buffers.Binary;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Mote.Windows.Security;

namespace Mote.Windows.Cloud;

// Trusted configuration only. Never construct this from QR contents or a Relay setting.
public sealed class CloudOrigin
{
    public Uri Uri { get; }
    public CloudOrigin(Uri origin)
    {
        ArgumentNullException.ThrowIfNull(origin);
        if (!origin.IsAbsoluteUri || origin.Scheme != "https" ||
            string.IsNullOrEmpty(origin.IdnHost) || origin.UserInfo.Length != 0 ||
            origin.AbsolutePath != "/" || origin.Query.Length != 0 || origin.Fragment.Length != 0)
            throw new ArgumentException("Invalid Cloud HTTPS origin.");
        Uri = new Uri(origin.GetLeftPart(UriPartial.Authority) + "/");
    }

    internal Uri Create => new(Uri, "cloud/v1/pairings");
    internal Uri Status(string ticketId)
    {
        if (!CloudProof.IsUuid(ticketId)) throw new ArgumentException("Invalid Cloud ticket.");
        return new Uri(Uri, $"cloud/v1/pairings/{ticketId}/status");
    }
    public Uri DeviceSocket(string deviceId)
    {
        if (!CloudProof.IsUuid(deviceId)) throw new ArgumentException("Invalid Cloud device.");
        return new UriBuilder(new Uri(Uri, $"cloud/v1/ws/device/{deviceId}")) { Scheme = "wss" }.Uri;
    }
    public string CredentialTarget => "me.yanze.mote/cloud/" + CloudProof.Digest(Uri.AbsoluteUri);
}

internal static class CloudProof
{
    internal static bool IsUuid(string? value) => value is not null &&
        Regex.IsMatch(value, @"\A[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\z");
    internal static bool IsProof(string? value) => value is { Length: >= 32 and <= 128 } &&
        value.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');
    internal static string NewProof() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
        .TrimEnd('=').Replace('+', '-').Replace('/', '_');
    internal static string Digest(string value) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    internal static string Code(string ticket, string claim) =>
        (BinaryPrimitives.ReadUInt32BigEndian(SHA256.HashData(
            Encoding.UTF8.GetBytes($"mote-cloud-pair-code:\0{ticket}:\0{claim}"))) % 1_000_000)
        .ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
}

public enum CloudPairingStatus { Pending, Approved, Rejected, Expired, Unavailable }
public sealed class CloudPairingException : Exception
{
    public CloudPairingException(string message) : base(message) { }
}

internal sealed record CloudRegistration(string DeviceId, string DeviceName, string DeviceCredentialHash, string PollSecretHash);
internal sealed record CloudTicket(string TicketId, string ClaimSecret, string VerificationCode, long ExpiresAtMs)
{
    public override string ToString() => "Cloud pairing ticket";
}
internal interface ICloudPairingTransport
{
    Task<CloudTicket> CreateAsync(CloudRegistration registration, CancellationToken cancellationToken);
    Task<CloudPairingStatus> PollAsync(string ticketId, string pollSecret, CancellationToken cancellationToken);
}

internal sealed class CloudPairingTransport : ICloudPairingTransport, IDisposable
{
    private readonly CloudOrigin _origin;
    private readonly HttpClient _http;

    public CloudPairingTransport(CloudOrigin origin) : this(origin, new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
    }) { }

    // Test handler only. Production owns the configured handler above.
    internal CloudPairingTransport(CloudOrigin origin, HttpMessageHandler handler)
    {
        _origin = origin;
        _http = new HttpClient(handler);
    }

    public async Task<CloudTicket> CreateAsync(CloudRegistration registration, CancellationToken cancellationToken)
    {
        using var body = await PostAsync(_origin.Create, new
        {
            deviceId = registration.DeviceId,
            deviceName = registration.DeviceName,
            platform = "windows",
            deviceCredentialHash = registration.DeviceCredentialHash,
            pollSecretHash = registration.PollSecretHash,
        }, 201, cancellationToken).ConfigureAwait(false);
        return new CloudTicket(
            StringField(body.RootElement, "ticketId"),
            StringField(body.RootElement, "claimSecret"),
            StringField(body.RootElement, "verificationCode"),
            body.RootElement.TryGetProperty("expiresAtMs", out var expires) && expires.TryGetInt64(out var ms)
                ? ms : throw InvalidResponse());
    }

    public async Task<CloudPairingStatus> PollAsync(string ticketId, string pollSecret, CancellationToken cancellationToken)
    {
        using var body = await PostAsync(_origin.Status(ticketId), new { pollSecret }, 200, cancellationToken)
            .ConfigureAwait(false);
        return StringField(body.RootElement, "status") switch
        {
            "pending" => CloudPairingStatus.Pending,
            "approved" => CloudPairingStatus.Approved,
            "rejected" => CloudPairingStatus.Rejected,
            "expired" => CloudPairingStatus.Expired,
            _ => throw InvalidResponse(),
        };
    }

    private async Task<JsonDocument> PostAsync(Uri uri, object body, int expected, CancellationToken cancellationToken)
    {
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        budget.CancelAfter(TimeSpan.FromSeconds(15));
        using var request = new HttpRequestMessage(HttpMethod.Post, uri)
        {
            Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json"),
        };
        try
        {
            using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, budget.Token)
                .ConfigureAwait(false);
            if ((int)response.StatusCode != expected)
                throw new CloudPairingException($"Cloud pairing request rejected (HTTP {(int)response.StatusCode}).");
            const int limit = 4096;
            if (response.Content.Headers.ContentLength > limit) throw InvalidResponse();
            using var stream = await response.Content.ReadAsStreamAsync(budget.Token).ConfigureAwait(false);
            using var bytes = new MemoryStream();
            var buffer = new byte[1024];
            int count;
            while ((count = await stream.ReadAsync(buffer.AsMemory(), budget.Token).ConfigureAwait(false)) > 0)
            {
                if (bytes.Length + count > limit) throw InvalidResponse();
                bytes.Write(buffer, 0, count);
            }
            var doc = JsonDocument.Parse(bytes.ToArray());
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                doc.Dispose();
                throw InvalidResponse();
            }
            return doc;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new CloudPairingException("Cloud pairing request timed out.");
        }
        catch (Exception error) when (error is HttpRequestException or IOException or JsonException or InvalidOperationException)
        {
            throw InvalidResponse();
        }
    }

    private static string StringField(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String &&
        value.GetString() is string text ? text : throw InvalidResponse();
    private static CloudPairingException InvalidResponse() => new("Cloud pairing response or transport invalid.");
    public void Dispose() => _http.Dispose();
}

// Store identity + credential as ONE Credential Manager item. Never use legacy
// Self-host TargetName, and never place this payload in settings.json.
internal sealed record CloudDeviceIdentity(string DeviceId, string Credential)
{
    public override string ToString() => "Cloud device identity";
}

internal sealed class CloudIdentityStore
{
    private readonly CloudOrigin _origin;
    private readonly ICredentialStore _store;
    public CloudIdentityStore(CloudOrigin origin) : this(origin, new WindowsCredentialStore(origin.CredentialTarget)) { }
    internal CloudIdentityStore(CloudOrigin origin, ICredentialStore store) { _origin = origin; _store = store; }
    public CloudDeviceIdentity? Read()
    {
        var raw = _store.Read();
        if (raw is null) return null;
        try
        {
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object &&
                root.GetProperty("origin").GetString() == _origin.Uri.AbsoluteUri &&
                root.GetProperty("deviceId").GetString() is string id && CloudProof.IsUuid(id) &&
                root.GetProperty("credential").GetString() is string proof && CloudProof.IsProof(proof))
                return new CloudDeviceIdentity(id, proof);
        }
        catch (Exception e) when (e is JsonException or KeyNotFoundException or InvalidOperationException) { }
        throw new CloudPairingException("Saved Cloud identity is unreadable. Explicit recovery required.");
    }

    public void SaveApproved(CloudDeviceIdentity identity)
    {
        if (!CloudProof.IsUuid(identity.DeviceId) || !CloudProof.IsProof(identity.Credential))
            throw new CloudPairingException("Invalid Cloud device identity.");
        var existing = Read();
        if (existing is not null && existing != identity)
            throw new CloudPairingException("A Cloud identity already exists. Refusing replacement.");
        _store.Save(JsonSerializer.Serialize(new
        {
            origin = _origin.Uri.AbsoluteUri, deviceId = identity.DeviceId, credential = identity.Credential,
        }));
        if (Read() != identity)
            throw new CloudPairingException("Cloud identity could not be verified after saving.");
    }
}

internal sealed record CloudPairingDisplay(string QrPayload, string VerificationCode, long ExpiresAtMs)
{
    public override string ToString() => "Cloud pairing display";
}

// One attempt at a time, no background retry. An uncertain request is not a
// success. Keep approved proof in memory until persistence is verified.
// Cancellation is local only; the server ticket may still be approved.
internal sealed class CloudPairingCoordinator
{
    private readonly ICloudPairingTransport _transport;
    private readonly CloudIdentityStore _store;
    private readonly TimeProvider _clock;
    private readonly SemaphoreSlim _mutex = new(1, 1);
    private Pending? _pending;
    private sealed record Pending(CloudTicket Ticket, string DeviceId, string DeviceCredential, string PollSecret)
    {
        public override string ToString() => "Cloud pairing attempt";
    }
    public CloudPairingCoordinator(ICloudPairingTransport transport, CloudIdentityStore store, TimeProvider? clock = null)
    {
        _transport = transport; _store = store; _clock = clock ?? TimeProvider.System;
    }

    public async Task<CloudPairingDisplay> BeginAsync(string deviceName, CancellationToken cancellationToken = default)
    {
        await _mutex.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_pending is not null || _store.Read() is not null)
                throw new CloudPairingException("Cloud pairing already exists.");
            if (string.IsNullOrWhiteSpace(deviceName) || deviceName.Length > 120 || deviceName.Trim() != deviceName)
                throw new CloudPairingException("Invalid device name.");
            var id = Guid.NewGuid().ToString("D");
            var device = CloudProof.NewProof();
            var poll = CloudProof.NewProof();
            var ticket = await _transport.CreateAsync(new CloudRegistration(
                id, deviceName, CloudProof.Digest(device), CloudProof.Digest(poll)), cancellationToken).ConfigureAwait(false);
            var now = _clock.GetUtcNow().ToUnixTimeMilliseconds();
            // Allow small server clock skew in the upper bound, never display expired claims.
            if (!CloudProof.IsUuid(ticket.TicketId) || !CloudProof.IsProof(ticket.ClaimSecret) ||
                ticket.VerificationCode != CloudProof.Code(ticket.TicketId, ticket.ClaimSecret) ||
                ticket.ExpiresAtMs <= now || ticket.ExpiresAtMs > now + 330_000)
                throw new CloudPairingException("Invalid Cloud pairing ticket.");
            _pending = new Pending(ticket, id, device, poll);
            return new CloudPairingDisplay(JsonSerializer.Serialize(new
            {
                type = "mote-cloud-pairing", version = 1, ticketId = ticket.TicketId,
                claimSecret = ticket.ClaimSecret,
            }), ticket.VerificationCode, ticket.ExpiresAtMs);
        }
        finally { _mutex.Release(); }
    }

    public async Task<CloudPairingStatus> PollAsync(CancellationToken cancellationToken = default)
    {
        await _mutex.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var pending = _pending ?? throw new CloudPairingException("No Cloud pairing attempt.");
            // Poll even after the local deadline: approval might have won immediately before expiry.
            var status = await _transport.PollAsync(pending.Ticket.TicketId, pending.PollSecret, cancellationToken)
                .ConfigureAwait(false);
            if (status == CloudPairingStatus.Approved)
            {
                _store.SaveApproved(new CloudDeviceIdentity(pending.DeviceId, pending.DeviceCredential));
                _pending = null;
            }
            else if (status is CloudPairingStatus.Expired or CloudPairingStatus.Rejected)
                _pending = null;
            return status;
        }
        finally { _mutex.Release(); }
    }
}
