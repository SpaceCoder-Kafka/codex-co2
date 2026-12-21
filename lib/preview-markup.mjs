// Shared by the host and the browser. Recognizing markup never authorizes a
// read. Keep Markdown's normal handling of examples, math and link labels.
// Include source types even when the ordinary attachment renderer would
// otherwise treat an unfamiliar extension as a downloadable binary.
const extensions = new Set((
  'js mjs cjs jsx mjsx cjsx ts mts cts tsx mtsx ctsx vue svelte astro html htm css scss sass less ' +
  'py pyi pyx rb rs go java kt kts swift dart c h cc hh cpp hpp cxx hxx c++ h++ cs m mm php ' +
  'sh zsh bash fish pl lua r scala groovy gradle proto graphql gql ps1 cmd bat cmake ex exs fs fsx clj hs ' +
  'sql zig jl elm erl hrl nix tf tfvars sol v vhd vhdl asm s pas diff patch ' +
  'xml json json5 jsonc yaml yml toml ini cfg conf config properties lock xcconfig csproj plist pbxproj ' +
  'gemspec podspec bazel bzl sln props targets hcl envrc'
).split(' '));
const buildName = /^(?:dockerfile(?:\..+)?|makefile|cmakelists\.txt|gemfile|rakefile|procfile|podfile|go\.(?:mod|sum|work)|\.gitignore|\.gitattributes|\.dockerignore|\.editorconfig|\.prettierrc|\.eslintrc|\.babelrc|\.zshrc|\.bashrc|\.profile)$/i;
export const projectCode = file => {
  const name = file.split(/[\\/]/).pop();
  const dot = name.lastIndexOf('.');
  return dot >= 0 && extensions.has(name.slice(dot + 1).toLowerCase()) || buildName.test(name);
};

export function sourceLink(url) {
  const match = /^(?:file:(?=\/(?!\/)|\/\/\/(?!\/))(?:\/\/)?)?([^?#]+)(?:#L([1-9]\d{0,8}))?$/i.exec(url);
  if (!match || url.length > 4100 || !/^(?:\/(?!\/)|[a-z]:(?:\/|%5c))/i.test(match[1])) return null;
  try {
    const file = decodeURIComponent(match[1]);
    if (!projectCode(file) || /[\x00-\x1f]/.test(file)) return null;
    return { path: match[1], ...(match[2] && { line: Number(match[2]) }) };
  } catch { return null; }
}

const start = '\ue200visualize\ue202';
export function installPreviewMarkup(parser) {
  const allowed = parser.validateLink;
  parser.validateLink = url => allowed(url) || (/^file:\//i.test(url) && Boolean(sourceLink(url)));
  // A visualization occupies its own line. The inline parser must not treat
  // underscores or brackets in its JSON path as Markdown formatting.
  parser.block.ruler.before('paragraph', 'co2_visual', (state, line, end, silent) => {
    const pos = state.bMarks[line] + state.tShift[line];
    if (!state.src.startsWith(start, pos) || state.sCount[line] - state.blkIndent >= 4) return false;
    const raw = state.src.slice(pos, state.eMarks[line]).trimEnd();
    if (silent) return true;
    const token = state.push('co2_visual', '', 0);
    token.map = [line, line + 1]; token.content = raw;
    if (raw.length <= 8192 && raw.endsWith('\ue201')) {
      try {
        const spec = JSON.parse(raw.slice(start.length, -1));
        if (spec && typeof spec.path === 'string' && spec.path.length <= 4096 && !/[\x00-\x1f]/.test(spec.path)
          && /\.html?$/i.test(spec.path) && (spec.mode === undefined || spec.mode === 'wide')
          && (spec.title === undefined || typeof spec.title === 'string')
          && Object.keys(spec).every(k => ['path','mode','title'].includes(k))) token.meta = spec;
      } catch { /* A malformed or streaming marker has no file capability. */ }
    }
    state.line = line + 1;
    return true;
  }, { alt: ['paragraph'] });
}
