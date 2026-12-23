import { createContentMarkdown } from './markdown-parser.mjs';

export const markdown = createContentMarkdown();

// Keep the exact source consumed by the pinned parser, including reference-style
// links. A token's ordinal is meaningful only in the same grammar as the guest.
for (const [ruleName, tokenType] of [['link', 'link_open'], ['image', 'image']]) {
  const ruler = markdown.inline.ruler;
  const original = ruler.__rules__.find(rule => rule.name === ruleName).fn;
  ruler.at(ruleName, (state, silent) => {
    if (silent) return original(state, silent);
    const start = state.pos, count = state.tokens.length;
    if (!original(state, false)) return false;
    const token = state.tokens.slice(count).find(t => t.type === tokenType);
    const labelEnd = state.md.helpers.parseLinkLabel(state, start + (ruleName === 'image' ? 1 : 0), ruleName === 'link');
    if (token && labelEnd >= 0) {
      token.meta ??= {};
      token.meta.importLabel = state.src.slice(start, labelEnd + 1);
      token.meta.importTail = state.src.slice(labelEnd + 1, state.pos);
    }
    return true;
  });
}

export function markdownRefs(text) {
  const refs = { image: [], link: [] };
  function visit(tokens) {
    for (const token of tokens) {
      if (token.type === 'link_open') refs.link.push(token);
      else if (token.type === 'image') refs.image.push(token);
      else if (token.children) visit(token.children);
    }
  }
  visit(markdown.parse(text, {}));
  return refs;
}

// Identical Markdown can occur in code, math, or another live link. Tag the
// candidate destinations in memory and let the parser identify the exact use.
// Reference definitions and every unbound use of them stay as originally typed.
export function rebind(text, ref, target, randomUUID = () => crypto.randomUUID()) {
  const before = markdownRefs(text);
  const token = before[ref.syntax][ref.index];
  if (!token?.meta?.importLabel) return null;
  const { importLabel, importTail } = token.meta;
  const prefix = importTail ? ']' : importLabel;
  const needle = prefix + importTail;
  const nonce = '/co2-position-' + randomUUID() + '/';
  const offsets = [];
  const probe = text.replaceAll(needle, (_, offset) => {
    offsets.push(offset);
    return prefix + '(' + nonce + offset + ')';
  });
  if (!offsets.length) return null;
  const located = markdownRefs(probe)[ref.syntax][ref.index];
  const address = located?.attrGet(ref.syntax === 'link' ? 'href' : 'src') ?? '';
  const offset = Number(address.slice(nonce.length));
  if (!address.startsWith(nonce) || !offsets.includes(offset)) return null;
  const title = token.attrGet('title');
  const suffix = title ? ' "' + title.replace(/[\\"]/g, '\\$&') + '"' : '';
  const changed = text.slice(0, offset) + prefix + '(' + target + suffix + ')' + text.slice(offset + needle.length);
  // A shortcut such as [report] can also occur in a reference definition.
  // Accept the edit only when precisely the selected destination changed.
  const after = markdownRefs(changed);
  for (const syntax of ['image', 'link']) {
    const attr = syntax === 'link' ? 'href' : 'src';
    if (after[syntax].length !== before[syntax].length || before[syntax].some((t, i) =>
      after[syntax][i].attrGet(attr) !== (t === token ? markdown.normalizeLink(target) : t.attrGet(attr)))) return null;
  }
  return changed;
}
