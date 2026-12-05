// node --test ci/release.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractChangelogSection,
  parseCliArgs,
  parseReleaseTag,
  releaseNotesMatchesNexusTag,
  resolveReleaseNotes,
  rewriteRelativeLinks,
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

test('verifyReleaseTag rejects CRLF, shell control operators, and conditionals in compatibility.env', (t) => {
  const root = makeFixture(t, { version: '1.2.3', compatTag: ' v1.2.3' });
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /Invalid NEXUS_RELEASE_TAG/);

  writeFileSync(join(root, 'release', 'compatibility.env'), 'NEXUS_RELEASE_TAG=v1.2.3\r\n');
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /LF line endings/);

  writeFileSync(
    join(root, 'release', 'compatibility.env'),
    'NEXUS_RELEASE_TAG=v1.2.3\nOTHER=foo;NEXUS_RELEASE_TAG=v1.2.4\n',
  );
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /Invalid OTHER assignment/);

  writeFileSync(
    join(root, 'release', 'compatibility.env'),
    'if false; then\nNEXUS_RELEASE_TAG=v1.2.3\nfi\n',
  );
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /Unsupported non-assignment/);
});

test('verifyReleaseTag matches npm workspace globs, !! negation parity, @(a|b) extglobs, and skips manifestless glob dirs', (t) => {
  const root = makeFixture(t, {
    version: '1.2.3',
    workspaces: { packages: ['packages/@(alpha|gamma)', '!./packages/ignored', '!!packages/x'] },
    workspaceDirs: ['packages/alpha', 'packages/gamma', 'packages/ignored', 'packages/x'],
    workspaceVersions: { 'packages/ignored': '0.0.1' },
  });
  mkdirSync(join(root, 'packages', 'no-manifest'), { recursive: true });
  assert.equal(verifyReleaseTag({ root, tag: 'v1.2.3' }).ok, true);

  // `!!packages/x` is positive (double negation cancels), so a version mismatch there must fail.
  writeFileSync(
    join(root, 'packages', 'x', 'package.json'),
    JSON.stringify({ name: '@ferrum-nexus/x', version: '1.2.2' }),
  );
  const result = verifyReleaseTag({ root, tag: 'v1.2.3' });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /packages\/x\/package\.json/);

  // Manifestless directory matched by `*` is still ignored like npm 10.9.7.
  const globRoot = makeFixture(t, {
    version: '1.2.3',
    workspaces: ['packages/*', '!./packages/ignored'],
    workspaceDirs: ['packages/alpha', 'packages/ignored'],
    workspaceVersions: { 'packages/ignored': '0.0.1' },
  });
  mkdirSync(join(globRoot, 'packages', 'empty-dir'), { recursive: true });
  assert.equal(verifyReleaseTag({ root: globRoot, tag: 'v1.2.3' }).ok, true);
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

test('extractChangelogSection handles indented headings, H1 boundaries, HTML comments with fences, fenced code, and CommonMark defs', () => {
  const changelog = [
    '# Changelog',
    '',
    '<!--',
    '```',
    'fence opener inside an HTML comment must not swallow the real heading below',
    '-->',
    '',
    '  ## [1.2.3-rc.1] - 2026-12-01 ##',
    '',
    'Prerelease notes.',
    '',
    '   ## [1.2.3] - 2026-12-05',
    '',
    'Summary for `v1.2.3` with [guide][Guide   Link], [Docs][], [Tight][tight], [Multi][multi], and `[1.2.3]`.',
    '',
    '<!--',
    '## [8.8.8] - heading inside HTML comment must not truncate',
    '-->',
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
    '[tight]:https://example.com/tight',
    '[multi]:',
    '  https://example.com/multi',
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
  assert.match(extracted, /\[tight\]:https:\/\/example\.com\/tight/);
  assert.match(extracted, /\[multi\]:\n  https:\/\/example\.com\/multi/);
  assert.doesNotMatch(extracted, /\[unreleased\]:/);
  assert.doesNotMatch(extracted, /\[1\.2\.3\]:/);

  const prerelease = extractChangelogSection(changelog, '1.2.3-rc.1');
  assert.equal(prerelease, 'Prerelease notes.');
  assert.equal(extractChangelogSection(changelog, '1.2.0'), null);
});

test('extractChangelogSection supports unbracketed/v-prefixed headings and treats empty or comment-only sections as missing', () => {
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
  assert.equal(
    extractChangelogSection(
      '## [1.0.1] - 2026-12-06\n\n<!-- placeholder only -->\n\n## [1.0.0] - 2026-12-04\n\nOld.\n',
      '1.0.1',
    ),
    null,
  );
});

test('releaseNotesMatchesNexusTag requires an explicit Nexus version outside code fences and ignores Edge versions', () => {
  const tableNotes = [
    '# Ferrum Nexus — release notes',
    '',
    '`v1.0.0` pairs with Ferrum Edge `v1.0.1`.',
    '',
    '| Component | Version | Pinned as |',
    '| --- | --- | --- |',
    '| Ferrum Nexus | `v1.0.0` | Build from `v1.0.0` |',
    '| Ferrum Edge | `v1.0.1` | `ferrumedge/ferrum-edge:v1.0.1@sha256:aaa` |',
  ].join('\n');

  assert.equal(releaseNotesMatchesNexusTag(tableNotes, 'v1.0.0'), true);
  assert.equal(releaseNotesMatchesNexusTag(tableNotes, 'v1.0.1'), false);

  // Heading-based release-notes.md without a table matches prose headings only, never fenced examples.
  assert.equal(
    releaseNotesMatchesNexusTag('# Ferrum Nexus v2.0.0 — release notes\n\nBody.\n', 'v2.0.0'),
    true,
  );
  assert.equal(
    releaseNotesMatchesNexusTag(
      '# Release Notes\n\n```markdown\n# Ferrum Nexus v2.0.0\n```\n',
      'v2.0.0',
    ),
    false,
  );
  assert.equal(
    releaseNotesMatchesNexusTag('# Ferrum Nexus v2.0.0+build.1 — release notes\n', 'v2.0.0'),
    false,
  );
  assert.equal(
    releaseNotesMatchesNexusTag('# Release Notes\n\nPairs with Ferrum Edge `v2.0.0`.\n', 'v2.0.0'),
    false,
  );
});

test('rewriteRelativeLinks preserves existing percent-encoding and rewrites multiline and reference repo links', (t) => {
  const root = makeFixture(t, { version: '1.2.3' });
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'SECURITY.md'), '# Security\n');
  writeFileSync(join(root, 'docs', 'operations.md'), '# Ops\n');
  writeFileSync(join(root, 'docs', 'Getting Started.md'), '# Start\n');

  const input = [
    'See [Security](SECURITY.md), [Upgrading](docs/operations.md#upgrading), [Dir](docs),',
    '[Encoded](docs/Getting%20Started.md), [External](https://example.com/a), [Anchor](#top),',
    'and `[inline](SECURITY.md)`.',
    '',
    'Multiline [guide](',
    '  docs/operations.md#multiline',
    ') link.',
    '',
    '```md',
    '[fenced](SECURITY.md)',
    '```',
    '',
    '[ops]: docs/operations.md#mysql',
    '[multi]:',
    '  SECURITY.md',
  ].join('\n');

  const rewritten = rewriteRelativeLinks(input, {
    root,
    baseDir: '',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });

  assert.match(
    rewritten,
    /\[Security\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/SECURITY\.md\)/,
  );
  assert.match(
    rewritten,
    /\[Upgrading\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#upgrading\)/,
  );
  assert.match(
    rewritten,
    /\[Dir\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/tree\/abc123\/docs\)/,
  );
  assert.match(
    rewritten,
    /\[Encoded\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/Getting%20Started\.md\)/,
  );
  assert.match(
    rewritten,
    /\[guide\]\(\n  https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#multiline\n\)/,
  );
  assert.match(rewritten, /\[External\]\(https:\/\/example\.com\/a\)/);
  assert.match(rewritten, /\[Anchor\]\(#top\)/);
  assert.match(rewritten, /`\[inline\]\(SECURITY\.md\)`/);
  assert.match(rewritten, /\[fenced\]\(SECURITY\.md\)/);
  assert.match(
    rewritten,
    /\[ops\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#mysql/,
  );
  assert.match(
    rewritten,
    /\[multi\]:\n  https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/SECURITY\.md/,
  );

  // Links inside docs/release-notes.md resolve relative to `docs/`.
  const fromDocs = rewriteRelativeLinks('[Log](../CHANGELOG.md) and [Ops](operations.md#a)', {
    root,
    baseDir: 'docs',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(
    fromDocs,
    '[Log](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md) and [Ops](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md#a)',
  );
});

test('resolveReleaseNotes falls back from CHANGELOG.md to matching docs/release-notes.md to generate-notes', (t) => {
  const root = makeFixture(t, { version: '1.2.3' });
  mkdirSync(join(root, 'docs'), { recursive: true });

  // Neither file exists -> generate-notes
  assert.deepEqual(resolveReleaseNotes({ root, tag: 'v1.2.3' }), {
    source: 'generate-notes',
    body: null,
  });

  // Stale docs/release-notes.md (Nexus v1.0.0, even mentioning Edge v1.2.3) -> generate-notes
  writeFileSync(
    join(root, 'docs', 'release-notes.md'),
    '# Ferrum Nexus — release notes\n\nPairs with Ferrum Edge `v1.2.3`.\n\n| Component | Version | Pinned as |\n| --- | --- | --- |\n| Ferrum Nexus | `v1.0.0` | tag |\n| Ferrum Edge | `v1.2.3` | img |\n',
  );
  assert.deepEqual(resolveReleaseNotes({ root, tag: 'v1.2.3' }), {
    source: 'generate-notes',
    body: null,
  });

  // Matching docs/release-notes.md -> docs/release-notes.md
  writeFileSync(
    join(root, 'docs', 'release-notes.md'),
    '# Ferrum Nexus v1.2.3 — release notes\n\nSee [Ops](operations.md).\n',
  );
  assert.deepEqual(
    resolveReleaseNotes({
      root,
      tag: 'v1.2.3',
      repo: 'ferrum-edge/ferrum-nexus',
      ref: 'deadbeef',
    }),
    {
      source: 'docs/release-notes.md',
      body: '# Ferrum Nexus v1.2.3 — release notes\n\nSee [Ops](https://github.com/ferrum-edge/ferrum-nexus/blob/deadbeef/docs/operations.md).',
    },
  );

  // Matching CHANGELOG.md takes precedence over docs/release-notes.md
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    '# Changelog\n\n## [1.2.3] - 2026-12-05\n\n### Added\n\n- See [SECURITY.md](SECURITY.md).\n',
  );
  assert.deepEqual(
    resolveReleaseNotes({
      root,
      tag: 'v1.2.3',
      repo: 'ferrum-edge/ferrum-nexus',
      ref: 'deadbeef',
    }),
    {
      source: 'CHANGELOG.md',
      body: '### Added\n\n- See [SECURITY.md](https://github.com/ferrum-edge/ferrum-nexus/blob/deadbeef/SECURITY.md).',
    },
  );
});

test('parseCliArgs validates options per subcommand and rejects missing/duplicate values', () => {
  const verifyOpts = new Set(['tag', 'root', 'github-output']);
  const notesOpts = new Set([
    'tag',
    'root',
    'output',
    'github-output',
    'repo',
    'ref',
    'server-url',
  ]);

  assert.throws(
    () => parseCliArgs(['--tag', 'v1.0.0', '--output', 'out.md'], verifyOpts),
    /Unknown option: --output/,
  );
  assert.throws(
    () => parseCliArgs(['--tag', 'v1.0.0', '--output', '--github-output'], notesOpts),
    /Missing value for option: --output/,
  );
  assert.throws(
    () => parseCliArgs(['--tag=v1.0.0', '--tag=v1.0.1'], notesOpts),
    /Duplicate option: --tag/,
  );
  assert.deepEqual(parseCliArgs(['--tag=v1.0.0', '--output', '/tmp/notes.md'], notesOpts), {
    tag: 'v1.0.0',
    output: '/tmp/notes.md',
  });
});

test('CLI verify-tag and notes validate current repository without blocking future release changes', (t) => {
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
      '--repo',
      'ferrum-edge/ferrum-nexus',
      '--ref',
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
    const content = readFileSync(notesFile, 'utf8');
    assert.ok(content.trim().length > 0);
    assert.doesNotMatch(content, /\]\((?:docs\/|SECURITY\.md)/);
  }
});

test('CLI enforces per-subcommand flags, rejects aliased output paths, and handles all three note sources', (t) => {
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
        [CLI_PATH, 'verify-tag', '--root', root, '--tag', 'v2.0.0', '--output', 'bad.md'],
        { stdio: 'pipe' },
      ),
    (err) => err.status === 2,
  );
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          CLI_PATH,
          'notes',
          '--root',
          root,
          '--tag',
          'v2.0.0',
          '--repo',
          'ferrum-edge/ferrum-nexus',
        ],
        { stdio: 'pipe' },
      ),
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

  // Aliased --output and --github-output (direct and symlink) must be refused.
  const samePath = join(outDir, 'same.txt');
  const symPath = join(outDir, 'same-link.txt');
  writeFileSync(samePath, 'original\n');
  symlinkSync(samePath, symPath);
  assert.throws(
    () =>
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
          samePath,
          '--github-output',
          symPath,
        ],
        { stdio: 'pipe' },
      ),
    (err) => err.status === 2,
  );
  assert.equal(readFileSync(samePath, 'utf8'), 'original\n');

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
  writeFileSync(
    join(root, 'docs', 'release-notes.md'),
    '# Ferrum Nexus v2.0.0 — release notes\n\nNotes.\n',
  );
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
  assert.equal(
    readFileSync(notesFile, 'utf8'),
    '# Ferrum Nexus v2.0.0 — release notes\n\nNotes.\n',
  );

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
