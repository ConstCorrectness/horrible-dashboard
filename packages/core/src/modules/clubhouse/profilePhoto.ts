/**
 * Turns whatever picture the user picks into the two JPEGs Clubhouse's
 * `/update_photo` takes since it added photo histories, sized as the 26.12.03
 * Android client sizes them (`PhotoGalleryViewModel.uploadProfilePhoto`):
 *
 * - `avatar`: the square crop Clubhouse draws as the round avatar (≤ 1280px).
 * - `full`: the whole, uncropped picture a profile opens to (≤ 2048px).
 *
 * The crop is centred, so the preview and the result are the same, and
 * re-encoding means a PNG or WebP upload never has to be recognised upstream.
 */

/** Longest edge of the square avatar crop. */
export const AVATAR_MAX = 1280;
/** Longest edge of the uncropped full-size photo. */
export const FULL_MAX = 2048;

export interface SourceRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** Output size: the rect's own size, scaled down to fit the cap, never up. */
  outW: number;
  outH: number;
}

function fit(w: number, h: number, max: number): { outW: number; outH: number } {
  const scale = Math.min(1, max / Math.max(w, h));
  return { outW: Math.max(1, Math.round(w * scale)), outH: Math.max(1, Math.round(h * scale)) };
}

/** The centred square of a `width` × `height` image, sized for the avatar part. */
export function centerSquareCrop(width: number, height: number): SourceRect {
  const side = Math.min(width, height);
  return {
    sx: Math.floor((width - side) / 2),
    sy: Math.floor((height - side) / 2),
    sw: side,
    sh: side,
    ...fit(side, side, AVATAR_MAX),
  };
}

/** The whole image, sized for the full-size part. */
export function fullImageRect(width: number, height: number): SourceRect {
  return { sx: 0, sy: 0, sw: width, sh: height, ...fit(width, height, FULL_MAX) };
}

async function encode(bitmap: ImageBitmap, r: SourceRect): Promise<Blob> {
  const canvas = new OffscreenCanvas(r.outW, r.outH);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not prepare the image');
  // JPEG has no alpha: fill first so a transparent PNG gets white, not black
  // (the Android client does the same before compressing).
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, r.outW, r.outH);
  ctx.drawImage(bitmap, r.sx, r.sy, r.sw, r.sh, 0, 0, r.outW, r.outH);
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
}

/** Decode `file` and produce the avatar crop and the full-size photo, both JPEG. */
export async function prepareProfilePhoto(file: Blob): Promise<{ avatar: Blob; full: Blob }> {
  if (!file.type.startsWith('image/')) throw new Error('Pick an image file');
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('That image could not be read (try a JPEG or PNG)');
  }
  try {
    if (bitmap.width === 0 || bitmap.height === 0) throw new Error('That image is empty');
    const avatar = await encode(bitmap, centerSquareCrop(bitmap.width, bitmap.height));
    const full = await encode(bitmap, fullImageRect(bitmap.width, bitmap.height));
    return { avatar, full };
  } finally {
    bitmap.close();
  }
}
