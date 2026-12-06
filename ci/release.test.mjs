// node --test ci/release.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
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
  boundReleaseNotesBody,
  compareReleaseTags,
  extractChangelogSection,
  extractWorkspaceVersion,
  GITHUB_RELEASE_BODY_MAX_CHARS,
  highestStableTag,
  parseCliArgs,
  parseReleaseTag,
  releaseNotesMatchesNexusTag,
  resolveReleaseNotes,
  rewriteRelativeLinks,
  shouldMarkLatest,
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
    omitLockfile = false,
    lockfileVersion = version,
    lockfileRootVersion = version,
    lockfileWorkspaceVersions = {},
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

  const lockPackages = {
    '': {
      name: 'ferrum-nexus',
      version: lockfileRootVersion,
      workspaces,
    },
  };

  for (const ws of workspaceDirs) {
    const wsName = `@ferrum-nexus/${ws.replace(/\//g, '-')}`;
    const wsVer = workspaceVersions[ws] ?? version;
    mkdirSync(join(dir, ws), { recursive: true });
    writeFileSync(
      join(dir, ws, 'package.json'),
      JSON.stringify({
        name: wsName,
        version: wsVer,
      }),
    );
    lockPackages[ws] = {
      name: wsName,
      version: lockfileWorkspaceVersions[ws] ?? version,
    };
    lockPackages[`node_modules/${wsName}`] = {
      resolved: ws,
      link: true,
    };
  }

  if (!omitLockfile) {
    writeFileSync(
      join(dir, 'package-lock.json'),
      JSON.stringify({
        name: 'ferrum-nexus',
        version: lockfileVersion,
        lockfileVersion: 3,
        requires: true,
        packages: lockPackages,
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

test('extractWorkspaceVersion supports both npm 10/11 strings and npm 12+ objects', () => {
  assert.equal(extractWorkspaceVersion('1.0.0'), '1.0.0');
  assert.equal(extractWorkspaceVersion({ version: '1.0.0' }), '1.0.0');
  assert.equal(extractWorkspaceVersion({}), null);
  assert.equal(extractWorkspaceVersion(null), null);
});

test('shouldMarkLatest prevents older stable releases or prereleases from demoting latest', () => {
  assert.equal(compareReleaseTags('v1.0.1', 'v1.0.0'), 1);
  assert.equal(compareReleaseTags('v1.0.0', 'v1.0.1'), -1);
  assert.equal(compareReleaseTags('v1.0.0', 'v1.0.0'), 0);
  assert.equal(shouldMarkLatest('v1.0.1', 'v1.0.0'), true);
  assert.equal(shouldMarkLatest('v1.0.0', 'v1.0.1'), false);
  assert.equal(shouldMarkLatest('v1.2.0', 'v1.3.0+build.1'), false);
  assert.equal(shouldMarkLatest('v1.2.3', 'v1.2.3+build.1'), false);
  assert.equal(shouldMarkLatest('v1.2.3', 'v1.2.3'), false);
  assert.equal(shouldMarkLatest('v1.4.0', 'v1.3.0+build.1'), true);
  assert.equal(shouldMarkLatest('v1.1.0-rc.1', 'v1.0.0'), false);
  assert.equal(shouldMarkLatest('v1.0.0', null), true);
  assert.equal(
    execFileSync(
      process.execPath,
      [CLI_PATH, 'is-latest', '--tag', 'v1.0.0', '--current-latest', 'v1.1.0'],
      { encoding: 'utf8' },
    ).trim(),
    'false',
  );
  assert.equal(
    execFileSync(
      process.execPath,
      [CLI_PATH, 'is-latest', '--tag', 'v1.2.0', '--current-latest', 'v1.1.0'],
      { encoding: 'utf8' },
    ).trim(),
    'true',
  );

  assert.equal(
    highestStableTag(['v1.2.0', 'v1.10.0', 'v2.0.0-rc.1', 'legacy-tag', 'v1.3.0']),
    'v1.10.0',
  );
  assert.equal(highestStableTag(['v1.2.0', 'v1.3.0+build.1']), 'v1.3.0+build.1');
  assert.equal(highestStableTag(['v2.0.0-rc.1', 'not-a-tag']), null);
  assert.equal(
    execFileSync(process.execPath, [CLI_PATH, 'highest-stable'], {
      input: 'v1.0.0\nv1.10.0\nv1.2.0\nv2.0.0-rc.1\n',
      encoding: 'utf8',
    }).trim(),
    'v1.10.0',
  );
});

test('parseReleaseTag parses stable and valid lowercase SemVer §9 prerelease tags', () => {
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

test('parseReleaseTag rejects malformed, uppercase, .lock, build-metadata, and leading-zero prerelease tags', () => {
  for (const bad of [
    '1.0.0',
    'v1.0',
    'v01.0.0',
    'v1.2.3-01',
    'v1.2.3-rc.01',
    'v1.2.3-RC.1',
    'v1.2.3-rc.1.lock',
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

test('verifyReleaseTag ignores custom npm_config_prefix and npm_config_workspace filters', (t) => {
  const root = makeFixture(t, {
    version: '1.2.3',
    workspaceVersions: { web: '1.2.2' },
  });
  // Even if npm_config_workspace filters to only `shared`, the mismatch in `web` must fail.
  assert.throws(
    () =>
      execFileSync(process.execPath, [CLI_PATH, 'verify-tag', '--root', root, '--tag', 'v1.2.3'], {
        stdio: 'pipe',
        env: {
          ...process.env,
          npm_config_prefix: join(root, 'custom-npm-prefix'),
          npm_config_workspace: '@ferrum-nexus/shared',
        },
      }),
    (err) => err.status === 1,
  );

  // When all workspaces match, custom npm_config_prefix succeeds.
  const cleanRoot = makeFixture(t, { version: '1.2.3' });
  execFileSync(process.execPath, [CLI_PATH, 'verify-tag', '--root', cleanRoot, '--tag', 'v1.2.3'], {
    encoding: 'utf8',
    env: { ...process.env, npm_config_prefix: join(cleanRoot, 'custom-npm-prefix') },
  });

  // Project .npmrc setting `workspaces=true` is valid and allowed; singular `workspace=...` fails closed.
  writeFileSync(join(cleanRoot, '.npmrc'), 'workspaces=true\n');
  assert.equal(verifyReleaseTag({ root: cleanRoot, tag: 'v1.2.3' }).ok, true);

  writeFileSync(join(root, '.npmrc'), 'workspace=shared\n');
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /Project \.npmrc/);

  // Literal workspace excluded by a later glob/extglob negation is allowed to be absent,
  // while non-matching negations (like `!packages/**/api` vs `packages/legacy-api`) or
  // re-included literals still fail when missing package.json.
  const excludedLitRoot = makeFixture(t, {
    version: '1.2.3',
    workspaces: ['shared', 'obsolete', '!obs[o]lete', 'packages/foo', '!packages/+(foo|bar)'],
    workspaceDirs: ['shared'],
  });
  assert.equal(verifyReleaseTag({ root: excludedLitRoot, tag: 'v1.2.3' }).ok, true);

  const nonMatchingGlobstarRoot = makeFixture(t, {
    version: '1.2.3',
    workspaces: ['shared', 'packages/legacy-api', '!packages/**/api'],
    workspaceDirs: ['shared'],
  });
  assert.match(
    verifyReleaseTag({ root: nonMatchingGlobstarRoot, tag: 'v1.2.3' }).errors[0],
    /missing packages\/legacy-api\/package\.json/,
  );

  const reincludedLitRoot = makeFixture(t, {
    version: '1.2.3',
    workspaces: ['shared', 'packages/foo', '!packages/+(foo|bar)', 'packages/foo'],
    workspaceDirs: ['shared'],
  });
  assert.match(
    verifyReleaseTag({ root: reincludedLitRoot, tag: 'v1.2.3' }).errors[0],
    /missing packages\/foo\/package\.json/,
  );

  // Leading-slash workspace paths are repo-relative in npm and must fail when missing.
  const leadingSlashRoot = makeFixture(t, {
    version: '1.2.3',
    workspaces: ['shared', '/web'],
    workspaceDirs: ['shared'],
  });
  assert.match(
    verifyReleaseTag({ root: leadingSlashRoot, tag: 'v1.2.3' }).errors[0],
    /missing web\/package\.json/,
  );

  // Explicitly listed literal workspace missing its package.json must fail.
  const missingWsRoot = makeFixture(t, {
    version: '1.2.3',
    workspaces: ['shared', 'server', 'web'],
    workspaceDirs: ['shared', 'server'],
  });
  assert.match(
    verifyReleaseTag({ root: missingWsRoot, tag: 'v1.2.3' }).errors[0],
    /missing web\/package\.json/,
  );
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

  writeFileSync(
    join(root, 'release', 'compatibility.env'),
    'NEXUS_RELEASE_TAG=v1.3.0-rc.1 # ok\nOPTIONAL_SETTING=\n',
  );
  assert.equal(verifyReleaseTag({ root, tag: 'v1.3.0-rc.1' }).ok, true);
});

test('verifyReleaseTag rejects CRLF, non-ASCII whitespace, shell control operators, and conditionals in compatibility.env', (t) => {
  const root = makeFixture(t, { version: '1.2.3', compatTag: ' v1.2.3' });
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /Invalid NEXUS_RELEASE_TAG/);

  writeFileSync(join(root, 'release', 'compatibility.env'), 'NEXUS_RELEASE_TAG=v1.2.3\r\n');
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /LF line endings/);

  writeFileSync(join(root, 'release', 'compatibility.env'), 'NEXUS_RELEASE_TAG=v1.2.3\u00A0\n');
  assert.match(verifyReleaseTag({ root, tag: 'v1.2.3' }).errors[0], /Invalid NEXUS_RELEASE_TAG/);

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

test('verifyReleaseTag matches npm workspace resolution for globs, extglobs, negations, and re-inclusions', (t) => {
  const root = makeFixture(t, {
    version: '1.2.3',
    workspaces: ['packages/**', '!packages/b/**', 'packages/b/a'],
    workspaceDirs: ['packages/a', 'packages/b/a', 'packages/b/b'],
    workspaceVersions: { 'packages/b/b': '1.2.2' },
  });
  const result = verifyReleaseTag({ root, tag: 'v1.2.3' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('@ferrum-nexus/packages-b-b')));

  const extRoot = makeFixture(t, {
    version: '1.2.3',
    workspaces: { packages: ['packages/@(alpha|gamma)', '!./packages/ignored', '!!packages/x'] },
    workspaceDirs: ['packages/alpha', 'packages/gamma', 'packages/ignored', 'packages/x'],
    workspaceVersions: { 'packages/ignored': '0.0.1', 'packages/x': '1.2.2' },
  });
  mkdirSync(join(extRoot, 'packages', 'no-manifest'), { recursive: true });
  const extResult = verifyReleaseTag({ root: extRoot, tag: 'v1.2.3' });
  assert.equal(extResult.ok, false);
  assert.equal(extResult.errors.length, 1);
  assert.match(extResult.errors[0], /@ferrum-nexus\/packages-x/);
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
  assert.match(result.errors[0], /@ferrum-nexus\/web/);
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

test('extractChangelogSection preserves inline-code labels, paragraph continuations, prose, and CommonMark defs', () => {
  const commentEnd = ['-', '-', '>'].join('');
  const changelog = [
    '# Changelog',
    '',
    '[shadowed-upgrade]: docs/real-upgrade.md',
    '',
    '<!--',
    '```',
    'fence opener inside an HTML comment must not swallow the real heading below',
    commentEnd,
    '',
    '  ## [1.2.3-rc.1] - 2026-12-01 ##',
    '',
    'Prerelease notes.',
    '',
    '   ## [1.2.3] - 2026-12-05',
    '',
    'Summary for `v1.2.3` mentioning `<!--` in inline code, with [guide][Guide   Link], [Docs][], [release `guide`], [Esc][release\\]guide], [Tight][tight], [Multi][multi], [MultiTitle][multi-title], [Wrapped][wrapped label], [NestedExt][nested-ext], and `[1.2.3]`.',
    '[example]: docs/a.md',
    '',
    'Also mentions multiline `<!--',
    'code span` and escaped \\<!-- marker without hiding later headings.',
    '',
    '- [shadowed-upgrade]: docs/wrong-upgrade.md',
    '',
    '  Follow [upgrade steps][shadowed-upgrade].',
    '',
    '[Important]: use the migration command first.',
    '',
    '<!--',
    '## [8.8.8] - heading inside HTML comment must not truncate',
    commentEnd,
    '',
    '```markdown',
    '> ```',
    '## [9.9.9] - fake heading inside code block after quoted backticks',
    '# Fake H1 inside code block',
    '```',
    '',
    '<pre>',
    '## Sample configuration inside HTML block must not truncate',
    '',
    'value = 1',
    '</pre>',
    '',
    '<img src="docs/ferrum_nexus.png" alt="Logo">',
    '## Heading inside Type 7 HTML block must not truncate',
    '',
    '### Added',
    '',
    '- Automated releases.',
    '  - Nested bullet inside outer list item.',
    '',
    '  ## Setup inside outer list item after nested bullet must not truncate section',
    '',
    '- ```bash',
    '  npm run migrate',
    '  ```',
    '',
    '- Follow-up change after nested list heading with [RefLink][comment-ref] <!-- start',
    'still hidden',
    '-->.',
    '',
    'Paragraph with stray ` backtick.',
    '',
    'Intervening reference [BetweenGuide][between-guide] must keep its definition.',
    '',
    'Another paragraph with stray ` backtick.',
    '',
    '<!-- note --> ## [1.2.2] - leading inline comment is not an ATX heading',
    '',
    '---',
    '',
    'Top-level closing note.',
    '',
    '    <!-- comment opener inside 4-space indented code block must not hide next heading',
    '',
    '## [1.2.2] <!-- old entry',
    commentEnd,
    '',
    'Old 1.2.2 body must not bleed into 1.2.3.',
    '',
    '- Outer old item',
    '  - Inner old item',
    '',
    '    [nested-ext]: docs/operations.md#nested-ext',
    '',
    '# Appendix',
    '',
    'Should not appear in 1.2.3 notes.',
    '',
    '[guide link]: https://example.com/guide "The \\"guide\\""',
    '[docs]: https://example.com/docs',
    '[release `guide`]: https://example.com/release-guide',
    '[release\\]guide]: docs/getting-started.md',
    '[tight]:https://example.com/tight',
    '[multi]:',
    '  https://example.com/multi',
    '[multi-title]: docs/operations.md "Upgrade',
    'guide for Nexus"',
    '[wrapped',
    '  label]: docs/getting-started.md',
    '[comment-ref]: https://example.com/comment-ref',
    '[between-guide]: docs/getting-started.md',
    '[unreleased]: https://github.com/ferrum-edge/ferrum-nexus/compare/v1.2.3...HEAD',
    '[1.2.3]: https://github.com/ferrum-edge/ferrum-nexus/releases/tag/v1.2.3',
    '',
  ].join('\n');

  const extracted = extractChangelogSection(changelog, '1.2.3');
  assert.ok(extracted);
  assert.match(extracted, /mentioning `<!--` in inline code/);
  assert.match(extracted, /and `\[1\.2\.3\]`\.\n\[example\]: docs\/a\.md/);
  assert.match(extracted, /\[Important\]: use the migration command first\./);
  assert.match(extracted, /fake heading inside code block/);
  assert.match(extracted, /# Fake H1 inside code block/);
  assert.match(extracted, /- Automated releases\./);
  assert.match(extracted, /- Nested bullet inside outer list item\./);
  assert.match(
    extracted,
    /## Setup inside outer list item after nested bullet must not truncate section/,
  );
  assert.match(extracted, /- ```bash\n  npm run migrate\n  ```/);
  assert.match(extracted, /- Follow-up change after nested list heading/);
  assert.match(extracted, /\[comment-ref\]: https:\/\/example\.com\/comment-ref/);
  assert.match(extracted, /\[between-guide\]: docs\/getting-started\.md/);
  assert.match(extracted, /\n\[nested-ext\]: docs\/operations\.md#nested-ext/);
  assert.ok(
    extracted.indexOf('[shadowed-upgrade]: docs/real-upgrade.md') !== -1 &&
      extracted.indexOf('[shadowed-upgrade]: docs/real-upgrade.md') <
        extracted.indexOf('- [shadowed-upgrade]: docs/wrong-upgrade.md'),
  );
  assert.ok(
    extracted.includes(
      `<!-- note ${commentEnd} ## [1.2.2] - leading inline comment is not an ATX heading`,
    ),
  );
  assert.match(extracted, /Top-level closing note\./);
  assert.doesNotMatch(extracted, /Old 1\.2\.2 body/);
  assert.match(
    extractChangelogSection(changelog, '1.2.2'),
    /Old 1\.2\.2 body must not bleed into 1\.2\.3\./,
  );
  assert.doesNotMatch(extracted, /# Appendix/);
  assert.doesNotMatch(extracted, /Should not appear/);
  assert.match(extracted, /\[guide link\]: https:\/\/example\.com\/guide "The \\"guide\\""/);
  assert.match(extracted, /\[docs\]: https:\/\/example\.com\/docs/);
  assert.match(extracted, /\[release `guide`\]: https:\/\/example\.com\/release-guide/);
  assert.match(extracted, /\[release\\\]guide\]: docs\/getting-started\.md/);
  assert.match(extracted, /\[tight\]:https:\/\/example\.com\/tight/);
  assert.match(extracted, /\[multi\]:\n {2}https:\/\/example\.com\/multi/);
  assert.match(extracted, /\[multi-title\]: docs\/operations\.md "Upgrade\nguide for Nexus"/);
  assert.match(extracted, /\[wrapped\n {2}label\]: docs\/getting-started\.md/);
  assert.match(extracted, /## Sample configuration inside HTML block must not truncate/);
  assert.match(extracted, /## Heading inside Type 7 HTML block must not truncate/);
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
  // CommonMark §4.2: ATX headings are single-line leaf blocks, so an unterminated `<!--` on
  // a heading does not open a cross-line HTML comment or swallow subsequent release notes.
  const commentEnd = ['-', '-', '>'].join('');
  assert.equal(
    extractChangelogSection(
      `## [1.0.1] <!-- internal note ${commentEnd}\n\n- Visible change\n\n## [1.0.0]\n\nOld.\n`,
      '1.0.1',
    ),
    '- Visible change',
  );
  assert.equal(
    extractChangelogSection(
      `## [1.2.3] <!-- heading memo\nRead the migration guide before upgrading. <!-- checked ${commentEnd}\n\n## [1.2.2]\n\nOld.\n`,
      '1.2.3',
    ),
    `Read the migration guide before upgrading. <!-- checked ${commentEnd}`,
  );
  assert.equal(
    extractChangelogSection(
      `## [1.0.1] <!-- internal note\nstill visible ${commentEnd}\n\n- Visible change\n\n## [1.0.0]\n\nOld.\n`,
      '1.0.1',
    ),
    `still visible ${commentEnd}\n\n- Visible change`,
  );
  // Setext level-2 headings (`---` underline) start and terminate sections cleanly,
  // while `---` immediately after a wrapped list item or GFM table stays a thematic break.
  const setextChangelog = [
    '# Changelog',
    '',
    '[1.0.1] - 2026-12-06',
    '--------------------',
    '',
    '- Wrapped list item',
    'continued on column zero',
    '---',
    '',
    '| Component | Version |',
    '| --- | --- |',
    '| Nexus | 1.0.1 |',
    '---',
    '',
    '- Setext release notes after rules.',
    '',
    '[1.0.0] - 2026-12-04',
    '--------------------',
    '',
    '- Older release notes.',
  ].join('\n');
  const setextExtracted = extractChangelogSection(setextChangelog, '1.0.1');
  assert.match(setextExtracted, /- Wrapped list item\ncontinued on column zero\n---/);
  assert.match(setextExtracted, /\| Nexus \| 1\.0\.1 \|\n---/);
  assert.match(setextExtracted, /- Setext release notes after rules\./);
  assert.doesNotMatch(setextExtracted, /Older release notes/);
  assert.equal(extractChangelogSection(setextChangelog, '1.0.0'), '- Older release notes.');

  // An unclosed HTML comment inside a list item ends when the list item ends.
  const listCommentChangelog = [
    '# Changelog',
    '',
    '## [1.2.3]',
    '',
    '- <!-- unclosed comment in list item',
    '  still inside list item',
    '',
    '## [1.2.2]',
    '',
    'Older release notes.',
  ].join('\n');
  const listCommentBody = extractChangelogSection(listCommentChangelog, '1.2.3');
  assert.doesNotMatch(listCommentBody ?? '', /Older release notes/);
  assert.equal(extractChangelogSection(listCommentChangelog, '1.2.2'), 'Older release notes.');

  // A blockquote inside a list item must not clear the enclosing list item before a nested heading.
  const bqInListChangelog = [
    '# Changelog',
    '',
    '## [1.2.3]',
    '',
    '- Upgrade steps:',
    '  > Back up both databases first.',
    '',
    '  ## Restarting the server',
    '',
    '  Restart Nexus after running migrations.',
    '',
    'See upgrade footnote[^upgrade].',
    '',
    '[^upgrade]: **Required.**',
    '    Back up databases before upgrading; see [ops](docs/operations.md).',
    '',
    '## [1.2.2]',
    '',
    'Older release notes.',
  ].join('\n');
  const bqInListBody = extractChangelogSection(bqInListChangelog, '1.2.3');
  assert.match(bqInListBody, /## Restarting the server/);
  assert.match(bqInListBody, /Restart Nexus after running migrations\./);
  assert.match(
    bqInListBody,
    /\[\^upgrade\]: \*\*Required\.\*\*\n {4}Back up databases before upgrading; see \[ops\]\(docs\/operations\.md\)\./,
  );
  assert.doesNotMatch(bqInListBody, /Older release notes/);

  const bqInListRewritten = rewriteRelativeLinks(bqInListBody, {
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.match(
    bqInListRewritten,
    /\[\^upgrade\]: \*\*Required\.\*\*\n {4}Back up databases before upgrading; see \[ops\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md\)\./,
  );
});

test('releaseNotesMatchesNexusTag checks Nexus table row or anchored first H1 title only', () => {
  const tableNotes = [
    '# Ferrum Nexus — release notes',
    '',
    '`v1.0.0` pairs with Ferrum Edge `v1.0.1`.',
    '',
    '## Supported combination',
    '',
    '| Component | Version | Pinned as |',
    '| --- | --- | --- |',
    '| Ferrum Nexus | `v1.0.0` | Build from `v1.0.0` |',
    '| Ferrum Edge | `v1.0.1` | `ferrumedge/ferrum-edge:v1.0.1@sha256:aaa` |',
    '',
    '## Upgrading example',
    '',
    '| Component | Version | Notes |',
    '| --- | --- | --- |',
    '| Ferrum Nexus | `v1.0.2` | Example target |',
  ].join('\n');

  assert.equal(releaseNotesMatchesNexusTag(tableNotes, 'v1.0.0'), true);
  assert.equal(releaseNotesMatchesNexusTag(tableNotes, 'v1.0.1'), false);
  assert.equal(releaseNotesMatchesNexusTag(tableNotes, 'v1.0.2'), false);

  // GFM tables without outer pipes also match inside `## Supported combination`.
  const pipelessTableNotes = [
    '# Ferrum Nexus — release notes',
    '',
    '## Supported combination',
    '',
    'Component | Version | Pinned as',
    '--- | --- | ---',
    'Ferrum Nexus | `v1.0.0` | Build from tag',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(pipelessTableNotes, 'v1.0.0'), true);
  assert.equal(releaseNotesMatchesNexusTag(pipelessTableNotes, 'v1.0.1'), false);

  const upgradeSubheadingNotes = [
    '# Ferrum Nexus v2.0.0 release notes',
    '',
    '## Upgrading from Ferrum Nexus v1.9.0',
    '',
    'Upgrade instructions.',
  ].join('\n');

  assert.equal(releaseNotesMatchesNexusTag(upgradeSubheadingNotes, 'v2.0.0'), true);
  assert.equal(releaseNotesMatchesNexusTag(upgradeSubheadingNotes, 'v1.9.0'), false);

  assert.equal(
    releaseNotesMatchesNexusTag('# Upgrading from Ferrum Nexus v1.2.3 to v2.0.0\n', 'v1.2.3'),
    false,
  );
  assert.equal(
    releaseNotesMatchesNexusTag(
      '# Ferrum Nexus v1.0.0 / Ferrum Edge v1.2.3 release notes\n',
      'v1.2.3',
    ),
    false,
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
    releaseNotesMatchesNexusTag('# Ferrum Nexus v1.2.3-rc.-hotfix — release notes\n', 'v1.2.3-rc'),
    false,
  );
  assert.equal(
    releaseNotesMatchesNexusTag(
      '# Ferrum Nexus v1.2.3-rc.-hotfix — release notes\n',
      'v1.2.3-rc.-hotfix',
    ),
    true,
  );
  // Title version matching must be case-sensitive on the tag itself.
  assert.equal(
    releaseNotesMatchesNexusTag('# Ferrum Nexus v1.2.3-RC.1 — release notes\n', 'v1.2.3-rc.1'),
    false,
  );
  assert.equal(
    releaseNotesMatchesNexusTag('# ferrum nexus `v1.2.3-rc.1` — release notes\n', 'v1.2.3-rc.1'),
    true,
  );
  assert.equal(
    releaseNotesMatchesNexusTag('# Release Notes\n\nPairs with Ferrum Edge `v2.0.0`.\n', 'v2.0.0'),
    false,
  );
  // A nested example inside a Markdown list must not override the document's release version.
  const nestedExampleNotes = [
    '# Ferrum Nexus v1.2.2 release notes',
    '',
    '- Example snippet:',
    '',
    '  ## Supported combination',
    '',
    '  | Component | Version | Pinned as |',
    '  | --- | --- | --- |',
    '  | Ferrum Nexus | `v1.2.3` | Example |',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(nestedExampleNotes, 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(nestedExampleNotes, 'v1.2.2'), true);

  // Setext `Supported combination` headings must also be recognized so stale compatibility tables are rejected.
  const setextSupportedNotes = [
    '# Ferrum Nexus v2.0.0 release notes',
    '',
    'Supported combination',
    '---------------------',
    '',
    '| Component | Version |',
    '| --- | --- |',
    '| Ferrum Nexus | `v1.9.0` |',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(setextSupportedNotes, 'v2.0.0'), false);
  assert.equal(releaseNotesMatchesNexusTag(setextSupportedNotes, 'v1.9.0'), true);

  // Plain-text pipe lines under Supported combination must not override the actual GFM table.
  const plainPipeExampleNotes = [
    '# Ferrum Nexus v1.2.2 release notes',
    '',
    '## Supported combination',
    '',
    'Ferrum Nexus | v1.2.3 | Example only',
    '',
    '| Component | Version | Pinned as |',
    '| --- | --- | --- |',
    '| Ferrum Nexus | `v1.2.2` | Build from tag |',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(plainPipeExampleNotes, 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(plainPipeExampleNotes, 'v1.2.2'), true);
});

test('rewriteRelativeLinks skips indented code and escaped brackets, handles titles with parens, emoji, and multiline links', (t) => {
  const root = makeFixture(t, { version: '1.2.3' });
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'SECURITY.md'), '# Security\n');
  writeFileSync(join(root, 'README.md'), '# Readme\n');
  writeFileSync(join(root, 'docs', 'operations.md'), '# Ops\n');
  writeFileSync(join(root, 'docs', 'Getting Started.md'), '# Start\n');
  writeFileSync(join(root, 'docs', '🚀.md'), '# Launch\n');
  writeFileSync(join(root, 'docs', 'Guide(v2).md'), '# Guide\n');
  writeFileSync(join(root, 'docs', 'Plan(draft.md'), '# Plan\n');

  const input = [
    'See [Security](SECURITY.md), [Upgrading](docs/operations.md#upgrading), [Dir](docs), [Root](.),',
    '[Encoded](docs/Getting%20Started.md), [Emoji](docs/🚀.md), [Escaped](docs/Guide\\(v2\\).md),',
    '[Plan](docs/Plan\\(draft.md), [Titled](docs/operations.md "Ops (beta"),',
    '[![badge](docs/badge.png)](README.md), [![Preview](docs/screenshots/catalog.png "Nexus ] preview")](README.md), ![Catalog](docs/screenshots/catalog.png), ![Shot][shot], [view shot][shot], \\![EscBang](docs/operations.md), [Frag](docs/operations.md#sec\\(1\\)),',
    '\\[literal](README.md), [External](https://example.com/a), [Anchor](#top), `foo ``` [example](README.md)`, and `[inline](SECURITY.md)`.',
    '',
    '    <!-- comment in indented code must not suppress later link rewriting',
    '    [indented-code](README.md)',
    '',
    'Multiline [guide](',
    '  docs/operations.md#multiline',
    ') link.',
    '',
    'Before [doc](README.md) <!-- start',
    '[hidden](README.md)',
    'end --> and [ops](docs/operations.md) <!-- next',
    '[still-hidden](README.md) --> and [after](SECURITY.md)',
    '',
    'Multiline `<!--',
    'code` followed by [post-span](README.md).',
    '',
    'Paragraph one with stray ` backtick.',
    '',
    'Intervening [between](README.md) paragraph link.',
    '',
    'Paragraph three with another stray ` backtick.',
    '### Upgrade without blank line',
    'See [post-heading](docs/operations.md) and `npm run migrate`.',
    '',
    '- Upgrades',
    '  - Restart the server using [nested guide][nested-def].',
    '',
    '    See [migration guide](docs/operations.md#schema-and-upgrades).',
    '',
    '    [nested-def]: docs/operations.md#nested-def',
    '',
    '        [nested-indented-code](README.md)',
    '',
    '- [list-def]: docs/operations.md#list-def',
    '',
    '> See [quoted-wrap](',
    '> docs/operations.md#wrapped',
    '> "Wrapped"',
    '> ) in a quote.',
    '',
    '> ~~~markdown',
    '> [quoted-fence](README.md)',
    '> ~~~',
    '',
    '```md',
    '[fenced](docs/operations.md)',
    '```',
    '',
    '[shot]: docs/screenshots/catalog.png',
    '[ops]: docs/operations.md#mysql',
    '[release\\]guide]: docs/operations.md',
    '[multi]:',
    '  SECURITY.md',
    '[multi-title]: docs/operations.md "Upgrade',
    'guide for Nexus"',
    '[wrapped',
    '  label]: docs/getting-started.md',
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
    /\[Root\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/tree\/abc123\)/,
  );
  assert.match(
    rewritten,
    /\[Encoded\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/Getting%20Started\.md\)/,
  );
  assert.match(
    rewritten,
    /\[Emoji\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/%F0%9F%9A%80\.md\)/,
  );
  assert.match(
    rewritten,
    /\[Escaped\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/Guide%28v2%29\.md\)/,
  );
  assert.match(
    rewritten,
    /\[Plan\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/Plan%28draft\.md\)/,
  );
  assert.match(
    rewritten,
    /\[Titled\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md "Ops \(beta"\)/,
  );
  assert.match(
    rewritten,
    /\[!\[badge\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/raw\/abc123\/docs\/badge\.png\)\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md\)/,
  );
  assert.match(
    rewritten,
    /\[!\[Preview\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/raw\/abc123\/docs\/screenshots\/catalog\.png "Nexus \] preview"\)\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md\)/,
  );
  assert.match(
    rewritten,
    /!\[Catalog\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/raw\/abc123\/docs\/screenshots\/catalog\.png\)/,
  );
  assert.match(
    rewritten,
    /\\!\[EscBang\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md\)/,
  );
  assert.match(
    rewritten,
    /\[shot\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/raw\/abc123\/docs\/screenshots\/catalog\.png/,
  );
  assert.match(
    rewritten,
    /- \[list-def\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#list-def/,
  );
  assert.match(
    rewritten,
    /> See \[quoted-wrap\]\(\n> https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#wrapped\n> "Wrapped"\n> \) in a quote\./,
  );
  assert.match(
    rewritten,
    /\[Frag\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#sec%281%29\)/,
  );
  assert.match(rewritten, /\\\[literal\]\(README\.md\)/);
  assert.match(rewritten, / {4}\[indented-code\]\(README\.md\)/);
  assert.match(
    rewritten,
    /\[guide\]\(\n  https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#multiline\n\)/,
  );
  assert.match(
    rewritten,
    /Before \[doc\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md\) <!-- start/,
  );
  assert.match(rewritten, /\n\[hidden\]\(README\.md\)\n/);
  const htmlCommentEnd = ['-', '-', '>'].join('');
  assert.ok(
    rewritten.includes(
      `end ${htmlCommentEnd} and [ops](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md) <!-- next`,
    ),
  );
  assert.ok(
    rewritten.includes(
      `[still-hidden](README.md) ${htmlCommentEnd} and [after](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/SECURITY.md)`,
    ),
  );
  assert.match(
    rewritten,
    /code` followed by \[post-span\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md\)\./,
  );
  assert.match(
    rewritten,
    /Intervening \[between\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md\) paragraph link\./,
  );
  assert.match(
    rewritten,
    /### Upgrade without blank line\nSee \[post-heading\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md\) and `npm run migrate`\./,
  );
  assert.match(
    rewritten,
    / {4}See \[migration guide\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#schema-and-upgrades\)\./,
  );
  assert.match(
    rewritten,
    / {4}\[nested-def\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#nested-def/,
  );
  assert.match(rewritten, / {8}\[nested-indented-code\]\(README\.md\)/);
  assert.match(rewritten, /> \[quoted-fence\]\(README\.md\)/);
  assert.match(rewritten, /\[External\]\(https:\/\/example\.com\/a\)/);
  assert.match(rewritten, /\[Anchor\]\(#top\)/);
  assert.match(rewritten, /`foo ``` \[example\]\(README\.md\)`/);
  assert.match(rewritten, /`\[inline\]\(SECURITY\.md\)`/);
  assert.match(rewritten, /\[fenced\]\(docs\/operations\.md\)/);
  assert.match(
    rewritten,
    /\[ops\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md#mysql/,
  );
  assert.match(
    rewritten,
    /\[release\\\]guide\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md/,
  );
  assert.match(
    rewritten,
    /\[multi\]:\n {2}https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/SECURITY\.md/,
  );
  assert.match(
    rewritten,
    /\[multi-title\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md "Upgrade\nguide for Nexus"/,
  );
  assert.match(
    rewritten,
    /\[wrapped\n {2}label\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/getting-started\.md/,
  );

  const fromDocs = rewriteRelativeLinks(
    '[Log](../CHANGELOG.md), [Root](..), and [Ops](operations.md#a)',
    {
      root,
      baseDir: 'docs',
      repo: 'ferrum-edge/ferrum-nexus',
      ref: 'abc123',
    },
  );
  assert.equal(
    fromDocs,
    '[Log](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md), [Root](https://github.com/ferrum-edge/ferrum-nexus/tree/abc123), and [Ops](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md#a)',
  );
});

test('resolveReleaseNotes falls back from CHANGELOG.md to matching docs/release-notes.md to generate-notes', (t) => {
  const root = makeFixture(t, { version: '1.2.3' });
  mkdirSync(join(root, 'docs'), { recursive: true });

  assert.deepEqual(resolveReleaseNotes({ root, tag: 'v1.2.3' }), {
    source: 'generate-notes',
    body: null,
    truncated: false,
  });

  writeFileSync(
    join(root, 'docs', 'release-notes.md'),
    '# Ferrum Nexus — release notes\n\nPairs with Ferrum Edge `v1.2.3`.\n\n| Component | Version | Pinned as |\n| --- | --- | --- |\n| Ferrum Nexus | `v1.0.0` | tag |\n| Ferrum Edge | `v1.2.3` | img |\n',
  );
  assert.deepEqual(resolveReleaseNotes({ root, tag: 'v1.2.3' }), {
    source: 'generate-notes',
    body: null,
    truncated: false,
  });

  // A 4-space-indented code example on the first line must keep its indentation and not match as H1.
  writeFileSync(
    join(root, 'docs', 'release-notes.md'),
    '    # Ferrum Nexus v1.2.3\n\n# Ferrum Nexus v1.2.2\n\nOlder release.\n',
  );
  assert.deepEqual(resolveReleaseNotes({ root, tag: 'v1.2.3' }), {
    source: 'generate-notes',
    body: null,
    truncated: false,
  });
  assert.equal(resolveReleaseNotes({ root, tag: 'v1.2.2' }).source, 'docs/release-notes.md');

  writeFileSync(
    join(root, 'docs', 'release-notes.md'),
    '# Ferrum Nexus v1.2.3 — release notes\n\nSee [Ops](operations.md) and [Install](#install).\n',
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
      body: '# Ferrum Nexus v1.2.3 — release notes\n\nSee [Ops](https://github.com/ferrum-edge/ferrum-nexus/blob/deadbeef/docs/operations.md) and [Install](https://github.com/ferrum-edge/ferrum-nexus/blob/deadbeef/docs/release-notes.md#install).',
      truncated: false,
    },
  );

  writeFileSync(
    join(root, 'CHANGELOG.md'),
    '# Changelog\n\n## [1.2.3] - 2026-12-05\n\n### Added\n\n- See [SECURITY.md](SECURITY.md), [Added](#added), and [migration instructions](#migration).\n\n## [1.2.2] - 2026-12-01\n\n### Migration\n\n- Legacy upgrade steps.\n',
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
      body: '### Added\n\n- See [SECURITY.md](https://github.com/ferrum-edge/ferrum-nexus/blob/deadbeef/SECURITY.md), [Added](https://github.com/ferrum-edge/ferrum-nexus/blob/deadbeef/CHANGELOG.md#added), and [migration instructions](https://github.com/ferrum-edge/ferrum-nexus/blob/deadbeef/CHANGELOG.md#migration).',
      truncated: false,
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
    /^source=(CHANGELOG\.md|docs\/release-notes\.md|generate-notes)\nhas-notes=(true|false)\ntruncated=(true|false)\n$/,
  );
  if (notesOut.includes('has-notes=true')) {
    assert.ok(readFileSync(notesFile, 'utf8').trim().length > 0);
  }
});

test('CLI enforces per-subcommand flags, rejects aliased/symlink-parent/dangling/hard-linked paths, and removes stale output', (t) => {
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

  // Aliased --output and --github-output (symlink, hard link, dangling symlink, and symlink/.. traversal).
  const samePath = join(outDir, 'same.txt');
  const symPath = join(outDir, 'same-link.txt');
  const hardPath = join(outDir, 'same-hard.txt');
  writeFileSync(samePath, 'original\n');
  symlinkSync(samePath, symPath);
  linkSync(samePath, hardPath);
  for (const alias of [symPath, hardPath]) {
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
            alias,
          ],
          { stdio: 'pipe' },
        ),
      (err) => err.status === 2,
    );
  }
  assert.equal(readFileSync(samePath, 'utf8'), 'original\n');

  const futureNotes = join(outDir, 'future-notes.md');
  const danglingGhOut = join(outDir, 'dangling-gh-out.txt');
  symlinkSync(futureNotes, danglingGhOut);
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
          futureNotes,
          '--github-output',
          danglingGhOut,
        ],
        { stdio: 'pipe' },
      ),
    (err) => err.status === 2,
  );
  assert.equal(existsSync(futureNotes), false);

  // Symlinked directory + `..` traversal: alias -> real/sub, so alias/../out === real/out.
  mkdirSync(join(outDir, 'real', 'sub'), { recursive: true });
  symlinkSync(join(outDir, 'real', 'sub'), join(outDir, 'alias'));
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
          'alias/../out',
          '--github-output',
          'real/out',
        ],
        { cwd: outDir, stdio: 'pipe' },
      ),
    (err) => err.status === 2,
  );
  assert.equal(existsSync(join(outDir, 'real', 'out')), false);

  // Nested symlink whose target contains `..`: nested -> alias/../out === real/out.
  symlinkSync('alias/../out', join(outDir, 'nested-out'));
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
          'nested-out',
          '--github-output',
          'real/out',
        ],
        { cwd: outDir, stdio: 'pipe' },
      ),
    (err) => err.status === 2,
  );
  assert.equal(existsSync(join(outDir, 'real', 'out')), false);

  // On POSIX, a literal backslash in a filename is distinct from a `/` separator.
  if (process.platform !== 'win32') {
    mkdirSync(join(outDir, 'notes'), { recursive: true });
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
        'notes\\out.md',
        '--github-output',
        'notes/out.md',
      ],
      { cwd: outDir, encoding: 'utf8' },
    );
    assert.equal(
      readFileSync(join(outDir, 'notes', 'out.md'), 'utf8'),
      'source=generate-notes\nhas-notes=false\ntruncated=false\n',
    );
  }

  // Fallback: generate-notes removes any stale --output file.
  const notesFile = join(outDir, 'notes.md');
  writeFileSync(notesFile, 'stale previous notes\n');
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
  assert.equal(
    readFileSync(ghOut1, 'utf8'),
    'source=generate-notes\nhas-notes=false\ntruncated=false\n',
  );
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
  assert.equal(
    readFileSync(ghOut2, 'utf8'),
    'source=docs/release-notes.md\nhas-notes=true\ntruncated=false\n',
  );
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
  assert.equal(
    readFileSync(ghOut3, 'utf8'),
    'source=CHANGELOG.md\nhas-notes=true\ntruncated=false\n',
  );
  assert.equal(readFileSync(notesFile, 'utf8'), 'Changelog body.\n');
});

test('extractChangelogSection preserves out-of-section and transitive footnotes without leaking unused ones', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-footnotes-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'compose.yml'), 'services: {}\n');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      '- Back up before upgrading.[^Backup]',
      '- See [ops][^extra] and dual notes.[^a][^b]',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '- Minor bug fix.',
      '',
      '[^backup]: Run `pg_dump` before upgrading.',
      '',
      '    Verify the dump per [operations][ops-doc] and note[^nested].',
      '',
      '[^nested]: Tested with [compose](compose.yml).',
      '',
      '[^extra]: Extra note.',
      '',
      '[^a]: First adjacent note.',
      '[^b]: Second adjacent note.',
      '',
      '[^unused]: Should not appear in 1.2.3 or 1.2.2.',
      '',
      '[ops]: docs/operations.md',
      '[ops-doc]: docs/operations.md',
    ].join('\n'),
  );

  const notes123 = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'deadbeef',
  });
  assert.equal(notes123.source, 'CHANGELOG.md');
  assert.match(notes123.body, /\[\^backup\]: Run `pg_dump` before upgrading\./);
  assert.match(
    notes123.body,
    /\[\^nested\]: Tested with \[compose\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/deadbeef\/compose\.yml\)\./,
  );
  assert.match(notes123.body, /\[\^extra\]: Extra note\./);
  assert.match(notes123.body, /\[\^a\]: First adjacent note\./);
  assert.match(notes123.body, /\[\^b\]: Second adjacent note\./);
  assert.match(
    notes123.body,
    /\[ops\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/deadbeef\/docs\/operations\.md/,
  );
  assert.match(
    notes123.body,
    /\[ops-doc\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/deadbeef\/docs\/operations\.md/,
  );
  assert.doesNotMatch(notes123.body, /\[\^unused\]/);

  // Extracting 1.2.2 must not leak footnotes placed at the bottom of the file for 1.2.3.
  const notes122 = resolveReleaseNotes({
    root,
    tag: 'v1.2.2',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'deadbeef',
  });
  assert.equal(notes122.source, 'CHANGELOG.md');
  assert.equal(notes122.body, '- Minor bug fix.');
});

test('extractChangelogSection matches full and collapsed reference-linked version headings', () => {
  const fullRefChangelog = [
    '## [1.2.3][v123] - 2026-12-05',
    '',
    '- Reference-linked heading body.',
    '',
    '## [1.2.2][] - 2026-11-01',
    '',
    '- Collapsed-reference heading body.',
    '',
    '[1.2.1][v121] - 2026-10-01',
    '--------------------------',
    '',
    '- Setext reference-linked heading body.',
    '',
    '## [1.2.0][v120]extra',
    '',
    '- Malformed suffix should not match.',
    '',
    '[v123]: https://github.com/ferrum-edge/ferrum-nexus/releases/tag/v1.2.3',
    '[1.2.2]: https://github.com/ferrum-edge/ferrum-nexus/releases/tag/v1.2.2',
    '[v121]: https://github.com/ferrum-edge/ferrum-nexus/releases/tag/v1.2.1',
  ].join('\n');

  assert.equal(
    extractChangelogSection(fullRefChangelog, '1.2.3'),
    '- Reference-linked heading body.',
  );
  assert.equal(
    extractChangelogSection(fullRefChangelog, '1.2.2'),
    '- Collapsed-reference heading body.',
  );
  assert.equal(
    extractChangelogSection(fullRefChangelog, '1.2.1'),
    '- Setext reference-linked heading body.',
  );
  assert.equal(extractChangelogSection(fullRefChangelog, '1.2.0'), null);
});

test('rewriteRelativeLinks resolves query-only links against the commit-pinned source file', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-query-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      '- [View this line](?plain=1#L12)',
      '- [Plain view](?plain=1)',
      '- [Ref query][qlink]',
      '',
      '[qlink]: <?plain=1&tab=code#L42>',
    ].join('\n'),
  );

  const changelogNotes = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc1234',
  });
  assert.equal(changelogNotes.source, 'CHANGELOG.md');
  assert.equal(
    changelogNotes.body,
    [
      '- [View this line](https://github.com/ferrum-edge/ferrum-nexus/blob/abc1234/CHANGELOG.md?plain=1#L12)',
      '- [Plain view](https://github.com/ferrum-edge/ferrum-nexus/blob/abc1234/CHANGELOG.md?plain=1)',
      '- [Ref query][qlink]',
      '',
      '[qlink]: <https://github.com/ferrum-edge/ferrum-nexus/blob/abc1234/CHANGELOG.md?plain=1&tab=code#L42>',
    ].join('\n'),
  );

  writeFileSync(
    join(root, 'docs', 'release-notes.md'),
    '# Ferrum Nexus v1.2.4 — release notes\n\nSee [line 3](?plain=1#L3).\n',
  );
  const fallbackNotes = resolveReleaseNotes({
    root,
    tag: 'v1.2.4',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc1234',
  });
  assert.equal(fallbackNotes.source, 'docs/release-notes.md');
  assert.equal(
    fallbackNotes.body,
    '# Ferrum Nexus v1.2.4 — release notes\n\nSee [line 3](https://github.com/ferrum-edge/ferrum-nexus/blob/abc1234/docs/release-notes.md?plain=1#L3).',
  );
});

test('extractChangelogSection and rewriteRelativeLinks handle single-dash Setext headings, colon headings, quoted-list fences, and autolinks', () => {
  const changelog = [
    '## v1.2.3: Bug fixes',
    '',
    'Notes for v1.2.3 with <https://example.com/docs/[name](guide)> and [real](docs/guide.md).',
    '',
    '- > ```md',
    '  > [literal](docs/literal.md)',
    '  > ```',
    '',
    '[1.2.2]',
    '-',
    '',
    'Notes for v1.2.2.',
  ].join('\n');

  const section123 = extractChangelogSection(changelog, '1.2.3');
  assert.equal(
    section123,
    [
      'Notes for v1.2.3 with <https://example.com/docs/[name](guide)> and [real](docs/guide.md).',
      '',
      '- > ```md',
      '  > [literal](docs/literal.md)',
      '  > ```',
    ].join('\n'),
  );

  const rewritten = rewriteRelativeLinks(section123, {
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'CHANGELOG.md',
  });
  assert.equal(
    rewritten,
    [
      'Notes for v1.2.3 with <https://example.com/docs/[name](guide)> and [real](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/guide.md).',
      '',
      '- > ```md',
      '  > [literal](docs/literal.md)',
      '  > ```',
    ].join('\n'),
  );

  // Single-dash Setext heading also matches when extracting 1.2.2 directly.
  assert.equal(extractChangelogSection(changelog, '1.2.2'), 'Notes for v1.2.2.');
});

test('extractChangelogSection preserves reference definitions for links wrapped across blockquote lines', () => {
  const changelog = [
    '## [1.2.3] - 2026-12-05',
    '',
    '> See [upgrade',
    '> guide] and [lazy',
    'link].',
    '',
    '> > Nested [deep',
    '> > ref].',
    '',
    '- > Quoted list [list',
    '  > quote].',
    '',
    '## [1.2.2] - 2026-11-01',
    '',
    '- Previous release.',
    '',
    '[upgrade guide]: docs/operations.md',
    '[lazy link]: docs/getting-started.md',
    '[deep ref]: README.md',
    '[list quote]: SECURITY.md',
    '[unused]: docs/unused.md',
  ].join('\n');

  const extracted = extractChangelogSection(changelog, '1.2.3');
  assert.ok(extracted);
  assert.match(extracted, /\[upgrade guide\]: docs\/operations\.md/);
  assert.match(extracted, /\[lazy link\]: docs\/getting-started\.md/);
  assert.match(extracted, /\[deep ref\]: README\.md/);
  assert.match(extracted, /\[list quote\]: SECURITY\.md/);
  assert.doesNotMatch(extracted, /\[unused\]/);
});

test('extractChangelogSection and rewriteRelativeLinks handle comment markers in link titles, comment-only containers, and backticks across GFM table cells', () => {
  const commentEnd = ['-', '-', '>'].join('');

  // Link titles containing `<!--` must not open HTML comment state and swallow subsequent releases.
  const titleChangelog = [
    '## [1.2.3] - 2026-12-05',
    '',
    'See [guide](docs/operations.md "Marker is <!--") and [ref][ref-comment].',
    '',
    '## [1.2.2] - 2026-11-01',
    '',
    'Older 1.2.2 notes must not bleed into 1.2.3.',
    '',
    '[ref-comment]: docs/getting-started.md "Also contains <!--"',
  ].join('\n');
  const titleSection = extractChangelogSection(titleChangelog, '1.2.3');
  assert.ok(titleSection);
  assert.match(titleSection, /\[guide\]\(docs\/operations\.md "Marker is <!--"\)/);
  assert.match(titleSection, /\[ref-comment\]: docs\/getting-started\.md "Also contains <!--"/);
  assert.doesNotMatch(titleSection, /Older 1\.2\.2 notes/);

  // Comment-only blockquote / list sections must return null so fallback sources apply.
  const commentOnlyQuote = [
    '## [1.2.3] - 2026-12-05',
    '',
    `> <!-- Add release notes here ${commentEnd}`,
    '',
    '## [1.2.2] - 2026-11-01',
    '',
    '- Real notes.',
  ].join('\n');
  assert.equal(extractChangelogSection(commentOnlyQuote, '1.2.3'), null);
  assert.equal(extractChangelogSection(commentOnlyQuote, '1.2.2'), '- Real notes.');

  const commentOnlyList = ['## [1.2.3] - 2026-12-05', '', `- <!-- placeholder ${commentEnd}`].join(
    '\n',
  );
  assert.equal(extractChangelogSection(commentOnlyList, '1.2.3'), null);

  // Backticks in separate GFM table cells must not span across cell boundaries and skip links.
  const tableChangelog = [
    '## [1.2.3] - 2026-12-05',
    '',
    '| Left | Link | Right |',
    '| --- | --- | --- |',
    '| literal ` | [guide](docs/operations.md) and [ops][ops-ref] | ` trailing |',
    '',
    '[ops-ref]: docs/getting-started.md',
  ].join('\n');
  const tableSection = extractChangelogSection(tableChangelog, '1.2.3');
  assert.ok(tableSection);
  assert.match(tableSection, /\[ops-ref\]: docs\/getting-started\.md/);

  const rewrittenTable = rewriteRelativeLinks(tableSection, {
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'CHANGELOG.md',
  });
  assert.match(
    rewrittenTable,
    /\| literal ` \| \[guide\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md\) and \[ops\]\[ops-ref\] \| ` trailing \|/,
  );
  assert.match(
    rewrittenTable,
    /\[ops-ref\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/getting-started\.md/,
  );
});

test('verifyReleaseTag catches missing .// relative literal workspaces and extractor/rewriter handle ordered-list fences and table pipe queries', (t) => {
  // Missing literal workspace with duplicate leading slash (`.//new-package`) must fail verification.
  const root = makeFixture(t, { version: '1.2.0' });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'ferrum-nexus-fixture',
      private: true,
      version: '1.2.0',
      workspaces: ['shared', 'server', 'web', './/new-package'],
    }),
  );
  const wsResult = verifyReleaseTag({ root, tag: 'v1.2.0' });
  assert.equal(wsResult.ok, false);
  assert.ok(
    wsResult.errors.some((e) => e.includes('new-package')),
    `Expected missing new-package workspace error, got: ${wsResult.errors.join('; ')}`,
  );

  // Ordered list item `2.` starting with a fence immediately after `1.` must close before `## [1.2.2]`.
  const orderedFenceChangelog = [
    '## [1.2.3] - 2026-12-05',
    '',
    '1. First step.',
    '2. ```bash',
    '   echo hi',
    '   ```',
    '',
    '| Link | Notes |',
    '| --- | --- |',
    '| [filter](docs/api.md?options=a\\|b) | Second cell |',
    '',
    '## [1.2.2] - 2026-11-01',
    '',
    '- Older release notes must not be included.',
  ].join('\n');

  const extracted = extractChangelogSection(orderedFenceChangelog, '1.2.3');
  assert.ok(extracted);
  assert.doesNotMatch(extracted, /Older release notes/);

  const rewritten = rewriteRelativeLinks(extracted, {
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'CHANGELOG.md',
  });
  assert.match(
    rewritten,
    /\| \[filter\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/api\.md\?options=a%7Cb\) \| Second cell \|/,
  );
});

test('extractChangelogSection recognizes reference definitions inside a newly opened blockquote immediately following a paragraph', () => {
  const changelog = [
    '## [1.2.3] - 2026-12-05',
    '',
    '- Follow the [install] instructions.',
    '',
    '## [1.2.2] - 2026-11-01',
    '',
    'Previous paragraph without a blank line before the quote.',
    '> [install]: docs/getting-started.md',
    '',
    '[install]: docs/wrong-destination.md',
  ].join('\n');

  const extracted = extractChangelogSection(changelog, '1.2.3');
  assert.ok(extracted);
  assert.match(extracted, /\[install\]: docs\/getting-started\.md/);
  assert.doesNotMatch(extracted, /wrong-destination/);
});

test('extractChangelogSection and rewriteRelativeLinks stop quoted titles at blockquote exits, parse defs after Setext underlines, and decode character references in link targets', () => {
  // Multiline quoted reference title must not continue past the end of its blockquote into ## [1.2.2].
  const quotedTitleExit = [
    '## [1.2.3] - 2026-12-05',
    '',
    'See [Guide].',
    '',
    '> [Guide]: docs/getting-started.md "Install guide',
    '## [1.2.2] - 2026-11-01',
    'Prior-release setup steps',
    'Title ends here"',
  ].join('\n');
  const extractedQuoted = extractChangelogSection(quotedTitleExit, '1.2.3');
  assert.ok(extractedQuoted);
  assert.doesNotMatch(extractedQuoted, /Prior-release setup steps/);
  assert.doesNotMatch(extractedQuoted, /## \[1\.2\.2\]/);

  // Reference definitions immediately following `===`, `--`, or `-` Setext underlines must be preserved.
  for (const underline of ['=============', '--', '-']) {
    const setextRefChangelog = [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [Guide].',
      '',
      'Release Notes',
      underline,
      '[Guide]: docs/getting-started.md',
    ].join('\n');
    const extracted = extractChangelogSection(setextRefChangelog, '1.2.3');
    assert.ok(extracted, `Expected extraction to succeed for Setext underline ${underline}`);
    assert.match(extracted, /\[Guide\]: docs\/getting-started\.md/);
  }

  // Character references encoding URL schemes (`&colon;`, `&#58;`, `&#x3a;`, `&sol;&sol;`) must not be rewritten as repo paths.
  const entityMarkdown = [
    '- [Named colon](https&colon;//example.com/guide)',
    '- [Decimal colon](https&#58;//example.com/guide)',
    '- [Hex colon](https&#x3a;//example.com/guide)',
    '- [Protocol relative](&sol;&sol;example.com/guide)',
    '- [Relative entity](docs&sol;getting-started.md)',
  ].join('\n');
  const rewritten = rewriteRelativeLinks(entityMarkdown, {
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'CHANGELOG.md',
  });
  assert.match(rewritten, /\[Named colon\]\(https&colon;\/\/example\.com\/guide\)/);
  assert.match(rewritten, /\[Decimal colon\]\(https&#58;\/\/example\.com\/guide\)/);
  assert.match(rewritten, /\[Hex colon\]\(https&#x3a;\/\/example\.com\/guide\)/);
  assert.match(rewritten, /\[Protocol relative\]\(&sol;&sol;example\.com\/guide\)/);
  assert.match(
    rewritten,
    /\[Relative entity\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/getting-started\.md\)/,
  );
});

test('resolveReleaseNotes and releaseNotesMatchesNexusTag handle quoted-list multiline refs, multiline link-title comments, quoted out-of-section footnotes, escaped angle brackets, and ref defs before Setext titles', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-edge5-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'README.md'), '# README\n');
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting Started\n');
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      '10. > [guide]:',
      '    > docs/getting-started.md',
      '',
      '    See [guide], [Example](<README.md?text=a\\>b>), [ops](docs/operations.md "Marker is <!--',
      '    continues here"), and back up first.[^upgrade]',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '- Older release notes must not bleed into 1.2.3.',
      '',
      '> [^upgrade]: Back up the database before upgrading.',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.match(
    resolved.body,
    / {4}> https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/getting-started\.md/,
  );
  assert.match(
    resolved.body,
    /\[Example\]\(<https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md\?text=a%3Eb>\)/,
  );
  assert.match(resolved.body, /\[\^upgrade\]: Back up the database before upgrading\./);
  assert.doesNotMatch(resolved.body, /Older release notes must not bleed/);

  // Fallback docs/release-notes.md with a link reference definition immediately before a Setext title.
  assert.equal(
    releaseNotesMatchesNexusTag(
      ['[ref]: https://example.com', 'Ferrum Nexus v1.2.3', '==================='].join('\n'),
      'v1.2.3',
    ),
    true,
  );
});

test('resolveReleaseNotes treats unclosed inline <!-- as literal text and preserves plain ref destinations with escaped >', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-inline-comment-ref-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'Show the marker <!-- in a template and see [Guide][install].',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      'Old notes must not appear.',
      '',
      '[install]: docs/operations.md?filter=size\\>10',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.equal(
    resolved.body,
    [
      'Show the marker <!-- in a template and see [Guide][install].',
      '',
      '[install]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md?filter=size%3E10',
    ].join('\n'),
  );
});

test('resolveReleaseNotes rewrites links after literal <!-- and inside HTML-attribute brackets, and applies Unicode case folding to ref labels', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-inline-html-unicode-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting started\n');
  writeFileSync(
    join(root, 'docs', 'release-notes.md'),
    [
      '# Ferrum Nexus v1.2.3',
      '',
      'See [the guide](getting-started.md) after the literal <!-- marker and read [it again](getting-started.md).',
      '',
      '[Read <span title="x] y">the guide</span>](getting-started.md)',
    ].join('\n'),
  );

  const fallback = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(fallback.source, 'docs/release-notes.md');
  assert.equal(
    fallback.body,
    [
      '# Ferrum Nexus v1.2.3',
      '',
      'See [the guide](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md) after the literal <!-- marker and read [it again](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md).',
      '',
      '[Read <span title="x] y">the guide</span>](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md)',
    ].join('\n'),
  );

  // Unicode case folding (`Straße` <-> `STRASSE`).
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [Guide][Straße].',
      '',
      '[STRASSE]: docs/getting-started.md',
    ].join('\n'),
  );
  const unicodeNotes = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(unicodeNotes.source, 'CHANGELOG.md');
  assert.match(
    unicodeNotes.body,
    /\[STRASSE\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/getting-started\.md/,
  );
});

test('extractChangelogSection and rewriteRelativeLinks handle list refs inside quoted lists and preserve entity-like filenames/queries', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-nested-bq-entity-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'docs', 'api.md'), '# API\n');
  writeFileSync(join(root, 'docs', 'R&copy;.md'), '# Entity file\n');
  writeFileSync(join(root, 'README.md'), '# README\n');

  // Inside the selected section: list refs inside a blockquote nested in a list must be rewritten.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [migration guide][guide], [api][other], [EntityFile](docs/R\\&copy;.md), and [Source](README.md?mode=ops\\&amp;preview=on).',
      '',
      '- Context',
      '',
      '  > - [guide]: docs/operations.md',
      '  >   [other]: docs/api.md',
    ].join('\n'),
  );
  const insideNotes = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(insideNotes.source, 'CHANGELOG.md');
  assert.match(
    insideNotes.body,
    / {2}> - \[guide\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md/,
  );
  assert.match(
    insideNotes.body,
    /\[other\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/api\.md/,
  );
  // Direct rewriteRelativeLinks also rewrites both nested list-inside-blockquote defs in place.
  const directNested = rewriteRelativeLinks(
    ['- Context', '', '  > - [guide]: docs/operations.md', '  >   [other]: docs/api.md'].join('\n'),
    { root, repo: 'ferrum-edge/ferrum-nexus', ref: 'abc123', sourceFile: 'CHANGELOG.md' },
  );
  assert.match(
    directNested,
    / {2}> {3}\[other\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/api\.md/,
  );
  assert.match(
    insideNotes.body,
    /\[EntityFile\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/R%26copy;\.md\)/,
  );
  assert.match(
    insideNotes.body,
    /\[Source\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md\?mode=ops&amp;amp;preview=on\)/,
  );

  // Outside the selected section: list refs inside a blockquote nested in a list must be exported.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [migration guide][guide] and [api][other].',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '- Context',
      '',
      '  > - [guide]: docs/operations.md',
      '  >   [other]: docs/api.md',
    ].join('\n'),
  );
  const outsideNotes = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(outsideNotes.source, 'CHANGELOG.md');
  assert.match(
    outsideNotes.body,
    /\[guide\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md/,
  );
  assert.match(
    outsideNotes.body,
    /\[other\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/api\.md/,
  );
});

test('resolveReleaseNotes preserves links spanning multiline inline comments and keeps paragraph text after inline comments', () => {
  const commentEnd = ['-', '-', '>'].join('');
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-inline-comment-para-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      '[Upgrade <!-- note',
      `continues ${commentEnd} guide](docs/operations.md)`,
      '',
      'Follow the setup <!-- inline note',
      `ends here ${commentEnd}`,
      '[requirements]: docs/operations.md',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(
    resolved.body.includes(
      `[Upgrade <!-- note\ncontinues ${commentEnd} guide](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)`,
    ),
  );
  assert.ok(resolved.body.includes('\n[requirements]: docs/operations.md'));
});

test('resolveReleaseNotes decodes full HTML5 entities in destinations and folds capital sharp S (ẞ) to SS', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-html5-sharp-s-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [guide](docs/R&copy;.md), [umlaut](/f&ouml;&ouml;), [escaped](docs/R\\&copy;.md), and [ẞ].',
      '',
      '[SS]: docs/operations.md',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.match(
    resolved.body,
    /\[guide\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/R%C2%A9\.md\)/,
  );
  assert.match(
    resolved.body,
    /\[umlaut\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/f%C3%B6%C3%B6\)/,
  );
  assert.match(
    resolved.body,
    /\[escaped\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/R%26copy;\.md\)/,
  );
  assert.match(
    resolved.body,
    /\[SS\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md/,
  );

  // Unicode default case folding keeps dotless `ı` distinct from `i`, and
  // decoded backslashes (`&#92;`) in query strings are percent-encoded so they
  // cannot escape the closing `)` of an inline link.
  writeFileSync(join(root, 'README.md'), '# README\n');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [README][i] and [Path](README.md?path=C:&#92;).',
      '',
      '[ı]: docs/operations.md',
      '[i]: README.md',
    ].join('\n'),
  );
  const distinctAndBackslash = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(distinctAndBackslash.source, 'CHANGELOG.md');
  assert.match(
    distinctAndBackslash.body,
    /\[Path\]\(https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md\?path=C:%5C\)/,
  );
  assert.match(
    distinctAndBackslash.body,
    /\[i\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md/,
  );
  assert.doesNotMatch(distinctAndBackslash.body, /\[ı\]:/);
});

test('extractChangelogSection and rewriteRelativeLinks handle deeply nested blockquotes, NBSP ref labels, and 4-space-indented next-line titles', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-nbsp-nested-title-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'README.md'), '# README\n');

  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [Setup][guide], [NBSP][a\u00a0b], [Space][a b], and [Titled][titled].',
      '',
      '[titled]: docs/operations.md',
      '    "Operations guide"',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '> - > [guide]: docs/operations.md',
      '',
      '[a\u00a0b]: docs/operations.md',
      '[a b]: README.md',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.match(
    resolved.body,
    /\[guide\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md/,
  );
  assert.match(
    resolved.body,
    /\[a\u00a0b\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md/,
  );
  assert.match(
    resolved.body,
    /\[a b\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/README\.md/,
  );
  assert.match(
    resolved.body,
    /\[titled\]: https:\/\/github\.com\/ferrum-edge\/ferrum-nexus\/blob\/abc123\/docs\/operations\.md\n {4}"Operations guide"/,
  );
  // Ensure the 4-space-indented title was NOT left behind in the body as an indented code block.
  assert.equal(resolved.body.split('"Operations guide"').length - 1, 1);
});

test('extractChangelogSection, releaseNotesMatchesNexusTag, and rewriteRelativeLinks handle prose-preceded GFM tables and inline comments in ref labels', () => {
  const commentEnd = ['-', '-', '>'].join('');
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-table-comment-label-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'README.md'), '# README\n');

  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'Install notes:',
      '| Component | Version | Docs |',
      '| --- | --- | --- |',
      `| Ferrum Nexus | \`v1.2.3\` | [Table <!-- note ${commentEnd} link] and \`code | [ops](docs/operations.md) |`,
      '---',
      '',
      `### [Heading <!-- note ${commentEnd} link]`,
      '',
      `Restart after upgrading; see [Upgrade <!-- note ${commentEnd} guide].`,
      '',
      'Follow [Install <!--',
      'multiline',
      `${commentEnd} steps] and <!-- [Hidden][hidden] ${commentEnd} done.`,
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      `[Upgrade <!-- note ${commentEnd} guide]: docs/operations.md`,
      '[Install <!--',
      'multiline',
      `${commentEnd} steps]: README.md`,
      `[Heading <!-- note ${commentEnd} link]: docs/operations.md`,
      `[Table <!-- note ${commentEnd} link]: README.md`,
      '[hidden]: docs/operations.md',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(resolved.body.includes('Restart after upgrading;'));
  assert.ok(
    resolved.body.includes(
      '[ops](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)',
    ),
  );
  assert.ok(
    resolved.body.includes(
      `[Upgrade <!-- note ${commentEnd} guide]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md`,
    ),
  );
  assert.ok(
    resolved.body.includes(
      `[Install <!--\nmultiline\n${commentEnd} steps]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md`,
    ),
  );
  assert.ok(
    resolved.body.includes(
      `[Heading <!-- note ${commentEnd} link]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md`,
    ),
  );
  assert.ok(
    resolved.body.includes(
      `[Table <!-- note ${commentEnd} link]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md`,
    ),
  );
  assert.ok(!resolved.body.includes('[hidden]:'));

  const fallbackNotes = [
    '# Ferrum Nexus v1.2.2',
    '',
    '## Supported combination',
    '',
    'Install notes:',
    '| Component | Version |',
    '| --- | --- |',
    '| Ferrum Nexus | `v1.2.3` |',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(fallbackNotes, 'v1.2.3'), true);
  assert.equal(releaseNotesMatchesNexusTag(fallbackNotes, 'v1.2.2'), false);
});

test('releaseNotesMatchesNexusTag compares rendered cell text and extractChangelogSection preserves headings inside <details>', () => {
  // Linked component cell with stale version must NOT fall back to the H1 title.
  const staleLinkedRow = [
    '# Ferrum Nexus v1.2.3 release notes',
    '',
    '## Supported combination',
    '',
    '| Component | Version |',
    '| --- | --- |',
    '| [Ferrum Nexus](../README.md) | v1.2.2 |',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(staleLinkedRow, 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(staleLinkedRow, 'v1.2.2'), true);

  // Reference-linked component and linked version cell must both render cleanly.
  const refLinkedRow = [
    '# Ferrum Nexus v1.2.3 release notes',
    '',
    '## Supported combination',
    '',
    '| Component | Version |',
    '| --- | --- |',
    '| **[Ferrum Nexus][nexus]** | [`v1.2.2`][rel] |',
    '',
    '[nexus]: ../README.md',
    '[rel]: https://github.com/ferrum-edge/ferrum-nexus/releases/tag/v1.2.2',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(refLinkedRow, 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(refLinkedRow, 'v1.2.2'), true);

  const matchingLinkedRow = [
    '# Ferrum Nexus v1.2.2 release notes',
    '',
    '## Supported combination',
    '',
    '| Component | Version |',
    '| --- | --- |',
    '| [Ferrum Nexus](../README.md) | [`v1.2.3`](https://github.com/ferrum-edge/ferrum-nexus/releases/tag/v1.2.3) |',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(matchingLinkedRow, 'v1.2.3'), true);

  // Headings inside `<details>` must not truncate the extracted release section,
  // while `<details>` inside code spans/fences must not suppress real section boundaries.
  const changelogWithDetails = [
    '## [1.2.4] - 2026-12-10',
    '',
    '<details>',
    '<summary>Historical note</summary>',
    '',
    '## [1.2.3] - example inside earlier details must not match',
    '',
    '</details>',
    '',
    '## [1.2.3] - 2026-12-05',
    '',
    '- Top-level change mentioning `<details>` in inline code.',
    '',
    '```html',
    '<details>',
    '```',
    '',
    '<details>',
    '<summary>Database migration</summary>',
    '',
    '## Database migration',
    '',
    'Run `npm run migrate` before restarting.',
    '',
    '<details open>',
    '<summary>Rollback</summary>',
    '',
    'Rollback steps',
    '---',
    '',
    'Restore from backup.',
    '',
    '</details>',
    '',
    '</details>',
    '',
    '- Follow-up fix after the collapsible section.',
    '',
    '## [1.2.2] - 2026-11-01',
    '',
    '- Older release entry that must not leak.',
  ].join('\n');

  const extracted = extractChangelogSection(changelogWithDetails, '1.2.3');
  assert.ok(extracted);
  assert.ok(extracted.includes('- Top-level change mentioning `<details>` in inline code.'));
  assert.ok(extracted.includes('## Database migration'));
  assert.ok(extracted.includes('Run `npm run migrate` before restarting.'));
  assert.ok(extracted.includes('Restore from backup.'));
  assert.ok(extracted.includes('- Follow-up fix after the collapsible section.'));
  assert.ok(!extracted.includes('Older release entry'));
  assert.ok(!extracted.includes('example inside earlier details'));
});

test('extractChangelogSection and rewriteRelativeLinks handle <details> in link titles, unclosed trailing fences, and bracketed image alt text', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-details-fence-img-'));
  mkdirSync(join(root, 'docs', 'screenshots'), { recursive: true });
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting Started\n');
  writeFileSync(join(root, 'docs', 'screenshots', 'catalog.png'), 'png');
  writeFileSync(join(root, 'docs', 'ferrum_nexus.png'), 'png');
  writeFileSync(join(root, 'README.md'), '# README\n');

  // 1. `<details>` inside single-line/multiline link titles and ref def titles must not merge sections.
  const linkTitleDetailsMd = [
    '## [1.2.3] - 2026-12-05',
    '',
    'See [the guide](docs/getting-started.md "Support for <details>"),',
    '[multiline](',
    '  docs/getting-started.md',
    '  "Another <details> title"',
    '), and [ref][details-ref].',
    '',
    '[details-ref]: docs/getting-started.md "Ref <details> title"',
    '',
    '## [1.2.2] - 2026-11-01',
    '',
    'Old release notes.',
  ].join('\n');
  const detailsExtracted = extractChangelogSection(linkTitleDetailsMd, '1.2.3');
  assert.ok(detailsExtracted);
  assert.ok(detailsExtracted.includes('Support for <details>'));
  assert.ok(!detailsExtracted.includes('Old release notes.'));

  // 2. Unclosed trailing code fence must prepend referenced definitions/footnotes before the body.
  const openFenceMd = [
    '[guide]: docs/getting-started.md',
    '[^note]: Footnote referencing [guide].',
    '',
    '## [1.2.3] - 2026-12-05',
    '',
    'See [the guide][guide][^note].',
    '',
    '```text',
    'example',
  ].join('\n');
  const openFenceExtracted = extractChangelogSection(openFenceMd, '1.2.3');
  assert.ok(openFenceExtracted);
  assert.ok(
    openFenceExtracted.indexOf('[guide]: docs/getting-started.md') <
      openFenceExtracted.indexOf('```text'),
    'referenced definition must be placed before an unclosed trailing fence',
  );
  assert.ok(
    openFenceExtracted.indexOf('[^note]: Footnote referencing [guide].') <
      openFenceExtracted.indexOf('```text'),
    'referenced footnote must be placed before an unclosed trailing fence',
  );

  // 3. Reference images with nested brackets in alt text and linked reference images get /raw/ URLs.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      '![Dashboard [preview]][screenshot]',
      '',
      '[![Badge][badge-img]][docs-link]',
      '',
      '[See ![Logo][logo-img]](README.md)',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '[screenshot]: docs/screenshots/catalog.png',
      '[badge-img]: docs/ferrum_nexus.png',
      '[logo-img]: docs/ferrum_nexus.png',
      '[docs-link]: docs/getting-started.md',
    ].join('\n'),
  );
  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(
    resolved.body.includes(
      '[screenshot]: https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[badge-img]: https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/ferrum_nexus.png',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[logo-img]: https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/ferrum_nexus.png',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[docs-link]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md',
    ),
  );
});

test('extractChangelogSection and releaseNotesMatchesNexusTag handle multiline inline comments in Setext headings and build-metadata comparison', () => {
  const commentEnd = ['-', '-', '>'].join('');
  const md = [
    '## 1.2.3',
    '',
    'New fixes.',
    '',
    '<!-- keep block comment',
    '---',
    `${commentEnd}`,
    '',
    'After block comment.',
    '',
    '1.2.2 <!-- old',
    `release ${commentEnd}`,
    '---',
    '',
    'Old fixes.',
  ].join('\n');

  const extracted123 = extractChangelogSection(md, '1.2.3');
  assert.ok(extracted123);
  assert.ok(extracted123.includes('New fixes.'));
  assert.ok(extracted123.includes('After block comment.'));
  assert.ok(!extracted123.includes('1.2.2'));
  assert.ok(!extracted123.includes('Old fixes.'));

  const extracted122 = extractChangelogSection(md, '1.2.2');
  assert.equal(extracted122, 'Old fixes.');

  const setextFallback = [
    'Ferrum Nexus <!-- multiline',
    `title ${commentEnd} v1.2.3`,
    '===',
    '',
    'Notes for v1.2.3.',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(setextFallback, 'v1.2.3'), true);
  assert.equal(releaseNotesMatchesNexusTag(setextFallback, 'v1.2.2'), false);

  // Build-metadata SemVer comparison used by the post-publish audit.
  assert.equal(compareReleaseTags('v2.0.0+hotfix.1', 'v1.2.3'), 1);
  assert.equal(compareReleaseTags('v1.2.3+hotfix.1', 'v1.2.3'), 0);
});

test('extractChangelogSection handles multiline <details> and </details> tags and multiline HTML attributes', () => {
  const md = [
    '## [1.2.3] - 2026-12-05',
    '',
    '<div title="',
    '<details>',
    '">Note</div>',
    '',
    '<details',
    '  open>',
    '<summary>Migration</summary>',
    '',
    '## Database migration',
    '',
    'Run migrations.',
    '',
    '</details',
    '>',
    '',
    '- Follow-up fix.',
    '',
    '## [1.2.2] - 2026-11-01',
    '',
    '- Previous release notes.',
  ].join('\n');

  const extracted123 = extractChangelogSection(md, '1.2.3');
  assert.ok(extracted123);
  assert.ok(extracted123.includes('## Database migration'));
  assert.ok(extracted123.includes('- Follow-up fix.'));
  assert.ok(!extracted123.includes('Previous release notes.'));

  const extracted122 = extractChangelogSection(md, '1.2.2');
  assert.equal(extracted122, '- Previous release notes.');
});

test('extractChangelogSection and rewriteRelativeLinks handle multiline HTML comments in <details>, defs between indented code blocks, and GFM bare URL autolinks', () => {
  const commentEnd = ['-', '-', '>'].join('');
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-comment-code-autolink-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');

  // 1. Multiline HTML comment containing `</details>` inside a `<details>` HTML block must not close it.
  const detailsWithCommentMd = [
    '## [1.2.3] - 2026-12-05',
    '',
    '<details>',
    '<summary>Migration</summary>',
    '<!-- note',
    '</details>',
    commentEnd,
    '',
    '## Migration steps',
    '',
    'Run the migration script.',
    '',
    '</details>',
    '',
    '- After details.',
    '',
    '## [1.2.2] - 2026-11-01',
    '',
    '- Old notes.',
  ].join('\n');
  const detailsOut = extractChangelogSection(detailsWithCommentMd, '1.2.3');
  assert.ok(detailsOut);
  assert.ok(detailsOut.includes('## Migration steps'));
  assert.ok(detailsOut.includes('Run the migration script.'));
  assert.ok(detailsOut.includes('- After details.'));
  assert.ok(!detailsOut.includes('Old notes.'));

  // 2. Reference definition between two indented code blocks must keep the two code blocks separate.
  const separatedCodeMd = [
    '## [1.2.3] - 2026-12-05',
    '',
    'Choose the backup command for your database.',
    '',
    '    pg_dump nexus > nexus.pg.sql',
    '',
    '[backup]: docs/operations.md',
    '',
    '    mysqldump nexus > nexus.mysql.sql',
    '',
    '[unused]: docs/operations.md',
    '',
    '    sqlite3 nexus.db .dump > nexus.sqlite.sql',
    '',
    'See [backup].',
  ].join('\n');
  const codeOut = extractChangelogSection(separatedCodeMd, '1.2.3');
  assert.ok(codeOut);
  assert.ok(
    codeOut.indexOf('    pg_dump') < codeOut.indexOf('[backup]: docs/operations.md') &&
      codeOut.indexOf('[backup]: docs/operations.md') < codeOut.indexOf('    mysqldump'),
    'referenced definition stays in place between the two indented code blocks',
  );
  assert.ok(!codeOut.includes('[unused]:'));
  assert.ok(
    codeOut.indexOf('    mysqldump') < codeOut.indexOf(`<!-- ${commentEnd}`) &&
      codeOut.indexOf(`<!-- ${commentEnd}`) < codeOut.indexOf('    sqlite3'),
    'dropping an unreferenced definition between indented code blocks preserves block separation',
  );

  // 3. GFM bare URL autolinks must not have bracketed suffixes rewritten, while real links still rewrite.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'Bare URL: https://example.com/[test](docs/operations.md)',
      'Paren URL: (https://example.com/[test](docs/operations.md))',
      'WWW URL: www.example.com/[test](docs/operations.md)',
      'Real link with URL text: [Visit https://example.com/foo](docs/operations.md)',
      'Bare URL with ref-like suffix: https://example.com/[ref][unused-ref]',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '[unused-ref]: docs/operations.md',
    ].join('\n'),
  );
  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(resolved.body.includes('Bare URL: https://example.com/[test](docs/operations.md)'));
  assert.ok(resolved.body.includes('Paren URL: (https://example.com/[test](docs/operations.md))'));
  assert.ok(resolved.body.includes('WWW URL: www.example.com/[test](docs/operations.md)'));
  assert.ok(
    resolved.body.includes(
      '[Visit https://example.com/foo](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)',
    ),
  );
  assert.ok(!resolved.body.includes('[unused-ref]:'));
});

test('extractChangelogSection preserves ordered-list boundaries across dropped defs and rewriteRelativeLinks rewrites HTML screenshot/link attributes', () => {
  const commentEnd = ['-', '-', '>'].join('');
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-lists-html-img-'));
  mkdirSync(join(root, 'docs', 'screenshots'), { recursive: true });
  writeFileSync(join(root, 'docs', 'screenshots', 'catalog.png'), 'png');
  writeFileSync(join(root, 'docs', 'screenshots', 'api-docs.png'), 'png');
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');

  // 1. Dropping an unused definition between two ordered lists must not merge/renumber them.
  const twoListsMd = [
    '## [1.2.3] - 2026-12-05',
    '',
    '1. Back up the database.',
    '',
    '[archived-guide]: docs/operations.md',
    '',
    '5. Restart Nexus.',
  ].join('\n');
  const listsOut = extractChangelogSection(twoListsMd, '1.2.3');
  assert.ok(listsOut);
  assert.ok(!listsOut.includes('[archived-guide]:'));
  assert.ok(
    listsOut.indexOf('1. Back up the database.') < listsOut.indexOf(`<!-- ${commentEnd}`) &&
      listsOut.indexOf(`<!-- ${commentEnd}`) < listsOut.indexOf('5. Restart Nexus.'),
  );

  // 2. HTML blocks (including `<pre>`) and inline HTML rewrite repo-relative img/a/source/video URLs without touching comments/script/textarea/external URLs.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      '<img src="docs/screenshots/catalog.png" width="600" alt="API catalog">',
      '',
      '<p align="center">',
      '  <img',
      '    src="docs/screenshots/api-docs.png"',
      '    alt="OpenAPI docs"',
      '  />',
      `  <!-- <img src="docs/screenshots/catalog.png" /> ${commentEnd}`,
      '</p>',
      '',
      '<picture>',
      '  <source srcset="docs/screenshots/catalog.png 1x, docs/screenshots/api-docs.png 2x" />',
      '  <img src="https://example.com/external.png" alt="External" />',
      '</picture>',
      '',
      'Inline <a href="docs/operations.md?plain=1&amp;view=full">operations</a> and <img src="docs/screenshots/catalog.png" width="400">.',
      '',
      '<pre>',
      '<a href="docs/operations.md">Operations</a>',
      '<img src="docs/screenshots/catalog.png">',
      '</pre>',
      '',
      '<textarea>',
      '<img src="docs/screenshots/catalog.png">',
      '</textarea>',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(
    resolved.body.includes(
      '<img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png" width="600" alt="API catalog">',
    ),
  );
  assert.ok(
    resolved.body.includes(
      'src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/api-docs.png"',
    ),
  );
  assert.ok(
    resolved.body.includes(`<!-- <img src="docs/screenshots/catalog.png" /> ${commentEnd}`),
  );
  assert.ok(
    resolved.body.includes(
      'srcset="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png 1x, https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/api-docs.png 2x"',
    ),
  );
  assert.ok(
    resolved.body.includes('<img src="https://example.com/external.png" alt="External" />'),
  );
  assert.ok(
    resolved.body.includes(
      'Inline <a href="https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md?plain=1&amp;view=full">operations</a> and <img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png" width="400">.',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '<pre>\n<a href="https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md">Operations</a>\n<img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png">\n</pre>',
    ),
  );
  assert.ok(
    resolved.body.includes('<textarea>\n<img src="docs/screenshots/catalog.png">\n</textarea>'),
  );
});

test('rewriteRelativeLinks quotes rewritten unquoted HTML attrs, encodes pipes in HTML queries for GFM tables, and decodes srcset once', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-html-edge-'));
  mkdirSync(join(root, 'images'), { recursive: true });
  writeFileSync(join(root, 'images', 'demo.png'), 'png');
  writeFileSync(join(root, 'R&copy;.png'), 'png');

  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'Screenshot: <img src=images/demo.png?raw&#61;1>',
      '',
      '| Screenshot |',
      '| --- |',
      '| <img src="images/demo.png?view=before&#124;after"> |',
      '',
      '<picture>',
      '<source media="(prefers-color-scheme: dark)" srcset="R&amp;copy;.png">',
      '<img src="R&amp;copy;.png" alt="Demo">',
      '</picture>',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(
    resolved.body.includes(
      'Screenshot: <img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/images/demo.png?raw=1">',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '| <img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/images/demo.png?view=before%7Cafter"> |',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '<source media="(prefers-color-scheme: dark)" srcset="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/R%26copy;.png">',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '<img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/R%26copy;.png" alt="Demo">',
    ),
  );
});

test('rewriteRelativeLinks handles multiline HTML screenshots inside blockquotes and link defs starting a footnote body', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-bq-html-fn-def-'));
  mkdirSync(join(root, 'docs', 'screenshots'), { recursive: true });
  writeFileSync(join(root, 'docs', 'screenshots', 'catalog.png'), 'png');
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');

  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See the migration note.[^migration]',
      '',
      '> <img',
      '>   src="docs/screenshots/catalog.png"',
      '>   alt="Catalog">',
      '',
      '> <p align="center">',
      '>   <img',
      '>     src="docs/screenshots/catalog.png"',
      '>     alt="Centered"',
      '>   />',
      '> </p>',
      '',
      '> Inline screenshot: <img',
      '>   src="docs/screenshots/catalog.png"',
      '>   width="600">',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '[^migration]:',
      '    [guide]: docs/operations.md',
      '    See [the guide][guide].',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(
    resolved.body.includes(
      '> <img\n>   src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png"\n>   alt="Catalog">',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '> <p align="center">\n>   <img\n>     src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png"\n>     alt="Centered"\n>   />\n> </p>',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '> Inline screenshot: <img\n>   src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png"\n>   width="600">',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[^migration]:\n    [guide]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md\n    See [the guide][guide].',
    ),
  );
});

test('extractChangelogSection preserves list-item continuity across dropped in-list defs and rewriteRelativeLinks handles 4-space-indented nested blockquote HTML screenshots', () => {
  const commentEnd = ['-', '-', '>'].join('');
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-inlist-def-nested-bq-'));
  mkdirSync(join(root, 'images'), { recursive: true });
  writeFileSync(join(root, 'images', 'demo.png'), 'png');

  // 1. Dropping an unused ref def between two paragraphs of the same list item must NOT insert an unindented comment that splits the list.
  const listWithInItemDef = [
    '## [1.2.3] - 2026-12-05',
    '',
    '1. Back up the databases.',
    '',
    '   [unused]: docs/operations.md',
    '',
    '   Verify the backup before upgrading.',
    '',
    '1. Run the migration.',
  ].join('\n');
  const extracted = extractChangelogSection(listWithInItemDef, '1.2.3');
  assert.ok(extracted);
  assert.ok(!extracted.includes('[unused]:'));
  assert.ok(!extracted.includes(`<!-- ${commentEnd}`));
  assert.ok(extracted.includes('1. Back up the databases.'));
  assert.ok(extracted.includes('   Verify the backup before upgrading.'));
  assert.ok(extracted.includes('1. Run the migration.'));

  // 2. Multiline HTML screenshot inside a 4-space-indented blockquote (`10. >`).
  const nestedBqScreenshot = [
    '10. > <img',
    '    >   src="images/demo.png"',
    '    >   alt="Screenshot">',
  ].join('\n');
  const rewritten = rewriteRelativeLinks(nestedBqScreenshot, {
    root,
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'CHANGELOG.md',
  });
  assert.equal(
    rewritten,
    [
      '10. > <img',
      '    >   src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/images/demo.png"',
      '    >   alt="Screenshot">',
    ].join('\n'),
  );
});

test('rewriteRelativeLinks pins HTML links/images in <pre> blocks and preserves literal outer destinations of nested Markdown links', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-pre-nested-links-'));
  mkdirSync(join(root, 'docs', 'screenshots'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'docs', 'screenshots', 'catalog.png'), 'png');
  writeFileSync(join(root, 'README.md'), '# README\n');

  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      '<pre><a href="docs/operations.md">Operations</a> and &lt;a href="README.md"&gt;escaped&lt;/a&gt; and [literal](README.md)</pre>',
      '',
      '<pre>',
      '<img',
      '',
      'src="docs/screenshots/catalog.png">',
      '</pre>',
      '',
      '<script>',
      'const u = \'<a href="docs/operations.md">ops</a>\';',
      '</script>',
      '',
      '[See [operations](docs/operations.md)](README.md)',
      '[See [operations][ops]](README.md)',
      '[See [ops] guide](README.md)',
      '[See ![alt [nested](docs/operations.md)](docs/screenshots/catalog.png)](README.md)',
      '[See [missing][undef]](README.md)',
      '[See <https://example.com>](README.md)',
      '[![Operations diagram](docs/screenshots/catalog.png)](docs/operations.md)',
      '',
      '[ops]: docs/operations.md',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');

  // 1. `<pre>` rewrites live HTML tags while ignoring escaped HTML, literal Markdown, and `<script>`.
  assert.ok(
    resolved.body.includes(
      '<pre><a href="https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md">Operations</a> and &lt;a href="README.md"&gt;escaped&lt;/a&gt; and [literal](README.md)</pre>',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '<pre>\n<img\n\nsrc="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png">\n</pre>',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '<script>\nconst u = \'<a href="docs/operations.md">ops</a>\';\n</script>',
    ),
  );

  // 2. Outer destinations of nested Markdown links stay literal instead of becoming autolinked URLs.
  assert.ok(
    resolved.body.includes(
      '[See [operations](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)](README.md)',
    ),
  );
  assert.ok(resolved.body.includes('[See [operations][ops]](README.md)'));
  assert.ok(resolved.body.includes('[See [ops] guide](README.md)'));
  assert.ok(
    resolved.body.includes(
      '[See ![alt [nested](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)](https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png)](README.md)',
    ),
  );

  // 3. Valid outer links (undefined ref text, autolink inside label, or linked image) still rewrite.
  assert.ok(
    resolved.body.includes(
      '[See [missing][undef]](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md)',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[See <https://example.com>](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md)',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[![Operations diagram](https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png)](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)',
    ),
  );
});

test('releaseNotesMatchesNexusTag ignores compatibility tables inside <details>, rewriteRelativeLinks strips blockquote markers in multiline HTML attrs, and importing release.mjs survives non-path argv[1]', () => {
  // 1. Compatibility table inside `<details>` must not shadow the real `## Supported combination` table.
  const releaseNotesWithArchivedTable = [
    '# Ferrum Nexus v2.0.0',
    '',
    '## Supported combination',
    '',
    '<details>',
    '<summary>Previous release</summary>',
    '',
    '| Component | Version |',
    '| --- | --- |',
    '| Ferrum Nexus | `v1.0.0` |',
    '',
    '</details>',
    '',
    '| Component | Version |',
    '| --- | --- |',
    '| Ferrum Nexus | `v2.0.0` |',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(releaseNotesWithArchivedTable, 'v2.0.0'), true);
  assert.equal(releaseNotesMatchesNexusTag(releaseNotesWithArchivedTable, 'v1.0.0'), false);

  // 2. Multiline quoted HTML attributes inside blockquotes strip `>` continuation prefixes before resolving paths.
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-bq-multiline-attr-'));
  mkdirSync(join(root, 'docs', 'screenshots'), { recursive: true });
  writeFileSync(join(root, 'README.md'), '# README\n');
  writeFileSync(join(root, 'docs', 'screenshots', 'catalog.png'), 'png');
  writeFileSync(join(root, 'docs', 'screenshots', 'api-docs.png'), 'png');

  const bqFixture = [
    '> <a href="',
    '> ../README.md',
    '> ">Install the release</a>',
    '',
    '10. > <a href="',
    '    > ../README.md',
    '    > ">Nested list quote</a>',
    '',
    '> <a href="',
    '> https://example.com/docs',
    '> ">External unchanged</a>',
    '',
    '> <img srcset="',
    '>   screenshots/catalog.png 1x,',
    '>   screenshots/api-docs.png 2x',
    '> ">',
  ].join('\n');
  const rewritten = rewriteRelativeLinks(bqFixture, {
    root,
    baseDir: 'docs',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'docs/release-notes.md',
  });
  assert.ok(
    rewritten.includes(
      '> <a\n> href="https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md">Install the release</a>',
    ),
  );
  assert.ok(
    rewritten.includes(
      '10. > <a\n    > href="https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md">Nested list quote</a>',
    ),
  );
  assert.ok(
    rewritten.includes('> <a href="\n> https://example.com/docs\n> ">External unchanged</a>'),
  );
  assert.ok(
    rewritten.includes(
      '> <img\n> srcset="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png 1x, https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/api-docs.png 2x">',
    ),
  );

  // 3. Importing `ci/release.mjs` from `node --input-type=module -e ... -- <tag1> <tag2>` must not throw ENOENT on argv[1].
  const evalResult = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import { compareReleaseTags } from "./ci/release.mjs"; const cmp = compareReleaseTags(process.argv[1], process.argv[2]); process.stdout.write(cmp !== null && cmp > 0 ? "true" : "false");',
      '--',
      'v2.0.0+hotfix.1',
      'v1.0.0',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(evalResult, 'true');
});

test('rewriteRelativeLinks pins link definitions on the opening line of a footnote and releaseNotesMatchesNexusTag rejects unmatched tilde/emphasis range prefixes', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-fn-inline-def-tilde-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'README.md'), '# README\n');

  // 1. Link definitions on the opening line of a footnote (single-line, multiline, and inside a blockquote).
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [the guide][guide], [multiline][ops], and [readme][readme].[^migration][^multi][^bq]',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '[^migration]: [guide]: docs/operations.md',
      '    Note body.',
      '',
      '[^multi]: [ops]:',
      '    docs/operations.md',
      '    [extra]: README.md',
      '',
      '> [^bq]: [readme]: README.md',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(
    resolved.body.includes(
      '[^migration]: [guide]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[^multi]: [ops]:\n    https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md\n    [extra]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[^bq]: [readme]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md',
    ),
  );

  // Direct rewriteRelativeLinks also pins blockquoted opening-line footnote defs in place.
  const directBq = rewriteRelativeLinks('> [^bq]: [readme]: README.md', {
    root,
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'CHANGELOG.md',
  });
  assert.equal(
    directBq,
    '> [^bq]: [readme]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md',
  );

  // 2. Unmatched tilde/emphasis range prefixes must NOT match as exact release tags.
  const makeTable = (cell) =>
    [
      '# Release notes',
      '',
      '## Supported combination',
      '',
      '| Component | Version |',
      '| --- | --- |',
      `| Ferrum Nexus | ${cell} |`,
    ].join('\n');

  assert.equal(releaseNotesMatchesNexusTag(makeTable('~v1.2.3'), 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(makeTable('~~v1.2.3'), 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(makeTable('~~~v1.2.3~~~'), 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(makeTable('*v1.2.3'), 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(makeTable('_v1.2.3'), 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(makeTable('**v1.2.3*'), 'v1.2.3'), false);
  assert.equal(releaseNotesMatchesNexusTag(makeTable('**v1.2.3**'), 'v1.2.3'), true);
  assert.equal(releaseNotesMatchesNexusTag(makeTable('*v1.2.3*'), 'v1.2.3'), true);
  assert.equal(releaseNotesMatchesNexusTag(makeTable('_v1.2.3_'), 'v1.2.3'), true);
  assert.equal(releaseNotesMatchesNexusTag(makeTable('`v1.2.3`'), 'v1.2.3'), true);
});

test('extractChangelogSection ignores ref-like lines directly above a GFM table and releaseNotesMatchesNexusTag ignores extra discarded columns in 1-column tables', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-table-ref-col-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'README.md'), '# README\n');
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting Started\n');

  // 1. A ref-like line directly above a GFM table (with no blank line) is prose in cmark-gfm;
  //    the later real definition must win and be exported with commit-pinned links.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [guide].',
      '',
      '[guide]: README.md',
      '| Component | Status |',
      '| --- | --- |',
      '| Nexus | Ready |',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '[guide]: docs/getting-started.md',
    ].join('\n'),
  );
  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(resolved.body.includes('[guide]: README.md\n| Component | Status |'));
  assert.ok(
    resolved.body.includes(
      '[guide]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md',
    ),
  );

  // Also verify 1-column table header `[guide]: README.md\n| --- |` is NOT treated as a ref def.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3] - 2026-12-05',
      '',
      'See [guide].',
      '',
      '[guide]: README.md',
      '| --- |',
      '',
      '## [1.2.2] - 2026-11-01',
      '',
      '[guide]: docs/getting-started.md',
    ].join('\n'),
  );
  const oneColResolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(oneColResolved.source, 'CHANGELOG.md');
  assert.ok(
    oneColResolved.body.includes(
      '[guide]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md',
    ),
  );

  // 2. A 1-column Supported combination table discards extra cells per GFM spec and must not authorize v1.1.0.
  const oneColumnTableNotes = [
    '# Ferrum Nexus v1.0.0',
    '',
    '## Supported combination',
    '',
    '| Component |',
    '| --- |',
    '| Ferrum Nexus | v1.1.0 |',
  ].join('\n');
  assert.equal(releaseNotesMatchesNexusTag(oneColumnTableNotes, 'v1.1.0'), false);
  assert.equal(releaseNotesMatchesNexusTag(oneColumnTableNotes, 'v1.0.0'), true);
});

test('extractChangelogSection preserves reference definitions whose labels contain escaped pipes inside GFM table cells', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-table-escaped-pipe-ref-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting Started\n');
  writeFileSync(join(root, 'README.md'), '# README\n');

  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3]',
      '',
      '| Step |',
      '| ---- |',
      '| [Install][ops\\|install] | [Ignored][discarded-col] |',
      '| [See [Install][ops\\|install]](README.md) |',
      '',
      '## [1.2.2]',
      '',
      'Older release.',
      '',
      '[ops|install]: docs/getting-started.md',
      '[discarded-col]: README.md',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(
    resolved.body.includes(
      '[ops|install]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md',
    ),
  );
  assert.ok(!resolved.body.includes('[discarded-col]:'));
  // Outer destination of nested table ref link must remain literal rather than becoming an autolinked URL.
  assert.ok(resolved.body.includes('| [See [Install][ops\\|install]](README.md) |'));
});

test('extractChangelogSection dedents 4-space paragraph continuations after dropped defs and rewriteRelativeLinks uses CommonMark tab stops in blockquotes', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-dropped-def-bq-tab-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting Started\n');
  writeFileSync(join(root, 'README.md'), '# README\n');

  // 1. Removing an unused ref def directly above a 4-space-indented paragraph must keep it a paragraph and pin links & refs.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3]',
      '',
      '[unused]: README.md',
      '    See [migration](docs/operations.md) and [guide].',
      '    Second continuation line.',
      '',
      '[kept]: README.md',
      '    Also see [kept] and [setup](docs/getting-started.md).',
      '',
      '## [1.2.2]',
      '',
      '[guide]: docs/operations.md',
    ].join('\n'),
  );
  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(!resolved.body.includes('[unused]:'));
  assert.ok(
    resolved.body.startsWith(
      'See [migration](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md) and [guide].\n    Second continuation line.',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[guide]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[kept]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md\n    Also see [kept] and [setup](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md).',
    ),
  );

  // 2. CommonMark §2.2 tab stops after `>` markers: `> \t` is 2 columns (paragraph), `> \t  ` and `> > \t` are 4 columns (code).
  const bqTabInput = [
    '> ',
    '> \t[ops](docs/operations.md)',
    '',
    '> \t [ops2](docs/operations.md)',
    '',
    '>  >\t[ops3](docs/operations.md)',
    '',
    '> \t  [code1](docs/operations.md)',
    '',
    '> > \t[code2](docs/operations.md)',
  ].join('\n');
  const rewritten = rewriteRelativeLinks(bqTabInput, {
    root,
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'CHANGELOG.md',
  });
  assert.ok(
    rewritten.includes(
      '> \t[ops](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)',
    ),
  );
  assert.ok(
    rewritten.includes(
      '> \t [ops2](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)',
    ),
  );
  assert.ok(
    rewritten.includes(
      '>  >\t[ops3](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)',
    ),
  );
  assert.ok(rewritten.includes('> \t  [code1](docs/operations.md)'));
  assert.ok(rewritten.includes('> > \t[code2](docs/operations.md)'));
});

test('GFM table cells keep double-backslash escaped pipes intact and invisible HTML-only changelog sections fall back to release-notes.md', () => {
  const commentEnd = ['-', '-', '>'].join('');
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-table-bs-pipe-invis-html-'));
  mkdirSync(join(root, 'docs', 'screenshots'), { recursive: true });
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting Started\n');
  writeFileSync(join(root, 'docs', 'example.md'), '# Example\n');
  writeFileSync(join(root, 'docs', 'screenshots', 'catalog.png'), 'png');

  // 1. `a\\|b` inside a GFM table cell stays inside one cell per cmark-gfm so subsequent cells keep refs & inline links.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3]',
      '',
      '| Example | Upgrade guide |',
      '| --- | --- |',
      '| a\\\\|b | [Guide][upgrade] |',
      '| Nexus | [Docs](docs/example.md?filter=a\\\\|b) |',
      '| Escaped | [Docs3](docs/example.md?filter=a\\\\\\|b) |',
      '',
      '## [1.2.2]',
      '',
      'Earlier release.',
      '',
      '[upgrade]: docs/getting-started.md',
    ].join('\n'),
  );
  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(
    resolved.body.includes(
      '[upgrade]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[Docs](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/example.md?filter=a%7Cb)',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[Docs3](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/example.md?filter=a%5C%7Cb)',
    ),
  );

  // 2. A changelog section containing only invisible anchor HTML and comments falls back to docs/release-notes.md.
  writeFileSync(
    join(root, 'docs', 'release-notes.md'),
    ['# Ferrum Nexus v1.2.3', '', 'Fallback release notes body.'].join('\n'),
  );
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3]',
      '',
      '<a id="v1.2.3"></a>',
      `<!-- placeholder ${commentEnd}`,
      '<div>',
      '  <a name="anchor"></a>',
      '</div>',
      '',
      '## [1.2.2]',
      '',
      'Earlier release.',
    ].join('\n'),
  );
  const fallback = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(fallback.source, 'docs/release-notes.md');
  assert.ok(fallback.body.includes('Fallback release notes body.'));

  // 3. An HTML-only section containing a rendered `<img>` IS visible and stays in CHANGELOG.md.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3]',
      '',
      '<img src="docs/screenshots/catalog.png" alt="Catalog">',
      '',
      '## [1.2.2]',
      '',
      'Earlier release.',
    ].join('\n'),
  );
  const imgSection = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(imgSection.source, 'CHANGELOG.md');
  assert.ok(
    imgSection.body.includes(
      '<img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png" alt="Catalog">',
    ),
  );
});

test('extractChangelogSection prepends winning footnotes when shadowed inside a container and rewriteRelativeLinks applies HTML5 numeric reference mappings to raw HTML attributes', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-shadow-fn-html5-num-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'price-€.png'), 'png');

  // 1. Winning footnote in an earlier section must be prepended ahead of a duplicate container footnote in the selected section.
  const changelog = [
    '## [1.2.4]',
    '',
    '[^note]: Original winning footnote text.',
    '',
    '## [1.2.3]',
    '',
    'See the note.[^note]',
    '',
    '> [^note]: Duplicate shadowed footnote inside blockquote.',
  ].join('\n');
  const extracted = extractChangelogSection(changelog, '1.2.3');
  assert.ok(extracted);
  assert.ok(
    extracted.indexOf('[^note]: Original winning footnote text.') !== -1 &&
      extracted.indexOf('[^note]: Original winning footnote text.') <
        extracted.indexOf('> [^note]: Duplicate shadowed footnote inside blockquote.'),
  );

  // 2. HTML5 numeric character references (`&#128;` -> `€`, `&#00000128;` -> `€`, `&#x99;` -> `™`) map via WHATWG Windows-1252 in raw HTML attrs, while Markdown links keep CommonMark §2.3 (`%C2%80`).
  const rewritten = rewriteRelativeLinks(
    [
      '<img src="docs/price-&#128;.png">',
      '<img srcset="docs/price-&#00000128;.png 1x, docs/price-&#x99;.png 2x">',
      '',
      '[Markdown](docs/price-&#128;.png)',
    ].join('\n'),
    {
      root,
      repo: 'ferrum-edge/ferrum-nexus',
      ref: 'abc123',
      sourceFile: 'CHANGELOG.md',
    },
  );
  assert.ok(
    rewritten.includes(
      '<img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/price-%E2%82%AC.png">',
    ),
  );
  assert.ok(
    rewritten.includes(
      '<img srcset="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/price-%E2%82%AC.png 1x, https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/price-%E2%84%A2.png 2x">',
    ),
  );
  assert.ok(
    rewritten.includes(
      '[Markdown](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/price-%C2%80.png)',
    ),
  );
});

test('rewriteRelativeLinks preserves entity-like query values with &amp; and extractChangelogSection matches formatted version headings', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-query-amp-fmt-heading-'));
  writeFileSync(join(root, 'README.md'), '# README\n');

  // 1. Query strings containing `&amp;copy;` must serialize as `&amp;copy;` (not `\&copy;`).
  const queryOut = rewriteRelativeLinks('[Original](README.md?value=R&amp;copy;#local)', {
    root,
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'CHANGELOG.md',
  });
  assert.equal(
    queryOut,
    '[Original](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md?value=R&amp;copy;#local)',
  );

  // 2. Formatted changelog headings (bold, linked bold, HTML entities, bold brackets) match their rendered version.
  for (const heading of [
    '## **1.2.3** - 2026-12-05',
    '## *v1.2.3* (2026-12-05)',
    '## [**1.2.3**](./docs/operations.md) - 2026-12-05',
    '## [1&#46;2&#46;3] - 2026-12-05',
    '## **[1.2.3]** - 2026-12-05',
  ]) {
    const md = `${heading}\n\n- Added support for Example API.\n\n## [1.2.2]\n\n- Older change.`;
    assert.equal(
      extractChangelogSection(md, '1.2.3'),
      '- Added support for Example API.',
      `Expected heading to match: ${heading}`,
    );
  }
});

test('extractChangelogSection prepends external footnotes that carry a winning link definition shadowed inside the section', () => {
  const changelog = [
    '## [1.2.4]',
    '',
    '[^note]: Footnote note.',
    '',
    '    [guide]: docs/correct.md',
    '',
    '[^inline]: [ops]: docs/correct-ops.md',
    '',
    '## [1.2.3]',
    '',
    'See [the guide][guide] and [operations][ops].[^note][^inline]',
    '',
    '- [guide]: docs/wrong.md',
    '- [ops]: docs/wrong-ops.md',
  ].join('\n');

  const extracted = extractChangelogSection(changelog, '1.2.3');
  assert.ok(extracted);
  assert.ok(
    extracted.indexOf('[guide]: docs/correct.md') !== -1 &&
      extracted.indexOf('[guide]: docs/correct.md') < extracted.indexOf('- [guide]: docs/wrong.md'),
  );
  assert.ok(
    extracted.indexOf('[ops]: docs/correct-ops.md') !== -1 &&
      extracted.indexOf('[ops]: docs/correct-ops.md') <
        extracted.indexOf('- [ops]: docs/wrong-ops.md'),
  );
});

test('rewriteRelativeLinks trims spaces inside angle-bracketed Markdown links and decodes semicolon-less HTML5 character references', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-angle-spaces-html5-semicolonless-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'docs', 'always©.png'), 'png');

  const input = [
    '[Upgrade guide](< docs/operations.md >)',
    '',
    '<a href="https&#58//example.org/docs">External decimal</a>',
    '<a href="https&#x3a//example.org/docs">External hex</a>',
    '<img src="docs/always&copy.png">',
    '<a href="docs/operations.md?x=1&copy=2">Attr equals not decoded</a>',
  ].join('\n');

  const rewritten = rewriteRelativeLinks(input, {
    root,
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'CHANGELOG.md',
  });
  assert.ok(
    rewritten.includes(
      '[Upgrade guide](<https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md>)',
    ),
  );
  assert.ok(rewritten.includes('<a href="https&#58//example.org/docs">External decimal</a>'));
  assert.ok(rewritten.includes('<a href="https&#x3a//example.org/docs">External hex</a>'));
  assert.ok(
    rewritten.includes(
      '<img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/always%C2%A9.png">',
    ),
  );
  assert.ok(
    rewritten.includes(
      '<a href="https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md?x=1&amp;copy=2">Attr equals not decoded</a>',
    ),
  );
});

test('verifyReleaseTag rejects stale package-lock.json versions and rewriteRelativeLinks preserves entity-decoded trailing spaces and NBSPs', (t) => {
  // 1. Stale root or workspace versions in package-lock.json must fail verification.
  const staleRootLock = makeFixture(t, { version: '1.0.1', lockfileVersion: '1.0.0' });
  const staleRootRes = verifyReleaseTag({ root: staleRootLock, tag: 'v1.0.1' });
  assert.equal(staleRootRes.ok, false);
  assert.ok(staleRootRes.errors.some((e) => e.includes('package-lock.json version')));

  const staleWsLock = makeFixture(t, {
    version: '1.0.1',
    lockfileWorkspaceVersions: { server: '1.0.0' },
  });
  const staleWsRes = verifyReleaseTag({ root: staleWsLock, tag: 'v1.0.1' });
  assert.equal(staleWsRes.ok, false);
  assert.ok(staleWsRes.errors.some((e) => e.includes('package-lock.json workspace')));

  const missingLock = makeFixture(t, { version: '1.0.1', omitLockfile: true });
  const missingLockRes = verifyReleaseTag({ root: missingLock, tag: 'v1.0.1' });
  assert.equal(missingLockRes.ok, false);
  assert.ok(missingLockRes.errors.some((e) => e.includes('Missing package-lock.json')));

  // 2. Entity-decoded trailing spaces (`&#32;`) and NBSPs (`&#160;`) are preserved in Markdown destinations.
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-entity-trailing-ws-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'docs', 'operations.md\u00a0'), '# Operations NBSP\n');

  const out = rewriteRelativeLinks(
    [
      '[Keep query](docs/operations.md?label=release&#32;)',
      '[Keep filename](docs/operations.md&#160;)',
      '[Keep angle](< docs/operations.md >)',
      '[Empty]()',
      '[Empty angle](<>)',
    ].join('\n'),
    {
      root,
      repo: 'ferrum-edge/ferrum-nexus',
      ref: 'abc123',
      sourceFile: 'CHANGELOG.md',
    },
  );
  assert.ok(
    out.includes(
      '[Keep query](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md?label=release%20)',
    ),
  );
  assert.ok(
    out.includes(
      '[Keep filename](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md%C2%A0)',
    ),
  );
  assert.ok(
    out.includes(
      '[Keep angle](<https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md>)',
    ),
  );
  assert.ok(
    out.includes('[Empty](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md)'),
  );
  assert.ok(
    out.includes(
      '[Empty angle](<https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md>)',
    ),
  );
});

test('verifyReleaseTag validates lockfile entries by resolved workspace path and rewriteRelativeLinks resolves cross-branch GitHub links', (t) => {
  // 1. A vendored file: dependency sharing a workspace package name at a different path must not block release verification.
  const dir = makeFixture(t, { version: '1.2.3' });
  const lockPath = join(dir, 'package-lock.json');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  lock.packages['vendor/shared'] = {
    name: '@ferrum-nexus/shared',
    version: '0.9.0',
  };
  writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  const res = verifyReleaseTag({ root: dir, tag: 'v1.2.3' });
  assert.equal(res.ok, true, `Expected valid vendored lockfile to pass: ${res.errors.join('; ')}`);

  // 2. Cross-branch and repo-scoped parent-traversal links resolve against the source file's GitHub URL.
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-cross-branch-links-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');

  const rootOut = rewriteRelativeLinks(
    [
      '[Main ops](/../main/docs/operations.md)',
      '![Main shot](/../main/docs/screenshots/catalog.png)',
      '[Issue](/../../issues/42)',
      '[Outside](../../../../other/repo)',
    ].join('\n'),
    {
      root,
      baseDir: '',
      repo: 'ferrum-edge/ferrum-nexus',
      ref: 'abc123',
      sourceFile: 'CHANGELOG.md',
    },
  );
  assert.ok(
    rootOut.includes(
      '[Main ops](https://github.com/ferrum-edge/ferrum-nexus/blob/main/docs/operations.md)',
    ),
  );
  assert.ok(
    rootOut.includes(
      '![Main shot](https://github.com/ferrum-edge/ferrum-nexus/raw/main/docs/screenshots/catalog.png)',
    ),
  );
  assert.ok(rootOut.includes('[Issue](https://github.com/ferrum-edge/ferrum-nexus/issues/42)'));
  assert.ok(rootOut.includes('[Outside](../../../../other/repo)'));

  const docsOut = rewriteRelativeLinks('[Main ops](../../main/docs/operations.md)', {
    root,
    baseDir: 'docs',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    sourceFile: 'docs/release-notes.md',
  });
  assert.equal(
    docsOut,
    '[Main ops](https://github.com/ferrum-edge/ferrum-nexus/blob/main/docs/operations.md)',
  );
});

test('verifyReleaseTag resolves symlinked workspaces by logical path and extractChangelogSection preserves lazy continuation nesting after dropped container defs', (t) => {
  // 1. Symlinked workspace (`alias -> actual`) matches its logical `alias` entry in package-lock.json.
  const dir = mkdtempSync(join(tmpdir(), 'nexus-release-symlink-ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'ferrum-nexus', version: '1.2.3', workspaces: ['alias'] }),
  );
  mkdirSync(join(dir, 'actual'), { recursive: true });
  writeFileSync(
    join(dir, 'actual', 'package.json'),
    JSON.stringify({ name: '@ferrum-nexus/alias', version: '1.2.3' }),
  );
  symlinkSync('actual', join(dir, 'alias'));
  writeFileSync(
    join(dir, 'package-lock.json'),
    JSON.stringify({
      name: 'ferrum-nexus',
      version: '1.2.3',
      lockfileVersion: 3,
      packages: {
        '': { name: 'ferrum-nexus', version: '1.2.3', workspaces: ['alias'] },
        alias: { name: '@ferrum-nexus/alias', version: '1.2.3' },
        'node_modules/@ferrum-nexus/alias': { resolved: 'alias', link: true },
      },
    }),
  );
  mkdirSync(join(dir, 'release'), { recursive: true });
  writeFileSync(join(dir, 'release', 'compatibility.env'), 'NEXUS_RELEASE_TAG=v1.2.3\n');
  const symRes = verifyReleaseTag({ root: dir, tag: 'v1.2.3' });
  assert.equal(
    symRes.ok,
    true,
    `Expected symlinked workspace to pass: ${symRes.errors.join('; ')}`,
  );

  // 2. Dropping an unused ref def inside a list item or blockquote keeps a following lazy continuation line inside the container.
  const listLazyMd = [
    '## [1.2.3]',
    '',
    '- Rolling upgrade',
    '',
    '  [ops]: docs/operations.md',
    'Restart each replica.',
    '',
    '> Quoted note',
    '>',
    '> [unused]: docs/operations.md',
    'Keep inside blockquote.',
  ].join('\n');
  const extracted = extractChangelogSection(listLazyMd, '1.2.3');
  assert.ok(extracted);
  assert.ok(!extracted.includes('[ops]:'));
  assert.ok(!extracted.includes('[unused]:'));
  assert.ok(extracted.includes('- Rolling upgrade\n\n  Restart each replica.'));
  assert.ok(extracted.includes('> Quoted note\n>\n> Keep inside blockquote.'));
});

test('extractChangelogSection keeps 4-space lazy blockquote continuations as quoted prose and verifyReleaseTag rejects null package-lock.json', (t) => {
  // 1. Blockquote opening with unused ref def followed by 4-space-indented lazy continuation keeps the link clickable and commit-pinned.
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-bq-4space-lazy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3]',
      '',
      '> [unused]: docs/old.md',
      '    See [upgrade](docs/operations.md).',
      '',
      '> Quoted intro',
      '    And [also upgrade](docs/operations.md).',
    ].join('\n'),
  );
  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(!resolved.body.includes('[unused]:'));
  assert.ok(
    resolved.body.includes(
      '> See [upgrade](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md).',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '    And [also upgrade](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md).',
    ),
  );

  // 2. A `package-lock.json` containing JSON `null` must fail verification.
  const nullLockDir = makeFixture(t, { version: '1.2.3' });
  writeFileSync(join(nullLockDir, 'package-lock.json'), 'null\n');
  const nullRes = verifyReleaseTag({ root: nullLockDir, tag: 'v1.2.3' });
  assert.equal(nullRes.ok, false);
  assert.ok(nullRes.errors.some((e) => e.includes('package-lock.json must contain a JSON object')));
});

test('extractChangelogSection preserves block separation across dropped blockquote defs, preserves nested-blockquote list prefixes, and strips leading UTF-8 BOMs', (t) => {
  const commentEnd = ['-', '-', '>'].join('');

  // 1. Dropping a top-level blockquote ref def between a list item and an indented code block keeps them separated.
  const listBqCodeMd = [
    '## [1.2.3]',
    '',
    '- Back up the database.',
    '',
    '> [unused]: docs/operations.md',
    '',
    '    npm run migrate',
  ].join('\n');
  const listBqCodeOut = extractChangelogSection(listBqCodeMd, '1.2.3');
  assert.ok(listBqCodeOut);
  assert.ok(!listBqCodeOut.includes('[unused]:'));
  assert.ok(
    listBqCodeOut.indexOf('- Back up the database.') <
      listBqCodeOut.indexOf(`<!-- ${commentEnd}`) &&
      listBqCodeOut.indexOf(`<!-- ${commentEnd}`) < listBqCodeOut.indexOf('    npm run migrate'),
  );

  // 2. Dropping a ref def inside a blockquote nested in a list preserves `  > ` prefix order on lazy continuations.
  const nestedListBqMd = [
    '## [1.2.3]',
    '',
    '- Upgrade:',
    '',
    '  > [unused]: README.md',
    '    See operations.',
  ].join('\n');
  const nestedListBqOut = extractChangelogSection(nestedListBqMd, '1.2.3');
  assert.ok(nestedListBqOut);
  assert.equal(nestedListBqOut, '- Upgrade:\n\n  > See operations.');

  // 3. Leading UTF-8 BOM (`\uFEFF`) on CHANGELOG.md or docs/release-notes.md must not suppress heading matching.
  const bomRoot = mkdtempSync(join(tmpdir(), 'nexus-release-bom-'));
  t.after(() => rmSync(bomRoot, { recursive: true, force: true }));
  mkdirSync(join(bomRoot, 'docs'), { recursive: true });
  writeFileSync(
    join(bomRoot, 'docs', 'release-notes.md'),
    '\uFEFF# Ferrum Nexus v1.2.3\n\nBack up the database before upgrading.\n',
  );
  const bomFallback = resolveReleaseNotes({ root: bomRoot, tag: 'v1.2.3' });
  assert.equal(bomFallback.source, 'docs/release-notes.md');
  assert.equal(bomFallback.body, '# Ferrum Nexus v1.2.3\n\nBack up the database before upgrading.');

  writeFileSync(
    join(bomRoot, 'CHANGELOG.md'),
    '\uFEFF## [1.2.3]\n\nBack up the database before upgrading.\n',
  );
  const bomChangelog = resolveReleaseNotes({ root: bomRoot, tag: 'v1.2.3' });
  assert.equal(bomChangelog.source, 'CHANGELOG.md');
  assert.equal(bomChangelog.body, 'Back up the database before upgrading.');
});

test('extractChangelogSection and rewriteRelativeLinks expand tabs against original column in containers', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-tabs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting Started\n');

  // 1. Exact repro: `  \t[upgrade]: ...` inside `- Database migration` (baseIndent=2, tab at col 2 -> 2 relative cols <= 3)
  // is shadowed by the earlier `[upgrade]: docs/operations.md`, so the winning definition must win over the duplicate.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '# Changelog',
      '',
      '[upgrade]: docs/operations.md',
      '',
      '## [2.0.0]',
      '',
      '- Database migration',
      '',
      '  \t[upgrade]: docs/getting-started.md',
      '',
      '- Read the [upgrade] guide before deploying.',
    ].join('\n'),
  );
  const shadowed = resolveReleaseNotes({
    root,
    tag: 'v2.0.0',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(shadowed.source, 'CHANGELOG.md');
  const winIdx = shadowed.body.indexOf(
    '[upgrade]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
  );
  assert.ok(winIdx !== -1, `Expected winning commit-pinned [upgrade] in:\n${shadowed.body}`);
  const dupIdx = shadowed.body.indexOf('docs/getting-started.md');
  assert.ok(
    dupIdx === -1 || winIdx < dupIdx,
    `Winning [upgrade] must precede any shadowed duplicate:\n${shadowed.body}`,
  );

  // 2. Standalone tab-indented ref defs in list/blockquote containers rewrite cleanly without
  // double-counting straddling tabs, while 4+ relative column lines stay untouched as indented code.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [2.0.0]',
      '',
      '- Migration items',
      '',
      '  \t[list-tab]: docs/operations.md',
      '',
      '\t[straddle-tab]: docs/getting-started.md',
      '',
      '  \t  [list-code]: docs/operations.md',
      '',
      '> Quote items',
      '>',
      '> \t[bq-space-tab]: docs/operations.md',
      '>',
      '>\t[bq-straddle]: docs/getting-started.md',
      '>',
      '>\t\t[bq-code]: docs/operations.md',
      '',
      'See [list-tab], [straddle-tab], [bq-space-tab], and [bq-straddle].',
    ].join('\n'),
  );
  const rewritten = resolveReleaseNotes({
    root,
    tag: 'v2.0.0',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(rewritten.source, 'CHANGELOG.md');
  assert.ok(
    rewritten.body.includes(
      '  \t[list-tab]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
    ),
  );
  assert.ok(
    rewritten.body.includes(
      '    [straddle-tab]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md',
    ),
  );
  assert.ok(!rewritten.body.includes('\t  [straddle-tab]:'));
  assert.ok(rewritten.body.includes('  \t  [list-code]: docs/operations.md'));
  assert.ok(
    rewritten.body.includes(
      '> \t[bq-space-tab]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
    ),
  );
  assert.ok(
    rewritten.body.includes(
      '>   [bq-straddle]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md',
    ),
  );
  assert.ok(rewritten.body.includes('>\t\t[bq-code]: docs/operations.md'));

  // 3. External tab-indented ref def exported from another section's list item expands its
  // leading tab against column 2 so emitting it at column 0 does not turn it into indented code.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [2.1.0]',
      '',
      '- Shared links',
      '',
      '  \t[ext-guide]: docs/operations.md',
      '',
      '## [2.0.0]',
      '',
      'Read the [ext-guide] before deploying.',
    ].join('\n'),
  );
  const exported = resolveReleaseNotes({
    root,
    tag: 'v2.0.0',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(exported.source, 'CHANGELOG.md');
  assert.ok(
    exported.body.includes(
      '  [ext-guide]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
    ),
  );
  assert.ok(!exported.body.includes('\t[ext-guide]:'));
});

test('resolveReleaseNotes and CLI bound oversized release notes to GitHub 125,000-char limit with a commit-pinned link', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-limit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');

  // 1. A ~46k-char changelog section full of relative links expands past 150,000 chars after rewriting.
  const entryLine = '- See [ops](docs/operations.md) for details.';
  const entries = Array.from({ length: 1600 }, () => entryLine);
  const changelog = ['## [2.0.0]', '', ...entries].join('\n');
  assert.ok(changelog.length < GITHUB_RELEASE_BODY_MAX_CHARS);
  writeFileSync(join(root, 'CHANGELOG.md'), changelog);

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v2.0.0',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'deadbeef1234567890',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.equal(resolved.truncated, true);
  assert.ok(resolved.body.length <= GITHUB_RELEASE_BODY_MAX_CHARS);
  assert.ok(
    resolved.body.includes(
      '[CHANGELOG.md](https://github.com/ferrum-edge/ferrum-nexus/blob/deadbeef1234567890/CHANGELOG.md)',
    ),
  );

  // 2. CLI writes output file strictly <= 125,000 chars and sets truncated=true in GITHUB_OUTPUT.
  const outFile = join(root, 'release-notes.md');
  const ghOutFile = join(root, 'github-output.txt');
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
      '--ref',
      'deadbeef1234567890',
      '--output',
      outFile,
      '--github-output',
      ghOutFile,
    ],
    { encoding: 'utf8' },
  );
  const writtenBody = readFileSync(outFile, 'utf8');
  assert.ok(writtenBody.length <= GITHUB_RELEASE_BODY_MAX_CHARS);
  const ghOut = readFileSync(ghOutFile, 'utf8');
  assert.match(ghOut, /^truncated=true$/m);

  // 3. Clean block closing for oversized fence/pre blocks and surrogate-safe single-line slicing.
  const fenced = ['```text', ...Array.from({ length: 40 }, () => 'x'.repeat(20)), '```'].join('\n');
  const boundedFence = boundReleaseNotesBody(fenced, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 320,
  });
  assert.equal(boundedFence.truncated, true);
  assert.ok(boundedFence.body.length <= 320);
  assert.ok(boundedFence.body.includes('\n```\n\n---'));

  const preBlock = ['<pre>', ...Array.from({ length: 40 }, () => 'y'.repeat(20)), '</pre>'].join(
    '\n',
  );
  const boundedPre = boundReleaseNotesBody(preBlock, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 320,
  });
  assert.equal(boundedPre.truncated, true);
  assert.ok(boundedPre.body.length <= 320);
  assert.ok(boundedPre.body.includes('\n</pre>\n\n---'));

  const emojiLine = '🚀'.repeat(200);
  const boundedEmoji = boundReleaseNotesBody(emojiLine, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 241,
  });
  assert.equal(boundedEmoji.truncated, true);
  assert.ok(boundedEmoji.body.length <= 241);
  // Ensure no lone UTF-16 high/low surrogate was produced by slicing.
  assert.equal(boundedEmoji.body.isWellFormed(), true);

  // 4. Oversized section starting with a fenced code block inside a list item must NOT emit
  // a column-0 closing fence (which would open a new top-level code block hiding the link).
  const listFenced = [
    '- ```text',
    ...Array.from({ length: 40 }, () => `  ${'a'.repeat(20)}`),
    '  ```',
  ].join('\n');
  const boundedListFence = boundReleaseNotesBody(listFenced, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 340,
  });
  assert.equal(boundedListFence.truncated, true);
  assert.ok(boundedListFence.body.length <= 340);
  assert.ok(!boundedListFence.body.includes('\n```\n\n---'));
  assert.ok(
    boundedListFence.body.includes(
      "\n\n---\n\n_Release notes truncated to fit GitHub's 125,000-character limit. See the full notes in [CHANGELOG.md](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md)._",
    ),
  );

  // 5. Oversized `<details>` block (single-line and multiline opening tag) closes `</details>`
  // before the truncation notice, and oversized single-line `<pre>...</pre>` closes `</pre>`.
  const detailsOnly = [
    '<details>',
    '<summary>Full migration log</summary>',
    '',
    ...Array.from({ length: 40 }, () => `- Entry ${'z'.repeat(20)}`),
    '</details>',
  ].join('\n');
  const boundedDetails = boundReleaseNotesBody(detailsOnly, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 360,
  });
  assert.equal(boundedDetails.truncated, true);
  assert.ok(boundedDetails.body.length <= 360);
  assert.ok(boundedDetails.body.includes('\n</details>\n\n---'));

  const multilineDetails = [
    '<details',
    '  open>',
    '<summary>Expanded migration log</summary>',
    '',
    ...Array.from({ length: 40 }, () => `- Item ${'m'.repeat(20)}`),
    '</details>',
  ].join('\n');
  const boundedMultiDetails = boundReleaseNotesBody(multilineDetails, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 380,
  });
  assert.equal(boundedMultiDetails.truncated, true);
  assert.ok(boundedMultiDetails.body.length <= 380);
  assert.ok(boundedMultiDetails.body.includes('\n</details>\n\n---'));

  const singleLinePre = `<pre>${'p'.repeat(1000)}</pre>`;
  const boundedSinglePre = boundReleaseNotesBody(singleLinePre, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 320,
  });
  assert.equal(boundedSinglePre.truncated, true);
  assert.ok(boundedSinglePre.body.length <= 320);
  assert.ok(boundedSinglePre.body.includes('…\n</pre>\n\n---'));

  const singleLineIncompleteTag = `<details title="${'t'.repeat(1000)}">body</details>`;
  const boundedIncompleteTag = boundReleaseNotesBody(singleLineIncompleteTag, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 320,
  });
  assert.equal(boundedIncompleteTag.truncated, true);
  assert.ok(boundedIncompleteTag.body.length <= 320);
  assert.ok(!boundedIncompleteTag.body.includes('<details'));
  assert.ok(
    boundedIncompleteTag.body.includes(
      '[CHANGELOG.md](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md)',
    ),
  );

  // 6. Truncating a section with appended link/footnote definitions preserves definitions
  // still referenced by the retained prefix while staying strictly within maxChars.
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting Started\n');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '[guide]: docs/operations.md',
      '[manual]: docs/getting-started.md',
      '',
      '[^upgrade]: Back up first and read [manual].',
      '',
      '## [2.0.0]',
      '',
      '- See [the migration guide][guide] and note [^upgrade].',
      ...Array.from({ length: 40 }, (_, idx) => `- Change item ${idx}: ${'q'.repeat(30)}`),
    ].join('\n'),
  );
  const boundedRefs = resolveReleaseNotes({
    root,
    tag: 'v2.0.0',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxBodyChars: 650,
  });
  assert.equal(boundedRefs.source, 'CHANGELOG.md');
  assert.equal(boundedRefs.truncated, true);
  assert.ok(boundedRefs.body.length <= 650);
  assert.ok(boundedRefs.body.includes('See [the migration guide][guide] and note [^upgrade].'));
  assert.ok(
    boundedRefs.body.includes(
      '[guide]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
    ),
  );
  assert.ok(boundedRefs.body.includes('[^upgrade]: Back up first and read [manual].'));
  assert.ok(
    boundedRefs.body.includes(
      '[manual]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md',
    ),
  );

  // 7. Oversized blockquoted HTML comments (multiline and single-line) preserve the blockquote
  // prefix on the closing comment delimiter so the open comment never swallows the notice.
  const commentEnd = ['-', '-', '>'].join('');
  const bqMultilineComment = [
    '> <!--',
    ...Array.from({ length: 40 }, () => `> ${'c'.repeat(20)}`),
    `> ${commentEnd}`,
  ].join('\n');
  const boundedBqComment = boundReleaseNotesBody(bqMultilineComment, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 340,
  });
  assert.equal(boundedBqComment.truncated, true);
  assert.ok(boundedBqComment.body.length <= 340);
  assert.ok(boundedBqComment.body.includes(`\n> ${commentEnd}\n\n---`));

  const bqSingleComment = `> <!-- ${'c'.repeat(1000)} ${commentEnd}`;
  const boundedBqSingle = boundReleaseNotesBody(bqSingleComment, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 340,
  });
  assert.equal(boundedBqSingle.truncated, true);
  assert.ok(boundedBqSingle.body.length <= 340);
  assert.ok(boundedBqSingle.body.includes(`…\n> ${commentEnd}\n\n---`));

  // 8. verifyReleaseTag rejects out-of-tree workspace declarations (`../outside`) both when
  // the sibling directory exists with a stale lock entry and when it is absent.
  const tree = mkdtempSync(join(tmpdir(), 'nexus-release-ext-ws-'));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  const checkout = join(tree, 'checkout');
  mkdirSync(join(checkout, 'release'), { recursive: true });
  mkdirSync(join(checkout, 'inside'), { recursive: true });
  mkdirSync(join(tree, 'outside'), { recursive: true });
  writeFileSync(join(checkout, 'release', 'compatibility.env'), 'NEXUS_RELEASE_TAG=v1.2.3\n');
  writeFileSync(
    join(checkout, 'package.json'),
    JSON.stringify({ name: 'root-pkg', version: '1.2.3', workspaces: ['inside', '../outside'] }),
  );
  writeFileSync(
    join(checkout, 'inside', 'package.json'),
    JSON.stringify({ name: 'inside', version: '1.2.3' }),
  );
  writeFileSync(
    join(tree, 'outside', 'package.json'),
    JSON.stringify({ name: 'outside', version: '1.2.3' }),
  );
  writeFileSync(
    join(checkout, 'package-lock.json'),
    JSON.stringify({
      name: 'root-pkg',
      version: '1.2.3',
      lockfileVersion: 3,
      packages: {
        '': { name: 'root-pkg', version: '1.2.3', workspaces: ['inside', '../outside'] },
        inside: { name: 'inside', version: '1.2.3' },
        '../outside': { name: 'outside', version: '1.2.2' },
      },
    }),
  );
  const extPresent = verifyReleaseTag({ root: checkout, tag: 'v1.2.3' });
  assert.equal(extPresent.ok, false);
  assert.ok(extPresent.errors.some((e) => e.includes('escapes the repository root')));

  rmSync(join(tree, 'outside'), { recursive: true, force: true });
  const extMissing = verifyReleaseTag({ root: checkout, tag: 'v1.2.3' });
  assert.equal(extMissing.ok, false);
  assert.ok(extMissing.errors.some((e) => e.includes('escapes the repository root')));

  // 9. verifyReleaseTag rejects in-tree symlink workspaces pointing outside the checkout (`alias -> ../outside`).
  if (process.platform !== 'win32') {
    const symTree = mkdtempSync(join(tmpdir(), 'nexus-release-ext-sym-'));
    t.after(() => rmSync(symTree, { recursive: true, force: true }));
    const symCheckout = join(symTree, 'checkout');
    mkdirSync(join(symCheckout, 'release'), { recursive: true });
    mkdirSync(join(symTree, 'outside'), { recursive: true });
    writeFileSync(join(symCheckout, 'release', 'compatibility.env'), 'NEXUS_RELEASE_TAG=v1.2.3\n');
    writeFileSync(
      join(symCheckout, 'package.json'),
      JSON.stringify({ name: 'root-pkg', version: '1.2.3', workspaces: ['alias'] }),
    );
    writeFileSync(
      join(symTree, 'outside', 'package.json'),
      JSON.stringify({ name: 'outside', version: '1.2.3' }),
    );
    symlinkSync(join('..', 'outside'), join(symCheckout, 'alias'));
    writeFileSync(
      join(symCheckout, 'package-lock.json'),
      JSON.stringify({
        name: 'root-pkg',
        version: '1.2.3',
        lockfileVersion: 3,
        packages: {
          '': { name: 'root-pkg', version: '1.2.3', workspaces: ['alias'] },
          alias: { name: 'outside', version: '1.2.3' },
        },
      }),
    );
    const extSymlink = verifyReleaseTag({ root: symCheckout, tag: 'v1.2.3' });
    assert.equal(extSymlink.ok, false);
    assert.ok(extSymlink.errors.some((e) => e.includes('points outside the repository root')));
  }

  // 10. Wrapped blockquote reference definitions with lazy unquoted continuations are preserved and rewritten.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '> [guide]:',
      'docs/operations.md',
      '',
      '## [1.2.3]',
      '',
      'Read the [upgrade guide][guide].',
      '',
      '## [1.2.2]',
      '',
      'Old.',
    ].join('\n'),
  );
  const wrappedBqRef = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(wrappedBqRef.source, 'CHANGELOG.md');
  assert.ok(wrappedBqRef.body.includes('Read the [upgrade guide][guide].'));
  assert.ok(
    wrappedBqRef.body.includes(
      '[guide]:\nhttps://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
    ),
  );

  // 11. verifyReleaseTag rejects an in-tree workspace whose package.json symlinks outside the checkout.
  if (process.platform !== 'win32') {
    const manTree = mkdtempSync(join(tmpdir(), 'nexus-release-ext-man-'));
    t.after(() => rmSync(manTree, { recursive: true, force: true }));
    const manCheckout = join(manTree, 'repo');
    mkdirSync(join(manCheckout, 'release'), { recursive: true });
    mkdirSync(join(manCheckout, 'shared'), { recursive: true });
    writeFileSync(join(manCheckout, 'release', 'compatibility.env'), 'NEXUS_RELEASE_TAG=v1.2.3\n');
    writeFileSync(
      join(manCheckout, 'package.json'),
      JSON.stringify({ name: 'root-pkg', version: '1.2.3', workspaces: ['shared'] }),
    );
    writeFileSync(
      join(manTree, 'external-package.json'),
      JSON.stringify({ name: 'shared', version: '1.2.3' }),
    );
    symlinkSync(
      join('..', '..', 'external-package.json'),
      join(manCheckout, 'shared', 'package.json'),
    );
    writeFileSync(
      join(manCheckout, 'package-lock.json'),
      JSON.stringify({
        name: 'root-pkg',
        version: '1.2.3',
        lockfileVersion: 3,
        packages: {
          '': { name: 'root-pkg', version: '1.2.3', workspaces: ['shared'] },
          shared: { name: 'shared', version: '1.2.3' },
        },
      }),
    );
    const extMan = verifyReleaseTag({ root: manCheckout, tag: 'v1.2.3' });
    assert.equal(extMan.ok, false);
    assert.ok(extMan.errors.some((e) => e.includes('points outside the repository root')));
  }

  // 12. Quoted footnote closed by a blank quote line leaves a subsequent 4-space-indented
  // `[local]: docs/operations.md` as literal code and does not promote it into a link definition.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3]',
      '',
      '> [^fn]: Quoted footnote.',
      '>',
      '>     [local]: docs/operations.md',
      '',
      'See [^fn] and [local].',
    ].join('\n'),
  );
  const quotedCodeFn = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(quotedCodeFn.source, 'CHANGELOG.md');
  assert.ok(quotedCodeFn.body.includes('>     [local]: docs/operations.md'));
  assert.ok(
    !quotedCodeFn.body.includes(
      'https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
    ),
  );

  // 13. Rewriting a multiline HTML `<img>` whose `src` was split across lines preserves the
  // multiline tag boundary so it does not turn into a CommonMark Type 7 HTML block swallowing
  // an immediately following Markdown link or heading.
  mkdirSync(join(root, 'docs', 'screenshots'), { recursive: true });
  writeFileSync(join(root, 'docs', 'screenshots', 'catalog.png'), 'png');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [1.2.3]',
      '',
      '<img src="docs/screenshots/',
      'catalog.png" alt="Catalog">',
      '[Migration guide](docs/operations.md)',
      '',
      '> <img src="docs/screenshots/',
      '> catalog.png" alt="Quoted">',
      '> [Migration guide](docs/operations.md)',
      '',
      '<img src="docs/screenshots/',
      'catalog.png" alt="Before heading">',
      '### Required migration',
      '',
      '[Migration guide](docs/operations.md)',
    ].join('\n'),
  );
  const multilineImg = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(multilineImg.source, 'CHANGELOG.md');
  assert.ok(
    multilineImg.body.includes(
      '<img\nsrc="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png" alt="Catalog">\n[Migration guide](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)',
    ),
  );
  assert.ok(
    multilineImg.body.includes(
      '> <img\n> src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png" alt="Quoted">\n> [Migration guide](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md)',
    ),
  );
  assert.ok(
    multilineImg.body.includes(
      '<img\nsrc="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png" alt="Before heading">\n### Required migration',
    ),
  );

  // 14. Truncation preserves original definition ordering between retained link definitions
  // and footnotes so a later footnote reusing the same label never shadows an earlier link def.
  const orderRoot = mkdtempSync(join(tmpdir(), 'nexus-release-trunc-order-'));
  t.after(() => rmSync(orderRoot, { recursive: true, force: true }));
  mkdirSync(join(orderRoot, 'docs'), { recursive: true });
  writeFileSync(join(orderRoot, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(orderRoot, 'docs', 'old-upgrade.md'), '# Old Upgrade\n');
  writeFileSync(
    join(orderRoot, 'docs', 'release-notes.md'),
    [
      '# Ferrum Nexus v1.2.3',
      '',
      'Read the [upgrade guide][ops].[^extra]',
      '',
      'x'.repeat(125_000),
      '',
      '[ops]: operations.md',
      '',
      '[^extra]: [ops]: old-upgrade.md',
      '    Historical context.',
    ].join('\n'),
  );
  const orderedTrunc = resolveReleaseNotes({
    root: orderRoot,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(orderedTrunc.source, 'docs/release-notes.md');
  assert.equal(orderedTrunc.truncated, true);
  assert.ok(orderedTrunc.body.length <= GITHUB_RELEASE_BODY_MAX_CHARS);
  const opsIdx = orderedTrunc.body.indexOf(
    '[ops]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
  );
  const extraIdx = orderedTrunc.body.indexOf(
    '[^extra]: [ops]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/old-upgrade.md',
  );
  assert.ok(opsIdx !== -1 && extraIdx !== -1 && opsIdx < extraIdx);

  // 15. Dropping an unused ref def directly above a standalone `<img>` prevents it from
  // starting a CommonMark Type 7 HTML block so following Markdown links still render as links.
  writeFileSync(join(root, 'README.md'), '# README\n');
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## 1.2.3',
      '',
      '[unused]: old.md',
      '<img src="docs/screenshots/catalog.png" alt="Screenshot">',
      '[Install](README.md)',
      '',
      '## 1.2.2',
      '',
      'Old',
    ].join('\n'),
  );
  const droppedAboveImg = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(droppedAboveImg.source, 'CHANGELOG.md');
  assert.ok(
    droppedAboveImg.body.includes(
      `<img src="https://github.com/ferrum-edge/ferrum-nexus/raw/abc123/docs/screenshots/catalog.png" alt="Screenshot"><!-- ${commentEnd}`,
    ),
  );
  assert.ok(
    droppedAboveImg.body.includes(
      '[Install](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md)',
    ),
  );

  // 16. Multiline HTML link attributes inside a list item strip list continuation indentation
  // before resolving repository-relative targets.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    ['## 1.2.3', '', '- <a href="READ', '  ME.md">Install</a>', '', '## 1.2.2', '', 'Old'].join(
      '\n',
    ),
  );
  const wrappedListHref = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(wrappedListHref.source, 'CHANGELOG.md');
  assert.ok(
    wrappedListHref.body.includes(
      '- <a\n  href="https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/README.md">Install</a>',
    ),
  );

  // 17. Oversized changelog with many reference-style bullets retains the opening summary and
  // the maximal prefix whose referenced definitions still fit within GitHub's 125,000-char cap.
  const manyRefCount = 1600;
  const manyRefChangelog = [
    '# Changelog',
    '',
    '## [2.0.0]',
    '',
    'Start with a backup.',
    '',
    ...Array.from(
      { length: manyRefCount },
      (_, idx) => `- New dependency constraint for the gateway [upgrade guidance][case-${idx}].`,
    ),
    '',
    ...Array.from(
      { length: manyRefCount },
      (_, idx) => `[case-${idx}]: docs/getting-started.md#changing-the-versions-${idx}`,
    ),
  ].join('\n');
  writeFileSync(join(root, 'CHANGELOG.md'), manyRefChangelog);
  const manyRefResolved = resolveReleaseNotes({
    root,
    tag: 'v2.0.0',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(manyRefResolved.source, 'CHANGELOG.md');
  assert.equal(manyRefResolved.truncated, true);
  assert.ok(manyRefResolved.body.length <= GITHUB_RELEASE_BODY_MAX_CHARS);
  assert.ok(manyRefResolved.body.length > 50_000);
  assert.ok(manyRefResolved.body.includes('Start with a backup.'));
  assert.ok(manyRefResolved.body.includes('[upgrade guidance][case-0]'));
  assert.ok(
    manyRefResolved.body.includes(
      '[case-0]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md#changing-the-versions-0',
    ),
  );

  // 18. A quoted empty footnote (`> [^auth]:`) followed immediately (without a blank line) by a
  // 4-space-indented body rewrites repository-relative links, while a blank quote line still
  // closes the footnote so a subsequent 4-space line stays indented code.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [2.0.0]',
      '',
      'See [^auth] and [^closed].',
      '',
      '> [^auth]:',
      '>     [upgrade guide](docs/getting-started.md)',
      '',
      '> [^closed]:',
      '>',
      '>     [code-only](docs/getting-started.md)',
    ].join('\n'),
  );
  const quotedEmptyFn = resolveReleaseNotes({
    root,
    tag: 'v2.0.0',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(quotedEmptyFn.source, 'CHANGELOG.md');
  assert.ok(
    quotedEmptyFn.body.includes(
      '>     [upgrade guide](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md)',
    ),
  );
  assert.ok(quotedEmptyFn.body.includes('>     [code-only](docs/getting-started.md)'));

  // 19. Truncation never splits a multiline footnote definition mid-block: if the footnote's
  // continuation paragraph would cross the cap, truncation cuts before the footnote and appends
  // the complete definition (shrinking earlier prose as needed).
  const fnCutoffBody = [
    'See [^migration] before upgrading.',
    '',
    ...Array.from({ length: 14 }, (_, idx) => `- Item ${idx}: ${'a'.repeat(30)}`),
    '',
    '[^migration]: Migration overview.',
    '',
    '    Back up the database first before running migrations.',
  ].join('\n');
  const boundedFnWhole = boundReleaseNotesBody(fnCutoffBody, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 700,
  });
  assert.equal(boundedFnWhole.truncated, true);
  assert.ok(boundedFnWhole.body.length <= 700);
  assert.ok(boundedFnWhole.body.includes('See [^migration] before upgrading.'));
  assert.ok(boundedFnWhole.body.includes('[^migration]: Migration overview.'));
  assert.ok(boundedFnWhole.body.includes('Back up the database first before running migrations.'));

  // 20. verifyReleaseTag succeeds even when invoked with inherited npm_config_call / npm_config_package
  // (as happens when launched through `npx -c`).
  const npxEnvDir = makeFixture(t, { version: '1.2.3' });
  const npxOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'verify-tag', '--root', npxEnvDir, '--tag', 'v1.2.3'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        npm_config_call: 'node ci/release.mjs verify-tag --tag v1.2.3',
        npm_config_package: 'some-launcher-pkg',
      },
    },
  );
  assert.match(npxOut, /Verified release tag v1\.2\.3/);

  // 21. Truncation never cuts a multiline blockquoted Markdown link in half and never slices
  // an oversized first-line multiline footnote definition.
  const bqLinkCutoff = [
    '> Intro summary.',
    '>',
    '> [Upgrade guide](',
    `> https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md?p=${'x'.repeat(300)})`,
  ].join('\n');
  const boundedBqLink = boundReleaseNotesBody(bqLinkCutoff, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 340,
  });
  assert.equal(boundedBqLink.truncated, true);
  assert.ok(boundedBqLink.body.length <= 340);
  assert.ok(boundedBqLink.body.includes('> Intro summary.'));
  assert.ok(!boundedBqLink.body.includes('[Upgrade guide]('));

  const oversizedFirstFn = [
    `[^huge]: ${'z'.repeat(600)}`,
    '',
    '    Second paragraph of the huge footnote.',
  ].join('\n');
  const boundedHugeFn = boundReleaseNotesBody(oversizedFirstFn, {
    source: 'CHANGELOG.md',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
    maxChars: 340,
  });
  assert.equal(boundedHugeFn.truncated, true);
  assert.ok(boundedHugeFn.body.length <= 340);
  assert.ok(!boundedHugeFn.body.includes('[^huge]:'));

  // 22. Empty self-links (`[Changelog]()`, `[Angle](<>)`, `[here]: <>`, `<a href="">`) rewrite
  // to the commit-pinned source file while empty image `src=""` remains untouched.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '## [2.0.0]',
      '',
      'See [Changelog](), [Angle](<>), [Ref][here], <a href="">Html</a>, and <img src="" alt="x">.',
      '',
      '[here]: <>',
    ].join('\n'),
  );
  const selfLinks = resolveReleaseNotes({
    root,
    tag: 'v2.0.0',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(selfLinks.source, 'CHANGELOG.md');
  assert.ok(
    selfLinks.body.includes(
      '[Changelog](https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md)',
    ),
  );
  assert.ok(
    selfLinks.body.includes(
      '[Angle](<https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md>)',
    ),
  );
  assert.ok(
    selfLinks.body.includes(
      '[here]: <https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md>',
    ),
  );
  assert.ok(
    selfLinks.body.includes(
      '<a href="https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/CHANGELOG.md">Html</a>',
    ),
  );
  assert.ok(selfLinks.body.includes('<img src="" alt="x">'));

  // 23. Truncation never splits a multiline inline code span across the 125,000-char cutoff
  // (which would turn literal `[options](docs/options.md)` inside backticks into a live link).
  const fillerLine = `- ${'A'.repeat(99)}\n`;
  const multilineCodeExample = `The template is \`[options](docs/options.md)\n${'wrapped continuation '.repeat(30)}\`.`;
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    `## [1.2.3]\n\n${fillerLine.repeat(1220)}\n${multilineCodeExample}\n`,
  );
  const codeSpanTrunc = resolveReleaseNotes({
    root,
    tag: 'v1.2.3',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(codeSpanTrunc.source, 'CHANGELOG.md');
  assert.equal(codeSpanTrunc.truncated, true);
  assert.ok(codeSpanTrunc.body.length <= GITHUB_RELEASE_BODY_MAX_CHARS);
  assert.ok(!codeSpanTrunc.body.includes('[options](docs/options.md)'));

  // 24. Bounding oversized generated release notes links to the commit history for the tag.
  const hugeGenerated = Array.from(
    { length: 2000 },
    (_, idx) => `* feat: change #${idx} ${'x'.repeat(60)}`,
  ).join('\n');
  const boundedGenerated = boundReleaseNotesBody(hugeGenerated, {
    source: 'generate-notes',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'v2.0.0',
    serverUrl: 'https://github.com',
  });
  assert.equal(boundedGenerated.truncated, true);
  assert.ok(boundedGenerated.body.length <= GITHUB_RELEASE_BODY_MAX_CHARS);
  assert.ok(
    boundedGenerated.body.includes(
      '[commit history](https://github.com/ferrum-edge/ferrum-nexus/commits/v2.0.0)',
    ),
  );
});

test('extractChangelogSection preserves lazy continuation lines and their links in container-nested footnotes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-release-fn-lazy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'operations.md'), '# Operations\n');
  writeFileSync(join(root, 'docs', 'getting-started.md'), '# Getting Started\n');

  // 1. Footnote under a list item, inline list-marker footnote, and blockquote footnote outside
  // the selected section preserve lazy continuation lines and resolve their link definitions.
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    [
      '[manual]: docs/operations.md',
      '[guide]: docs/getting-started.md',
      '',
      '## [1.1.0]',
      '',
      '- Migration notes',
      '',
      '  [^upgrade]: Run the migration script first.',
      'Read [manual].',
      '2. Verify [guide] afterwards.',
      '- Sibling bullet must NOT be pulled into [^upgrade].',
      '',
      '- [^inline-fn]: Inline list footnote.',
      '  Read [manual].',
      'Also review [guide].',
      '',
      '1. Ordered item',
      '',
      '   [^ordered-fn]: Ordered footnote line.',
      '2. Sibling ordered item must NOT be pulled into [^ordered-fn].',
      '',
      '> [^bq-fn]: Blockquote footnote.',
      'Read [manual].',
      '',
      '## [1.2.0]',
      '',
      'See [^upgrade], [^inline-fn], [^ordered-fn], and [^bq-fn].',
    ].join('\n'),
  );

  const resolved = resolveReleaseNotes({
    root,
    tag: 'v1.2.0',
    repo: 'ferrum-edge/ferrum-nexus',
    ref: 'abc123',
  });
  assert.equal(resolved.source, 'CHANGELOG.md');
  assert.ok(resolved.body.includes('[^upgrade]: Run the migration script first.\nRead [manual].'));
  assert.ok(resolved.body.includes('2. Verify [guide] afterwards.'));
  assert.ok(!resolved.body.includes('Sibling bullet must NOT be pulled'));
  assert.ok(
    resolved.body.includes(
      '[^inline-fn]: Inline list footnote.\nRead [manual].\nAlso review [guide].',
    ),
  );
  assert.ok(resolved.body.includes('[^ordered-fn]: Ordered footnote line.'));
  assert.ok(!resolved.body.includes('Sibling ordered item must NOT be pulled'));
  assert.ok(resolved.body.includes('[^bq-fn]: Blockquote footnote.\nRead [manual].'));
  assert.ok(
    resolved.body.includes(
      '[manual]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/operations.md',
    ),
  );
  assert.ok(
    resolved.body.includes(
      '[guide]: https://github.com/ferrum-edge/ferrum-nexus/blob/abc123/docs/getting-started.md',
    ),
  );
});
