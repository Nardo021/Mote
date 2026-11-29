using System.IO;
using System.Net;
using System.Net.Http;
using Mote.Windows.Cloud;
using System.Net.WebSockets;

namespace Mote.Windows.Networking;

public sealed class WebSocketTransport : IMessageTransport, IAsyncDisposable
{
    internal static readonly TimeSpan CloseHandshakeBudget = TimeSpan.FromSeconds(2);

    internal static readonly TimeSpan IoBudget = TimeSpan.FromSeconds(8);

    private ClientWebSocket? _socket;
    private HttpMessageInvoker? _cloudInvoker;
    private readonly CloudSocketPolicy? _cloud;
    private readonly Func<SocketsHttpHandler>? _cloudHandlerFactory;
    private bool _firstFrameSent;

    public WebSocketTransport() { }
    internal WebSocketTransport(CloudSocketPolicy cloud, Func<SocketsHttpHandler>? handlerFactory = null)
    {
        _cloud = cloud;
        _cloudHandlerFactory = handlerFactory;
    }

    public async Task ConnectAsync(Uri uri, CancellationToken cancellationToken)
    {
        _cloud?.RequireUri(uri);
        await CloseAsync(reason: null, cancellationToken).ConfigureAwait(false);
        var socket = new ClientWebSocket();
        HttpMessageInvoker? invoker = null;
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        budget.CancelAfter(IoBudget);
        try
        {
            if (_cloud is null)
                await socket.ConnectAsync(uri, budget.Token).ConfigureAwait(false);
            else
            {
                socket.Options.SetRequestHeader("Authorization", _cloud.Authorization);
                socket.Options.CollectHttpResponseDetails = true;
                var handler = _cloudHandlerFactory?.Invoke() ?? new SocketsHttpHandler();
                handler.AllowAutoRedirect = false;
                handler.UseCookies = false;
                invoker = new HttpMessageInvoker(handler);
                await socket.ConnectAsync(uri, invoker, budget.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            socket.Dispose();
            invoker?.Dispose();
            throw new TransportException(TransportFailure.Closed, "The relay connection timed out.");
        }
        catch (WebSocketException) when (_cloud is not null)
        {
            var reason = socket.HttpStatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.NotFound
                ? RelayCloseReason.InvalidCredentials : RelayCloseReason.SocketError;
            socket.Dispose();
            invoker?.Dispose();
            throw new TransportException(TransportFailure.Closed, "Cloud connection was rejected.", reason);
        }
        catch
        {
            socket.Dispose();
            invoker?.Dispose();
            throw;
        }

        _cloudInvoker = invoker;
        _firstFrameSent = false;
        _socket = socket;
    }

    public async Task SendAsync(ReadOnlyMemory<byte> payload, CancellationToken cancellationToken)
    {
        var socket = OpenSocket();
        if (_cloud is not null && !_firstFrameSent) _cloud.RequireFirstFrame(payload.Span);
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        budget.CancelAfter(IoBudget);
        try
        {
            await socket.SendAsync(payload, WebSocketMessageType.Text, endOfMessage: true, budget.Token)
                .ConfigureAwait(false);
            _firstFrameSent = true;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new TransportException(TransportFailure.Closed, "The relay connection timed out.");
        }
    }

    public async Task<byte[]> ReceiveAsync(CancellationToken cancellationToken)
    {
        var socket = OpenSocket();
        using var buffer = new MemoryStream();
        var chunk = new byte[8 * 1024];
        while (true)
        {
            WebSocketReceiveResult result;
            try
            {
                result = await socket.ReceiveAsync(chunk, cancellationToken).ConfigureAwait(false);
            }
            catch (WebSocketException)
            {
                throw new TransportException(
                    TransportFailure.Closed,
                    "The relay socket closed.",
                    RelayCloseReason.SocketError);
            }

            if (result.MessageType == WebSocketMessageType.Close)
            {
                throw new TransportException(
                    TransportFailure.Closed,
                    "The relay socket closed.",
                    _cloud is not null ? CloudSocketPolicy.CloseReason(socket.CloseStatus) : socket.CloseStatusDescription);
            }

            if (_cloud is not null && (result.MessageType != WebSocketMessageType.Text || buffer.Length + result.Count > 8192))
                throw new TransportException(TransportFailure.Closed, "Invalid Cloud device frame.", RelayCloseReason.SocketError);
            buffer.Write(chunk, 0, result.Count);
            if (result.EndOfMessage)
            {
                return buffer.ToArray();
            }
        }
    }

    public async Task CloseAsync(string? reason, CancellationToken cancellationToken)
    {
        var socket = _socket;
        var invoker = _cloudInvoker;
        _socket = null;
        _cloudInvoker = null;
        _firstFrameSent = false;
        if (socket is null)
        {
            invoker?.Dispose();
            return;
        }

        using var budget = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        budget.CancelAfter(CloseHandshakeBudget);
        try
        {
            if (socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
            {
                await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, reason, budget.Token)
                    .ConfigureAwait(false);
            }
        }
        catch (Exception exception) when (exception is WebSocketException or OperationCanceledException or ObjectDisposedException)
        {
            // A peer that never finishes the close handshake must not block pairing or disconnect.
        }
        finally
        {
            socket.Dispose();
            invoker?.Dispose();
        }
    }

    public async ValueTask DisposeAsync()
    {
        await CloseAsync(reason: null, CancellationToken.None).ConfigureAwait(false);
    }

    private ClientWebSocket OpenSocket() =>
        _socket ?? throw new TransportException(TransportFailure.NotConnected, "The relay socket is not connected.");
}
