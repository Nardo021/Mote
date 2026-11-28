using System.Net.WebSockets;
using System.Text;
using Mote.Windows.Networking;
using Mote.Windows.Protocol;

namespace Mote.Windows.Cloud;

// Immutable per-connection identity; only the trusted Cloud origin can receive it.
// This is a transport building block, not yet composed into the running Agent.
internal sealed class CloudSocketPolicy
{
    private readonly CloudDeviceIdentity _identity;
    private readonly Uri _uri;

    public CloudSocketPolicy(CloudOrigin origin, CloudDeviceIdentity identity)
    {
        if (!CloudProof.IsUuid(identity.DeviceId) || !CloudProof.IsProof(identity.Credential))
            throw new CloudPairingException("Invalid Cloud device identity.");
        _identity = identity;
        _uri = origin.DeviceSocket(identity.DeviceId);
    }

    internal string Authorization => "Bearer " + _identity.Credential;
    internal Uri DeviceUri => _uri;

    internal void RequireUri(Uri uri)
    {
        if (!uri.IsAbsoluteUri || uri.AbsoluteUri != _uri.AbsoluteUri)
            throw new CloudPairingException("Unexpected Cloud socket destination.");
    }

    internal void RequireFirstFrame(ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length > 8192)
            throw new CloudPairingException("Invalid Cloud authentication frame.");
        try
        {
            var parsed = ProtocolCodec.Parse(new UTF8Encoding(false, true).GetString(bytes));
            if (parsed.Frame is AuthFrame auth && auth.DeviceId == _identity.DeviceId &&
                auth.Credential == _identity.Credential && auth.Platform == "windows" &&
                auth.Actions is { Count: 1 } && auth.Actions[0] == "lock") return;
        }
        catch (DecoderFallbackException) { }
        throw new CloudPairingException("Invalid Cloud authentication frame.");
    }

    internal static string CloseReason(WebSocketCloseStatus? status) => status switch
    {
        (WebSocketCloseStatus)4401 => RelayCloseReason.InvalidCredentials,
        (WebSocketCloseStatus)4409 => RelayCloseReason.Superseded,
        (WebSocketCloseStatus)4408 => RelayCloseReason.AuthTimeout,
        _ => RelayCloseReason.SocketError,
    };
}
