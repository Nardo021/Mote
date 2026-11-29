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
    internal Uri Status(string ticketId, bool cancel = false)
    {
        if (!CloudProof.IsUuid(ticketId)) throw new ArgumentException("Invalid Cloud ticket.");
        return new Uri(Uri, $"cloud/v1/pairings/{ticketId}/{(cancel ? "cancel" : "status")}");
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
    internal static bool IsPairingStart(string? value) => value is { Length: 43 } &&
        value.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');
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

// LegacyFixture is an explicit test seam for the pre-native pairing body.
// A native HTTP failure must never construct it or retry through it.
internal enum CloudPairingContract { Native, LegacyFixture }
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
    Task<CloudTicket> CreateAsync(CloudRegistration registration, string? pairingStart, CancellationToken cancellationToken);
    Task<CloudPairingStatus> PollAsync(string ticketId, string pollSecret, CancellationToken cancellationToken);
    Task<CloudPairingStatus> CancelAsync(string ticketId, string pollSecret, CancellationToken cancellationToken);
}

internal sealed class CloudPairingTransport : ICloudPairingTransport, IDisposable
{
    private readonly CloudOrigin _origin;
    private readonly CloudPairingContract _contract;
    private readonly HttpClient _http;

    public CloudPairingTransport(CloudOrigin origin) : this(origin, new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
    }, CloudPairingContract.Native) { }

    // Test handler only. Production owns the configured handler above and stays Native.
    internal CloudPairingTransport(CloudOrigin origin, HttpMessageHandler handler)
        : this(origin, handler, CloudPairingContract.Native) { }

    internal CloudPairingTransport(CloudOrigin origin, HttpMessageHandler handler, CloudPairingContract contract)
    {
        _origin = origin;
        _contract = contract;
        _http = new HttpClient(handler);
    }

    public async Task<CloudTicket> CreateAsync(CloudRegistration registration, string? pairingStart, CancellationToken cancellationToken)
    {
        object payload;
        if (_contract == CloudPairingContract.Native)
        {
            if (!CloudProof.IsPairingStart(pairingStart))
                throw new CloudPairingException("Pairing code must be the 43-character code from your iPhone.");
            payload = new
            {
                deviceId = registration.DeviceId,
                deviceName = registration.DeviceName,
                platform = "windows",
                deviceCredentialHash = registration.DeviceCredentialHash,
                pollSecretHash = registration.PollSecretHash,
                pairingStart,
            };
        }
        else if (pairingStart is not null)
        {
            throw new CloudPairingException("Legacy fixture cannot submit a native pairing code.");
        }
        else
        {
            payload = new
            {
                deviceId = registration.DeviceId,
                deviceName = registration.DeviceName,
                platform = "windows",
                deviceCredentialHash = registration.DeviceCredentialHash,
                pollSecretHash = registration.PollSecretHash,
            };
        }
        using var body = await PostAsync(_origin.Create, payload, 201, cancellationToken).ConfigureAwait(false);
        return new CloudTicket(
            StringField(body.RootElement, "ticketId"),
            StringField(body.RootElement, "claimSecret"),
            StringField(body.RootElement, "verificationCode"),
            body.RootElement.TryGetProperty("expiresAtMs", out var expires) && expires.TryGetInt64(out var ms)
                ? ms : throw InvalidResponse());
    }

    public Task<CloudPairingStatus> PollAsync(string ticketId, string pollSecret, CancellationToken cancellationToken) =>
        StatusAsync(ticketId, pollSecret, false, cancellationToken);
    public Task<CloudPairingStatus> CancelAsync(string ticketId, string pollSecret, CancellationToken cancellationToken) =>
        StatusAsync(ticketId, pollSecret, true, cancellationToken);
    private async Task<CloudPairingStatus> StatusAsync(string ticketId, string pollSecret, bool cancel, CancellationToken cancellationToken)
    {
        if (!CloudProof.IsProof(pollSecret)) throw InvalidResponse();
        using var body = await PostAsync(_origin.Status(ticketId, cancel), new { pollSecret }, 200, cancellationToken)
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
            var code = (int)response.StatusCode;
            if (code == 409 && uri == _origin.Create)
                throw new CloudPairingException("One-time pairing authorization was not accepted.");
            if (code == 429)
                throw new CloudPairingException("Cloud pairing is rate limited. Wait before trying again.");
            if (code != expected)
                throw new CloudPairingException($"Cloud pairing request rejected (HTTP {code}).");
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

internal sealed record CloudPendingIdentity(CloudTicket Ticket, string DeviceId, string DeviceCredential, string PollSecret)
{
    public override string ToString() => "Cloud pending identity";
}

internal sealed class CloudIdentityStore
{
    private readonly CloudOrigin _origin;
    private readonly ICredentialStore _store;
    public CloudIdentityStore(CloudOrigin origin) : this(origin, new WindowsCredentialStore(origin.CredentialTarget)) { }
    internal CloudIdentityStore(CloudOrigin origin, ICredentialStore store) { _origin = origin; _store = store; }

    private (CloudDeviceIdentity? Approved, CloudPendingIdentity? Pending) ReadState()
    {
        var raw = _store.Read();
        if (raw is null) return (null, null);
        try
        {
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object &&
                root.GetProperty("origin").GetString() == _origin.Uri.AbsoluteUri &&
                root.GetProperty("deviceId").GetString() is string id && CloudProof.IsUuid(id) &&
                root.GetProperty("credential").GetString() is string proof && CloudProof.IsProof(proof))
            {
                var state = root.TryGetProperty("state", out var kind) ? kind.GetString() : "approved";
                if (state == "approved") return (new CloudDeviceIdentity(id, proof), null);
                if (state == "pending" &&
                    root.GetProperty("pollSecret").GetString() is string poll && CloudProof.IsProof(poll) && poll != proof &&
                    root.GetProperty("ticketId").GetString() is string ticket && CloudProof.IsUuid(ticket) &&
                    root.GetProperty("claimSecret").GetString() is string claim && CloudProof.IsProof(claim) &&
                    root.GetProperty("verificationCode").GetString() is string code && code == CloudProof.Code(ticket, claim) &&
                    root.GetProperty("expiresAtMs").TryGetInt64(out var expires) && expires > 0)
                    return (null, new CloudPendingIdentity(new CloudTicket(ticket, claim, code, expires), id, proof, poll));
            }
        }
        catch (Exception e) when (e is JsonException or KeyNotFoundException or InvalidOperationException) { }
        throw new CloudPairingException("Saved Cloud identity is unreadable. Explicit recovery required.");
    }

    public CloudDeviceIdentity? Read() => ReadState().Approved;
    public CloudPendingIdentity? ReadPending() => ReadState().Pending;

    public void SavePending(CloudPendingIdentity pending)
    {
        var current = ReadState();
        if (current.Approved is not null || (current.Pending is not null && current.Pending != pending))
            throw new CloudPairingException("A Cloud identity or attempt already exists.");
        _store.Save(JsonSerializer.Serialize(new
        {
            state = "pending", origin = _origin.Uri.AbsoluteUri, deviceId = pending.DeviceId,
            credential = pending.DeviceCredential, pollSecret = pending.PollSecret,
            ticketId = pending.Ticket.TicketId, claimSecret = pending.Ticket.ClaimSecret,
            verificationCode = pending.Ticket.VerificationCode, expiresAtMs = pending.Ticket.ExpiresAtMs,
        }));
        if (ReadPending() != pending)
            throw new CloudPairingException("Pending Cloud identity could not be verified after saving.");
    }

    public void SaveApproved(CloudPendingIdentity pending)
    {
        var identity = new CloudDeviceIdentity(pending.DeviceId, pending.DeviceCredential);
        var current = ReadState();
        if (current.Approved == identity) return;
        if (current.Approved is not null || current.Pending != pending)
            throw new CloudPairingException("Cloud identity changed. Refusing replacement.");
        _store.Save(JsonSerializer.Serialize(new
        {
            state = "approved", origin = _origin.Uri.AbsoluteUri, deviceId = identity.DeviceId, credential = identity.Credential,
        }));
        if (Read() != identity)
            throw new CloudPairingException("Cloud identity could not be verified after saving.");
    }

    public void ClearTerminal(CloudPendingIdentity pending)
    {
        var current = ReadState();
        if (current.Approved is not null || current.Pending != pending)
            throw new CloudPairingException("Cloud identity changed. Refusing removal.");
        _store.Delete();
        var after = ReadState();
        if (after.Approved is not null || after.Pending is not null)
            throw new CloudPairingException("Cloud pairing cleanup could not be verified.");
    }
}

internal sealed record CloudPairingDisplay(string QrPayload, string VerificationCode, long ExpiresAtMs)
{
    public override string ToString() => "Cloud pairing display";
}

// Use one coordinator per origin in the existing single-instance Agent host.
// Persist before exposing the claim. Never infer rejection from local expiry.
internal sealed class CloudPairingCoordinator
{
    private readonly ICloudPairingTransport _transport;
    private readonly CloudIdentityStore _store;
    private readonly TimeProvider _clock;
    private readonly SemaphoreSlim _mutex = new(1, 1);
    public CloudPairingCoordinator(ICloudPairingTransport transport, CloudIdentityStore store, TimeProvider? clock = null)
    {
        _transport = transport; _store = store; _clock = clock ?? TimeProvider.System;
    }

    public Task<CloudPairingDisplay> BeginAsync(string deviceName, string pairingStart, CancellationToken cancellationToken = default)
    {
        if (!CloudProof.IsPairingStart(pairingStart))
            throw new CloudPairingException("Pairing code must be the 43-character code from your iPhone.");
        return BeginCore(deviceName, pairingStart, cancellationToken);
    }

    // Explicit pre-native fixture. Production onboarding never calls this, and a native rejection must not either.
    internal Task<CloudPairingDisplay> BeginLegacyFixtureAsync(string deviceName, CancellationToken cancellationToken = default) =>
        BeginCore(deviceName, null, cancellationToken);

    private async Task<CloudPairingDisplay> BeginCore(string deviceName, string? pairingStart, CancellationToken cancellationToken)
    {
        await _mutex.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_store.ReadPending() is not null || _store.Read() is not null)
                throw new CloudPairingException("Cloud pairing already exists.");
            if (string.IsNullOrWhiteSpace(deviceName) || deviceName.Length > 120 || deviceName.Trim() != deviceName)
                throw new CloudPairingException("Invalid device name.");
            var id = Guid.NewGuid().ToString("D");
            var device = CloudProof.NewProof();
            var poll = CloudProof.NewProof();
            var ticket = await _transport.CreateAsync(new CloudRegistration(
                id, deviceName, CloudProof.Digest(device), CloudProof.Digest(poll)), pairingStart, cancellationToken).ConfigureAwait(false);
            var now = _clock.GetUtcNow().ToUnixTimeMilliseconds();
            // Allow small server clock skew in the upper bound, never display expired claims.
            if (!CloudProof.IsUuid(ticket.TicketId) || !CloudProof.IsProof(ticket.ClaimSecret) ||
                ticket.VerificationCode != CloudProof.Code(ticket.TicketId, ticket.ClaimSecret) ||
                ticket.ExpiresAtMs <= now || ticket.ExpiresAtMs > now + 330_000)
                throw new CloudPairingException("Invalid Cloud pairing ticket.");
            _store.SavePending(new CloudPendingIdentity(ticket, id, device, poll));
            return Display(ticket);
        }
        finally { _mutex.Release(); }
    }

    public async Task<CloudPairingDisplay?> ResumeDisplayAsync(CancellationToken cancellationToken = default)
    {
        await _mutex.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var pending = _store.ReadPending();
            if (pending is null) return null;
            var status = await ResolveAsync(pending, false, cancellationToken).ConfigureAwait(false);
            return status == CloudPairingStatus.Pending &&
                pending.Ticket.ExpiresAtMs > _clock.GetUtcNow().ToUnixTimeMilliseconds()
                ? Display(pending.Ticket) : null;
        }
        finally { _mutex.Release(); }
    }

    public Task<CloudPairingStatus> PollAsync(CancellationToken cancellationToken = default) =>
        TransitionAsync(false, cancellationToken);
    public Task<CloudPairingStatus> CancelAsync(CancellationToken cancellationToken = default) =>
        TransitionAsync(true, cancellationToken);

    private async Task<CloudPairingStatus> TransitionAsync(bool cancel, CancellationToken cancellationToken)
    {
        await _mutex.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var pending = _store.ReadPending() ?? throw new CloudPairingException("No Cloud pairing attempt.");
            return await ResolveAsync(pending, cancel, cancellationToken).ConfigureAwait(false);
        }
        finally { _mutex.Release(); }
    }

    private async Task<CloudPairingStatus> ResolveAsync(CloudPendingIdentity pending, bool cancel, CancellationToken cancellationToken)
    {
        var status = cancel
            ? await _transport.CancelAsync(pending.Ticket.TicketId, pending.PollSecret, cancellationToken).ConfigureAwait(false)
            : await _transport.PollAsync(pending.Ticket.TicketId, pending.PollSecret, cancellationToken).ConfigureAwait(false);
        if (status == CloudPairingStatus.Approved)
            _store.SaveApproved(pending);
        else if (status is CloudPairingStatus.Expired or CloudPairingStatus.Rejected)
            _store.ClearTerminal(pending);
        return status; // Approval may win cancellation; never report a revoke.
    }

    private static CloudPairingDisplay Display(CloudTicket ticket) => new(JsonSerializer.Serialize(new
    {
        type = "mote-cloud-pairing", version = 1, ticketId = ticket.TicketId, claimSecret = ticket.ClaimSecret,
    }), ticket.VerificationCode, ticket.ExpiresAtMs);
}
