import { projectCode } from './preview-markup.mjs';

// Shared by the authenticated manager, the host and the browser export picker.
// Missing preferences on an older installation mean all options are enabled.
export const DEFAULT_EXPORT_POLICY = Object.freeze({
  formats: Object.freeze(['html', 'md', 'agent']),
  attachments: Object.freeze(['image', 'document', 'spreadsheet', 'presentation', 'archive', 'media', 'code', 'other']),
});

export function exportPolicy(value = DEFAULT_EXPORT_POLICY) {
  if (value === DEFAULT_EXPORT_POLICY) return value;
  const result = {};
  if (!value || Object.keys(value).length !== 2) throw Error('导出设置无效');
  for (const [group, supported] of Object.entries(DEFAULT_EXPORT_POLICY)) {
    const choices = value[group];
    if (!Array.isArray(choices) || choices.length > supported.length) throw Error('导出设置无效');
    const allowed = supported.filter(option => choices.includes(option));
    if (allowed.length !== choices.length) throw Error('导出设置无效');
    result[group] = Object.freeze(allowed);
  }
  return Object.freeze(result);
}

export const fileDestination = (policy, format) => ['md', 'html'].includes(format) && policy.formats.includes(format);

// Use the host's structured metadata, never a Markdown label or a client path.
// An uploaded image can have both a preview and a downloadable original.
export function attachmentType(ref, image = false) {
  const name = ref.name ?? '';
  if (image || ref.previewImageId || ref.kind === 'image' || /\.(png|jpe?g|webp|gif|svg|avif|heic|heif|bmp|tiff?|ico)$/i.test(name)) return 'image';
  if (['xlsx', 'table'].includes(ref.kind) || /\.(xlsx?|xlsm|csv|tsv|ods|numbers)$/i.test(name)) return 'spreadsheet';
  if (ref.kind === 'pptx' || /\.(pptx?|pptm|odp|keynote)$/i.test(name)) return 'presentation';
  if (['video', 'audio'].includes(ref.kind) || /\.(mp[34]|m4[av]|mov|webm|mkv|avi|ogg|wav|aac|flac|opus)$/i.test(name)) return 'media';
  if (/\.(zip|7z|rar|tar|t?gz|bz2|tbz2?|xz|txz|zst|lz4)$/i.test(name)) return 'archive';
  if (projectCode(name)) return 'code';
  if (['text', 'pdf', 'docx', 'markdown'].includes(ref.kind) || /\.(pdf|docx?|docm|rtf|txt|md|markdown|odt|epub|pages|rst|tex|log)$/i.test(name)) return 'document';
  return 'other';
}

export function allowsAttachment(policy, ref, image = false) {
  return !ref.preview && policy.attachments.includes(attachmentType(ref, image));
}
