import { execFileSync } from 'node:child_process';

// A release build is a clean checkout at the v<version> tag. Every other build
// is local: its bundled installers may replace earlier Co² plugin registrations
// (an older dist directory, a checkout or GitHub), so installing a newer local
// build always updates the Codex and Claude Code plugins it carries.
// CO2_BUILD_RELEASE=1 forces a release build and CO2_BUILD_RELEASE=0 a local one.
export function buildOrigin(root, version, env = process.env) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let commit = null, tags = [], dirty = true;
  try {
    commit = git(['rev-parse', '--short=7', 'HEAD']);
    tags = git(['tag', '--points-at', 'HEAD']).split('\n').filter(Boolean);
    dirty = git(['status', '--porcelain', '--untracked-files=no']) !== '';
  } catch {} // A source export without git history builds locally.
  if (!['0', '1', undefined].includes(env.CO2_BUILD_RELEASE)) throw new Error('CO2_BUILD_RELEASE must be 0 or 1');
  const release = env.CO2_BUILD_RELEASE ? env.CO2_BUILD_RELEASE === '1' : tags.includes('v' + version) && !dirty;
  return { local: !release, commit, dirty };
}

export function describeBuildOrigin(origin) {
  return origin.local
    ? `LOCAL build (${origin.commit ?? 'no git'}${origin.dirty ? ', uncommitted changes' : ''}): bundled installers replace earlier Co² plugin registrations. Not for distribution.`
    : 'Release build: bundled installers keep existing plugin registrations.';
}
