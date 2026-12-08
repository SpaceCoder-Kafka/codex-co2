// Claude Code's structured user image blocks already contain the bytes. Never
// infer an attachment from text, a local path or a remote URL. Keep the bytes
// inside the host provider; the host protocol publishes opaque refs only.
// Built-in modules only, so the session plugin can ship this on its own.
export const MAX_CLAUDE_IMAGE_BYTES = 8 * 1024 * 1024;
export const CLAUDE_IMAGE_EXTENSIONS = Object.freeze({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' });

function imageMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function nativeImageParts(content) {
  if (!Array.isArray(content)) return [];
  const images = [];
  for (const part of content) {
    const source = part?.type === 'image' && part.source;
    if (source?.type !== 'base64' || !Object.hasOwn(CLAUDE_IMAGE_EXTENSIONS, source.media_type)
      || typeof source.data !== 'string' || !source.data.length
      || source.data.length > Math.ceil(MAX_CLAUDE_IMAGE_BYTES / 3) * 4
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(source.data)) continue;
    const bytes = Buffer.from(source.data, 'base64');
    if (bytes.length > MAX_CLAUDE_IMAGE_BYTES || bytes.toString('base64') !== source.data || imageMime(bytes) !== source.media_type) continue;
    images.push({ type: 'image', mime: source.media_type, bytes });
    if (images.length === 8) break;
  }
  return images;
}
