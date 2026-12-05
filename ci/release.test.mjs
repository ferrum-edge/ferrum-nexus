// node --test ci/release.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractChangelogSection,
  parseCliArgs,
  parseReleaseTag,
  releaseNotesMentionsTag,
  resolveReleaseNotes,
  verifyReleaseTag,
} from './release.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI_PATH = join(REPO_ROOT, 'ci', 'release.mjs');

function makeFixture(
  t,
  {
    version = '1.2.3',
    workspaces = ['shared', 'server', 'web'],
    workspaceDirs = ['shared', 'server', 'web'],
    workspaceVersions = {},
    compatTag = `v${version}`,
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'ferrum-nexus',
      version,
      workspaces,
    }),
  );

  for (const ws of workspaceDirs) {
    mkdirSync(join(dir, ws), { recursive: true });
    writeFileSync(
      join(dir, ws, 'package.json'),
      JSON.stringify({
        name: `@ferrum-nexus/${ws.replace(/\//g, '-')}`,
        version: workspaceVersions[ws] ?? version,
      }),
    );
  }

  mkdirSync(join(dir, 'release'), { recursive: true });
  if (compatTag !== null) {
    writeFileSync(
      join(dir, 'release', 'compatibility.env'),
      `# Compatibility record\nNEXUS_RELEASE_TAG=${compatTag}\nFERRUM_EDGE_IMAGE=ferrumedge/ferrum-edge:v1.0.1@sha256:${'a'.repeat(64)}\n`,
    );
  }

  return dir;
}

test('parseReleaseTag parses stable and valid SemVer §9 prerelease tags', () => {
  assert.deepEqual(parseReleaseTag('v1.0.0'), {
    tag: 'v1.0.0',
    version: '1.0.0',
    prerelease: false,
  });
  assert.deepEqual(parseReleaseTag('v2.3.4-rc.1'), {
    tag: 'v2.3.4-rc.1',
    version: '2.3.4-rc.1',
    prerelease: true,
  });
  assert.deepEqual(parseReleaseTag('v2.3.4-0'), {
    tag: 'v2.3.4-0',
    version: '2.3.4-0',
    prerelease: true,
  });
  assert.deepEqual(parseReleaseTag('v2.3.4-01a'), {
    tag: 'v2.3.4-01a',
    version: '2.3.4-01a',
    prerelease: true,
  });
});

test('parseReleaseTag rejects malformed tags and leading-zero numeric prerelease ids', () => {
  for (const bad of [
    '1.0.0',
    'v1.0',
    'v01.0.0',
    'v1.2.3-01',
    'v1.2.3-rc.01',
    'v1.0.0+build.1',
    'v1.0.0 ',
    'vfoo',
    '',
  ]) {
    assert.throws(() => parseReleaseTag(bad), /must match/);
  }
});

test('verifyReleaseTag succeeds when manifests and compatibility record match', (t) => {
  const root = makeFixture(t, { version: '1.2.3' });
  const result = verifyReleaseTag({ root, tag: 'v1.2.3' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.parsed, { tag: 'v1.2.3', version: '1.2.3', prerelease: false });
});

test('verifyReleaseTag supports prerelease tags, quoted values, and inline comments', (t) => {
  const root = makeFixture(t, {
    version: '1.3.0-rc.1',
    compatTag: '"v1.3.0-rc.1" # release tag',
  });
  const result = verifyReleaseTag({ root, tag: 'v1.3.0-rc.1' });
  assert.equal(result.ok, true);
  assert.equal(result.parsed.prerelease, true);

  writeFileSync(
    join(root, 'release', 'compatibility.env'),
    "export NEXUS_RELEASE_TAG='v1.3.0-rc.1' # exported\n",
  );
  assert.equal(verifyReleaseTag({ root, tag: 'v1.3.0-rc.1' }).ok, true);

  writeFileSync(join(root, 'release', 'compatibility.env'), 'NEXUS_RELEASE_TAG=v1.3.0-rc.1 # ok\n');
  assert.equal(verifyReleaseTag({ root, tag: 'v1.3.0-rc.1' }).ok, true);
});

test('verifyReleaseTag rejects Bash command-invocation syntax in compatibility.env', (t) => {
  const root = makeFixture(t, { version: '1.2.3', compatTag: ' v1.2.3' });
  const result = verifyReleaseTag({ root, tag: 'v1.2.3' });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /Invalid NEXUS_RELEASE_TAG assignment/);
});

test('verifyReleaseTag supports glob patterns and object-form workspaces', (t) => {
  const root = makeFixture(t, {
    version: '1.2.3',
    workspaces: { packages: ['packages/*', '!packages/ignored'] },
    workspaceDirs: ['packages/alpha', 'packages/beta', 'packages/ignored'],
    workspaceVersions: { 'packages/beta': '1.2.2', 'packages/ignored': '0.0.1' },
  });
  const result = verifyReleaseTag({ root, tag: 'v1.2.3' });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /packages\/beta\/package\.json/);
});

test('verifyReleaseTag fails on root, workspace, or compatibility.env mismatch', (t) => {
  const root = makeFixture(t, {
    version: '1.2.3',
    workspaceVersions: { web: '1.2.2' },
    compatTag: 'v1.2.0',
  });
  const result = verifyReleaseTag({ root, tag: 'v1.2.3' });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /web\/package\.json/);
  assert.match(result.errors[1], /NEXUS_RELEASE_TAG/);

  const rootMismatch = verifyReleaseTag({ root, tag: 'v9.9.9' });
  assert.equal(rootMismatch.ok, false);
  assert.ok(rootMismatch.errors.some((e) => e.includes('root package.json')));
});

test('verifyReleaseTag fails when NEXUS_RELEASE_TAG is missing or duplicated', (t) => {
  const root = makeFixture(t, { version: '1.2.3', compatTag: null });
  writeFileSync(join(root, 'release', 'compatibility.env'), 'FERRUM_EDGE_IMAGE=example\n');
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /does not define/);

  writeFileSync(
    join(root, 'release', 'compatibility.env'),
    'NEXUS_RELEASE_TAG=v1.2.3\nNEXUS_RELEASE_TAG=v1.2.3\n',
  );
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /more than once/);
});

test('extractChangelogSection handles indented headings, H1 boundaries, fenced code, and external reference definitions', () => {
  const changelog = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '  ## [1.2.3-rc.1] - 2026-12-01 ##',
    '',
    'Prerelease notes.',
    '',
    '   ## [1.2.3] - 2026-12-05',
    '',
    'Summary for `v1.2.3` with [guide][Guide   Link] and [Docs][] and `[1.2.3]`.',
    '',
    '```markdown',
    '## [9.9.9] - fake heading inside code block',
    '# Fake H1 inside code block',
    '```',
    '',
    '### Added',
    '',
    '- Automated releases.',
    '',
    '# Appendix',
    '',
    'Should not appear in 1.2.3 notes.',
    '',
    '[guide link]: https://example.com/guide',
    '[docs]: https://example.com/docs',
    '[unreleased]: https://github.com/ferrum-edge/ferrum-nexus/compare/v1.2.3...HEAD',
    '[1.2.3]: https://github.com/ferrum-edge/ferrum-nexus/releases/tag/v1.2.3',
    '',
  ].join('\n');

  const extracted = extractChangelogSection(changelog, '1.2.3');
  assert.ok(extracted);
  assert.match(extracted, /Summary for `v1\.2\.3`/);
  assert.match(extracted, /fake heading inside code block/);
  assert.match(extracted, /# Fake H1 inside code block/);
  assert.match(extracted, /- Automated releases\./);
  assert.doesNotMatch(extracted, /# Appendix/);
  assert.doesNotMatch(extracted, /Should not appear/);
  assert.match(extracted, /\[guide link\]: https:\/\/example\.com\/guide/);
  assert.match(extracted, /\[docs\]: https:\/\/example\.com\/docs/);
  assert.doesNotMatch(extracted, /\[unreleased\]:/);
  assert.doesNotMatch(extracted, /\[1\.2\.3\]:/);

  const prerelease = extractChangelogSection(changelog, '1.2.3-rc.1');
  assert.equal(prerelease, 'Prerelease notes.');
  assert.equal(extractChangelogSection(changelog, '1.2.0'), null);
});

test('extractChangelogSection supports unbracketed and v-prefixed headings and ignores empty sections', () => {
  assert.equal(
    extractChangelogSection('## v1.0.1 (2026-12-06)\n\nBug fixes.\n\n## 1.0.0\n\nOld.\n', '1.0.1'),
    'Bug fixes.',
  );
  assert.equal(
    extractChangelogSection(
      '## [1.0.1] - 2026-12-06\n\n\n## [1.0.0] - 2026-12-04\n\nOld.\n',
      '1.0.1',
    ),
    null,
  );
});

test('releaseNotesMentionsTag uses strict version boundaries including build metadata', () => {
  assert.equal(releaseNotesMentionsTag('Release `v1.0.0` notes.', 'v1.0.0'), true);
  assert.equal(releaseNotesMentionsTag('Release v1.0.0.', 'v1.0.0'), true);
  assert.equal(releaseNotesMentionsTag('Release v1.0.0-rc.1.', 'v1.0.0'), false);
  assert.equal(releaseNotesMentionsTag('Release v1.0.0+build.7.', 'v1.0.0'), false);
  assert.equal(releaseNotesMentionsTag('Release v1.0.0.1.', 'v1.0.0'), false);
  assert.equal(releaseNotesMentionsTag('Release v1.0.00.', 'v1.0.0'), false);
  assert.equal(releaseNotesMentionsTag('Release v1.0.0-rc.10.', 'v1.0.0-rc.1'), false);
  assert.equal(releaseNotesMentionsTag('Release `v1.0.0-rc.1`.', 'v1.0.0-rc.1'), true);
});

test('resolveReleaseNotes falls back from CHANGELOG.md to matching docs/release-notes.md to generate-notes', (t) => {
  const root = makeFixture(t, { version: '1.2.3' });
  mkdirSync(join(root, 'docs'), { recursive: true });

  // Neither file exists -> generate-notes
  assert.deepEqual(resolveReleaseNotes({ root, tag: 'v1.2.3' }), {
    source: 'generate-notes',
    body: null,
  });

  // Stale docs/release-notes.md (wrong version) -> generate-notes
  writeFileSync(join(root, 'docs', 'release-notes.md'), '# Notes\n\n`v1.0.0` only.\n');
  assert.deepEqual(resolveReleaseNotes({ root, tag: 'v1.2.3' }), {
    source: 'generate-notes',
    body: null,
  });

  // Matching docs/release-notes.md -> docs/release-notes.md
  writeFileSync(join(root, 'docs', 'release-notes.md'), '# Notes\n\n`v1.2.3` release.\n');
  assert.deepEqual(resolveReleaseNotes({ root, tag: 'v1.2.3' }), {
    source: 'docs/release-notes.md',
    body: '# Notes\n\n`v1.2.3` release.',
  });

  // Matching CHANGELOG.md takes precedence over docs/release-notes.md
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    '# Changelog\n\n## [1.2.3] - 2026-12-05\n\n### Added\n\n- From changelog.\n',
  );
  assert.deepEqual(resolveReleaseNotes({ root, tag: 'v1.2.3' }), {
    source: 'CHANGELOG.md',
    body: '### Added\n\n- From changelog.',
  });
});

test('parseCliArgs rejects missing option values followed by another flag and duplicates', () => {
  assert.throws(
    () => parseCliArgs(['--tag', 'v1.0.0', '--output', '--github-output']),
    /Missing value for option: --output/,
  );
  assert.throws(() => parseCliArgs(['--tag=v1.0.0', '--tag=v1.0.1']), /Duplicate option: --tag/);
  assert.deepEqual(parseCliArgs(['--tag=v1.0.0', '--output', '/tmp/notes.md']), {
    tag: 'v1.0.0',
    output: '/tmp/notes.md',
  });
});

test('CLI verify-tag and notes validate current repository without blocking documented fallbacks', (t) => {
  const outDir = mkdtempSync(join(tmpdir(), 'nexus-release-cli-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const currentVersion = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const currentTag = `v${currentVersion}`;
  const ghOut = join(outDir, 'github-output.txt');
  const notesFile = join(outDir, 'notes.md');

  execFileSync(
    process.execPath,
    [CLI_PATH, 'verify-tag', '--root', REPO_ROOT, '--tag', currentTag, '--github-output', ghOut],
    { encoding: 'utf8' },
  );
  assert.equal(
    readFileSync(ghOut, 'utf8'),
    `tag=${currentTag}\nversion=${currentVersion}\nprerelease=${currentVersion.includes('-')}\n`,
  );

  const notesGhOut = join(outDir, 'notes-output.txt');
  execFileSync(
    process.execPath,
    [
      CLI_PATH,
      'notes',
      '--root',
      REPO_ROOT,
      '--tag',
      currentTag,
      '--output',
      notesFile,
      '--github-output',
      notesGhOut,
    ],
    { encoding: 'utf8' },
  );
  const notesOut = readFileSync(notesGhOut, 'utf8');
  assert.match(
    notesOut,
    /^source=(CHANGELOG\.md|docs\/release-notes\.md|generate-notes)\nhas-notes=(true|false)\n$/,
  );
  if (notesOut.includes('has-notes=true')) {
    assert.ok(readFileSync(notesFile, 'utf8').trim().length > 0);
  }
});

test('CLI handles all three note sources and rejects missing flag values without writing files', (t) => {
  const root = makeFixture(t, { version: '2.0.0' });
  const outDir = mkdtempSync(join(tmpdir(), 'nexus-release-cli-fallback-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  assert.throws(
    () =>
      execFileSync(process.execPath, [CLI_PATH, 'verify-tag', '--root', root, '--tag', 'v2.0.1'], {
        stdio: 'pipe',
      }),
    (err) => err.status === 1,
  );
  assert.throws(
    () =>
      execFileSync(process.execPath, [CLI_PATH, 'verify-tag', '--root', root], { stdio: 'pipe' }),
    (err) => err.status === 2,
  );
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [CLI_PATH, 'notes', '--root', root, '--tag', 'v2.0.0', '--output', '--github-output'],
        { cwd: outDir, stdio: 'pipe' },
      ),
    (err) => err.status === 2,
  );
  assert.equal(existsSync(join(outDir, '--github-output')), false);

  // Fallback: generate-notes
  const notesFile = join(outDir, 'notes.md');
  const ghOut1 = join(outDir, 'gh-out-1.txt');
  execFileSync(
    process.execPath,
    [
      CLI_PATH,
      'notes',
      '--root',
      root,
      '--tag',
      'v2.0.0',
      '--output',
      notesFile,
      '--github-output',
      ghOut1,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(readFileSync(ghOut1, 'utf8'), 'source=generate-notes\nhas-notes=false\n');
  assert.equal(existsSync(notesFile), false);

  // Fallback: docs/release-notes.md
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'release-notes.md'), '# Release\n\n`v2.0.0` notes.\n');
  const ghOut2 = join(outDir, 'gh-out-2.txt');
  execFileSync(
    process.execPath,
    [
      CLI_PATH,
      'notes',
      '--root',
      root,
      '--tag',
      'v2.0.0',
      '--output',
      notesFile,
      '--github-output',
      ghOut2,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(readFileSync(ghOut2, 'utf8'), 'source=docs/release-notes.md\nhas-notes=true\n');
  assert.equal(readFileSync(notesFile, 'utf8'), '# Release\n\n`v2.0.0` notes.\n');

  // Primary: CHANGELOG.md
  writeFileSync(join(root, 'CHANGELOG.md'), '## [2.0.0] - 2026-12-05\n\nChangelog body.\n');
  const ghOut3 = join(outDir, 'gh-out-3.txt');
  execFileSync(
    process.execPath,
    [
      CLI_PATH,
      'notes',
      '--root',
      root,
      '--tag',
      'v2.0.0',
      '--output',
      notesFile,
      '--github-output',
      ghOut3,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(readFileSync(ghOut3, 'utf8'), 'source=CHANGELOG.md\nhas-notes=true\n');
  assert.equal(readFileSync(notesFile, 'utf8'), 'Changelog body.\n');
});
