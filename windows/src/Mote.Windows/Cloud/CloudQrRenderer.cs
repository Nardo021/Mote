using System.IO;
using System.Windows.Media.Imaging;
using QRCoder;

namespace Mote.Windows.Cloud;

internal static class CloudQrRenderer
{
    // Entirely local QR generation. No clipboard, external API or disk file.
    internal static BitmapSource Render(CloudPairingDisplay display)
    {
        using var generator = new QRCodeGenerator();
        using var data = generator.CreateQrCode(display.QrPayload, QRCodeGenerator.ECCLevel.M);
        using var png = new PngByteQRCode(data);
        using var stream = new MemoryStream(png.GetGraphic(6, drawQuietZones: true));
        var image = new BitmapImage();
        image.BeginInit();
        image.CacheOption = BitmapCacheOption.OnLoad;
        image.StreamSource = stream;
        image.EndInit();
        image.Freeze();
        return image;
    }
}
