# Images

Makes thumbnails and previews of uploaded images, and removes their metadata (EXIF, GPS). It runs on [sharp](https://sharp.pixelplumbing.com/) and treats every input as untrusted.

## What it does

- **Two renditions.** `thumb` (fits 256 × 256) and `preview` (fits 1600 × 1600). Both are WebP, upright and without metadata. An image is never enlarged.
- **A clean original.** A JPEG, PNG or WebP with EXIF, XMP, IPTC, Photoshop data or comments also gets a copy without it (`stripped`).
- **The copy keeps the format.** JPEG and lossy WebP are re-encoded at quality 90. A lossless original stays lossless.
- **Checks before decoding.** The type is read from the bytes, and the pixel count from the header.
- **Refusals say why.** `ImageRejectedError` carries a `reason`: `pixels`, `size`, `format`, `timeout` or `invalid`.
- **It knows nothing of storage or tenants.** The module that stores the files calls it.

## Use it

Import `ImagesModule` and inject `ImageProcessor`.

```ts
import { ImageProcessor, ImageRejectedError } from '../../modules/images/image-processor.js';
import { ImagesModule } from '../../modules/images/images.module.js';
```

```ts
const { renditions, stripped } = await this.images.process(bytes);
await this.disk.put(thumbKey, renditions.thumb.data, {
  contentType: renditions.thumb.contentType,
});
```

For a file stored alone (a logo, a profile picture), `strip(bytes, maxPixels?)` returns only the clean copy, or nothing when there is nothing to remove. When you convert inside a request, pass `PICTURE_MAX_PIXELS` (16,000,000).

`isProcessable(contentType)` (`renditions.js`) says whether a type gets renditions.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `IMAGE_MAX_PIXELS` | `50000000` | The most pixels (width × height) of one frame. |
| `IMAGE_TIMEOUT_MS` | `30000` | The longest one conversion may run. |
| `IMAGE_STRIP_ORIGINALS` | `on` | `off` keeps originals byte for byte; renditions are still stripped. |

## Limits

- **Types:** JPEG, PNG, WebP and GIF, whatever the file is called. SVG, AVIF and HEIC are not processed.
- **Size:** at most 64 MiB is loaded. A damaged or truncated file is refused.
- **Originals that keep their metadata:** an animated image (APNG too), a 16-bit image and a GIF.
- **Growth:** a clean copy over four times the original (plus 64 KiB) is refused with `size`.
- **Memory:** about 4 bytes per pixel while one image is converted.
- **sharp loads on the first image**, not at boot. A platform without its binary fails that job, not the app.

## Remove it

`pnpm module:remove images` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Attachments and branding use it, so remove them first, and whatever uses those. The dry run prints the order.
