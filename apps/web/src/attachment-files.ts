// Attachment file normalization: a picture must go out as a picture,
// whatever format the phone produced. Camera/picker files arrive as
// HEIC/HEIF/AVIF/BMP/TIFF, sometimes with no extension at all; the
// server + vision models only reliably take png/jpeg/gif/webp, so
// anything else image-shaped is decoded and re-encoded to JPEG here
// when the browser can decode it. If it cannot, the original goes up
// and the server still stores it as kind=image (never as a file).

export const IMAGE_EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  ico: 'image/x-icon',
  apng: 'image/png',
};

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

/** Formats the server stores as-is and vision models accept. */
const PASSTHROUGH = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);

export function fileExtension(name: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
  return match ? match[1].toLowerCase() : '';
}

/** Image extension for a file, from its name or its MIME type. */
export function imageExtensionOf(file: { name: string; type: string }): string | null {
  const ext = fileExtension(file.name);
  if (ext in IMAGE_EXT_MIME) return ext;
  const byMime = MIME_EXT[file.type.toLowerCase()];
  if (byMime) return byMime;
  if (file.type.toLowerCase().startsWith('image/')) return 'jpg';
  return null;
}

export function isImageFile(file: { name: string; type: string }): boolean {
  return imageExtensionOf(file) !== null;
}

/** True when the file should be re-encoded to JPEG before upload. */
export function needsImageConversion(file: { name: string; type: string }): boolean {
  const ext = imageExtensionOf(file);
  if (!ext) return false;
  // Name has no usable image extension (camera temp files): the
  // server keys kind off the name, so it must be fixed up.
  if (!(fileExtension(file.name) in IMAGE_EXT_MIME)) return true;
  return !PASSTHROUGH.has(ext);
}

function baseName(name: string): string {
  const trimmed = name.trim() || '图片';
  return trimmed.replace(/\.[A-Za-z0-9]{1,8}$/, '') || '图片';
}

async function decodeToJpeg(file: File): Promise<File | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.92),
    );
    if (!blob) return null;
    return new File([blob], `${baseName(file.name)}.jpg`, { type: 'image/jpeg' });
  } catch {
    return null;
  }
}

/**
 * Return the file to upload: images in odd formats become JPEG,
 * extension-less images get a proper name, everything else is
 * untouched.
 */
export async function normalizeAttachmentFile(file: File): Promise<File> {
  if (!needsImageConversion(file)) return file;
  const converted = await decodeToJpeg(file);
  if (converted) return converted;
  // Browser cannot decode it (e.g. HEIC in some WebViews): keep the
  // original bytes but make sure the name carries the image
  // extension so the server classifies it as an image, not a file.
  const ext = imageExtensionOf(file) ?? 'jpg';
  if (fileExtension(file.name) === ext) return file;
  return new File([file], `${baseName(file.name)}.${ext}`, {
    type: IMAGE_EXT_MIME[ext] ?? file.type,
  });
}
