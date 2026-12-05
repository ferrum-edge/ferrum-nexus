#!/usr/bin/env node
// Release metadata validation and release-notes extraction for
// .github/workflows/release.yml.
//
// Subcommands:
//   verify-tag --tag <vX.Y.Z> [--root <dir>] [--github-output <path>]
//   notes      --tag <vX.Y.Z> [--root <dir>] [--output <path>] [--github-output <path>]
import {
  appendFileSync,
  existsSync,
  globSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// SemVer 2.0.0 §9: numeric prerelease identifiers must not include leading zeros.
const PRERELEASE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER_TAG = new RegExp(
  `^v(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?$`,
);

const COMPATIBILITY_ENV_PATH = 'release/compatibility.env';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeLabel(label) {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Parse a release tag of the form `v<major>.<minor>.<patch>[-<prerelease>]`.
 * Rejects build metadata (`+...`), leading zeros (including in numeric
 * prerelease identifiers per SemVer §9), whitespace, and non-`v` tags.
 */
export function parseReleaseTag(tag) {
  if (typeof tag !== 'string') {
    throw new Error('Release tag must be a string.');
  }
  const match = SEMVER_TAG.exec(tag);
  if (!match) {
    throw new Error(
      `Release tag "${tag}" must match SemVer v<major>.<minor>.<patch> (with optional -<prerelease>).`,
    );
  }
  return {
    tag,
    version: tag.slice(1),
    prerelease: Boolean(match[4]),
  };
}

/**
 * Parse `NEXUS_RELEASE_TAG` assignments from a Bash-sourced `.env` file.
 * Rejects whitespace immediately after `=` (which Bash treats as a command
 * invocation) and supports valid unquoted/single-quoted/double-quoted values
 * with optional trailing `# comment`.
 */
function parseCompatibilityTag(source) {
  const matches = [];
  const syntaxErrors = [];

  for (const [index, rawLine] of source.replace(/\r\n?/g, '\n').split('\n').entries()) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const assignMatch = /^(?:export[ \t]+)?NEXUS_RELEASE_TAG=(.*)$/.exec(trimmed);
    if (!assignMatch) continue;

    const rhs = assignMatch[1];
    let parsedValue = null;

    const singleQuoted = /^'([^']*)'(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);
    const doubleQuoted = /^"([^"\\`$]*)"(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);
    const unquoted = /^([^\s#'"\\`$]+)(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);

    if (singleQuoted) {
      parsedValue = singleQuoted[1];
    } else if (doubleQuoted) {
      parsedValue = doubleQuoted[1];
    } else if (unquoted) {
      parsedValue = unquoted[1];
    } else {
      syntaxErrors.push(
        `Invalid NEXUS_RELEASE_TAG assignment in ${COMPATIBILITY_ENV_PATH} at line ${index + 1}.`,
      );
      continue;
    }

    matches.push(parsedValue);
  }

  return { matches, syntaxErrors };
}

/**
 * Resolve workspace directories from package.json `workspaces` (array or
 * `{ packages: [...] }`, including glob and `!` negation entries).
 */
function resolveWorkspaceDirs(repoRoot, workspacesField) {
  if (workspacesField === undefined) {
    return { dirs: [], errors: [] };
  }

  let patterns;
  if (Array.isArray(workspacesField)) {
    patterns = workspacesField;
  } else if (
    workspacesField &&
    typeof workspacesField === 'object' &&
    Array.isArray(workspacesField.packages)
  ) {
    patterns = workspacesField.packages;
  } else {
    return {
      dirs: [],
      errors: ['package.json workspaces must be an array or { packages: [...] }.'],
    };
  }

  const errors = [];
  const selected = new Set();

  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string' || rawPattern.trim() === '') {
      errors.push(`Invalid workspace entry in package.json: ${String(rawPattern)}.`);
      continue;
    }
    const negated = rawPattern.startsWith('!');
    const pattern = (negated ? rawPattern.slice(1) : rawPattern).replace(/\/+$/, '');
    const isGlob = /[*?[\]{}]/.test(pattern);

    if (isGlob) {
      const matched = globSync(pattern, { cwd: repoRoot }).filter((rel) => {
        const full = join(repoRoot, rel);
        return existsSync(full) && statSync(full).isDirectory();
      });
      for (const rel of matched) {
        if (negated) selected.delete(rel);
        else selected.add(rel);
      }
    } else if (negated) {
      selected.delete(pattern);
    } else {
      selected.add(pattern);
    }
  }

  return { dirs: [...selected].sort(), errors };
}

/**
 * Verify that `tag` is a valid SemVer `v*` tag matching root `package.json`,
 * every workspace `package.json`, and `NEXUS_RELEASE_TAG` in
 * `release/compatibility.env`.
 */
export function verifyReleaseTag({ root = process.cwd(), tag }) {
  const repoRoot = resolve(root);
  const errors = [];
  let parsed = null;

  try {
    parsed = parseReleaseTag(tag);
  } catch (error) {
    return { ok: false, errors: [error.message], parsed: null };
  }

  const rootManifestPath = join(repoRoot, 'package.json');
  let rootManifest;
  try {
    rootManifest = JSON.parse(readFileSync(rootManifestPath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      errors: [`Unable to read package.json: ${error.message}`],
      parsed,
    };
  }

  if (typeof rootManifest.version !== 'string' || rootManifest.version !== parsed.version) {
    errors.push(
      `Tag ${tag} does not match root package.json version (${String(rootManifest.version)}).`,
    );
  }

  const { dirs: workspaces, errors: workspaceErrors } = resolveWorkspaceDirs(
    repoRoot,
    rootManifest.workspaces,
  );
  errors.push(...workspaceErrors);

  for (const workspace of workspaces) {
    const wsPath = join(repoRoot, workspace, 'package.json');
    let wsManifest;
    try {
      wsManifest = JSON.parse(readFileSync(wsPath, 'utf8'));
    } catch (error) {
      errors.push(`Unable to read ${workspace}/package.json: ${error.message}`);
      continue;
    }
    if (wsManifest.version !== parsed.version) {
      errors.push(
        `Tag ${tag} does not match ${workspace}/package.json version (${String(wsManifest.version)}).`,
      );
    }
  }

  const compatPath = join(repoRoot, COMPATIBILITY_ENV_PATH);
  if (!existsSync(compatPath)) {
    errors.push(`Missing ${COMPATIBILITY_ENV_PATH}.`);
  } else {
    const compatSource = readFileSync(compatPath, 'utf8');
    const { matches: declaredTags, syntaxErrors } = parseCompatibilityTag(compatSource);
    errors.push(...syntaxErrors);
    if (syntaxErrors.length === 0) {
      if (declaredTags.length === 0) {
        errors.push(`${COMPATIBILITY_ENV_PATH} does not define NEXUS_RELEASE_TAG.`);
      } else if (declaredTags.length > 1) {
        errors.push(`${COMPATIBILITY_ENV_PATH} defines NEXUS_RELEASE_TAG more than once.`);
      } else if (declaredTags[0] !== tag) {
        errors.push(
          `Tag ${tag} does not match NEXUS_RELEASE_TAG in ${COMPATIBILITY_ENV_PATH} (${declaredTags[0]}).`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors, parsed };
}

function updateFenceState(line, state) {
  const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!fenceMatch) return false;
  const marker = fenceMatch[1];
  const rest = fenceMatch[2];
  if (!state.inFence) {
    if (marker[0] === '~' || !rest.includes('`')) {
      state.inFence = true;
      state.char = marker[0];
      state.len = marker.length;
      return true;
    }
    return false;
  }
  if (marker[0] === state.char && marker.length >= state.len && rest.trim() === '') {
    state.inFence = false;
    state.char = '';
    state.len = 0;
    return true;
  }
  return false;
}

function stripInlineCodeSpans(text) {
  let result = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '`') {
      let tickCount = 1;
      while (i + tickCount < text.length && text[i + tickCount] === '`') {
        tickCount += 1;
      }
      const closer = '`'.repeat(tickCount);
      const closeIdx = text.indexOf(closer, i + tickCount);
      if (closeIdx !== -1) {
        i = closeIdx + tickCount;
        continue;
      }
      result += closer;
      i += tickCount;
      continue;
    }
    result += text[i];
    i += 1;
  }
  return result;
}

function collectReferencedLabels(lines) {
  const chunks = [];
  let current = [];
  const fence = { inFence: false, char: '', len: 0 };

  for (const line of lines) {
    const toggled = updateFenceState(line, fence);
    if (toggled || fence.inFence) {
      if (current.length > 0) {
        chunks.push(current.join('\n'));
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) {
    chunks.push(current.join('\n'));
  }

  const referenced = new Set();
  const refPattern = /(?:\[[^[\]]+\]\[([^[\]]+)\]|\[([^[\]]+)\]\[\]|\[([^[\]]+)\](?![([]))/g;
  for (const chunk of chunks) {
    const cleaned = stripInlineCodeSpans(chunk);
    for (const match of cleaned.matchAll(refPattern)) {
      const rawLabel = match[1] ?? match[2] ?? match[3];
      if (rawLabel) referenced.add(normalizeLabel(rawLabel));
    }
  }
  return referenced;
}

/**
 * Extract the markdown body for `version` from a Keep a Changelog file.
 * Supports CommonMark 0–3-space indented ATX headings, stops at the next
 * level-1 or level-2 heading outside fenced code blocks, preserves any link
 * reference definitions referenced by the extracted body (even if defined
 * outside the section), drops unreferenced definitions, and returns `null` if
 * no non-empty section matches `version`.
 */
export function extractChangelogSection(markdown, version) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');

  // Pass 1: collect all link reference definitions across the file (first wins per CommonMark).
  const allDefs = new Map();
  {
    const fence = { inFence: false, char: '', len: 0 };
    for (const line of lines) {
      const toggled = updateFenceState(line, fence);
      if (toggled || fence.inFence) continue;
      const refDef = /^ {0,3}\[([^\]]+)\]:[ \t]+(\S+.*)$/.exec(line);
      if (!refDef) continue;
      const key = normalizeLabel(refDef[1]);
      if (key && !allDefs.has(key)) {
        allDefs.set(key, line);
      }
    }
  }

  // Pass 2: capture the matching level-2 section.
  let capturing = false;
  const captured = [];
  {
    const fence = { inFence: false, char: '', len: 0 };
    for (const line of lines) {
      const toggled = updateFenceState(line, fence);
      if (toggled || fence.inFence) {
        if (capturing) captured.push(line);
        continue;
      }

      const headingMatch = /^ {0,3}(#{1,2})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
      if (headingMatch) {
        const level = headingMatch[1].length;
        if (capturing) break;
        if (level === 2) {
          const heading = (headingMatch[2] ?? '').trim();
          const match = /^(?:\[v?([^\s\]]+)\]|v?([^\s(]+))(?:\s|$|\()/.exec(heading);
          const headingVersion = match ? (match[1] ?? match[2]) : null;
          if (headingVersion === version) {
            capturing = true;
            continue;
          }
        }
      }

      if (capturing) {
        captured.push(line);
      }
    }
  }

  if (!capturing) return null;

  // Strip standalone link reference definitions from the body; referenced ones
  // (from anywhere in the changelog) are re-attached in document order below.
  const bodyLines = [];
  {
    const fence = { inFence: false, char: '', len: 0 };
    for (const line of captured) {
      const toggled = updateFenceState(line, fence);
      if (!toggled && !fence.inFence && /^ {0,3}\[([^\]]+)\]:[ \t]+(\S+.*)$/.test(line)) {
        continue;
      }
      bodyLines.push(line);
    }
  }

  let start = 0;
  let end = bodyLines.length;
  while (start < end && bodyLines[start].trim() === '') start += 1;
  while (end > start && bodyLines[end - 1].trim() === '') end -= 1;
  if (start >= end) return null;

  const trimmedBody = bodyLines.slice(start, end);
  const referencedLabels = collectReferencedLabels(trimmedBody);
  const neededDefs = [];
  for (const [key, defLine] of allDefs.entries()) {
    if (referencedLabels.has(key)) {
      neededDefs.push(defLine);
    }
  }

  if (neededDefs.length === 0) {
    return trimmedBody.join('\n');
  }
  return `${trimmedBody.join('\n')}\n\n${neededDefs.join('\n')}`;
}

/** Return true if `markdown` references `tag` as a standalone version token. */
export function releaseNotesMentionsTag(markdown, tag) {
  const pattern = new RegExp(
    `(?<![0-9A-Za-z._+-])${escapeRegExp(tag)}(?![0-9A-Za-z_+-]|\\.[0-9A-Za-z])`,
  );
  return pattern.test(markdown);
}

/**
 * Resolve release notes for `tag`:
 * 1. Matching section from `CHANGELOG.md`.
 * 2. `docs/release-notes.md`, when present, non-empty, and referencing `tag`.
 * 3. `generate-notes` fallback (handled by `gh release create --generate-notes`).
 */
export function resolveReleaseNotes({ root = process.cwd(), tag }) {
  const repoRoot = resolve(root);
  const { version } = parseReleaseTag(tag);

  const changelogPath = join(repoRoot, 'CHANGELOG.md');
  if (existsSync(changelogPath)) {
    const changelog = readFileSync(changelogPath, 'utf8');
    const section = extractChangelogSection(changelog, version);
    if (section) {
      return { source: 'CHANGELOG.md', body: section };
    }
  }

  const releaseNotesPath = join(repoRoot, 'docs', 'release-notes.md');
  if (existsSync(releaseNotesPath)) {
    const content = readFileSync(releaseNotesPath, 'utf8').replace(/\r\n?/g, '\n').trim();
    if (content && releaseNotesMentionsTag(content, tag)) {
      return { source: 'docs/release-notes.md', body: content };
    }
  }

  return { source: 'generate-notes', body: null };
}

const KNOWN_OPTIONS = new Set(['tag', 'root', 'output', 'github-output']);

export function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const eqIndex = arg.indexOf('=');
    let key;
    let value;
    if (eqIndex !== -1) {
      key = arg.slice(2, eqIndex);
      value = arg.slice(eqIndex + 1);
      if (!KNOWN_OPTIONS.has(key)) {
        throw new Error(`Unknown option: --${key}`);
      }
      if (value === '') {
        throw new Error(`Missing value for option: --${key}`);
      }
    } else {
      key = arg.slice(2);
      if (!KNOWN_OPTIONS.has(key)) {
        throw new Error(`Unknown option: ${arg}`);
      }
      value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new Error(`Missing value for option: --${key}`);
      }
      i += 1;
    }
    if (Object.hasOwn(options, key)) {
      throw new Error(`Duplicate option: --${key}`);
    }
    options[key] = value;
  }
  return options;
}

function writeGithubOutput(filePath, entries) {
  if (!filePath) return;
  const lines = Object.entries(entries).map(([key, value]) => {
    const stringValue = String(value);
    if (/[\r\n]/.test(key) || /[\r\n]/.test(stringValue)) {
      throw new Error(`Refusing to write multiline GITHUB_OUTPUT value for ${key}.`);
    }
    return `${key}=${stringValue}`;
  });
  appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command !== 'verify-tag' && command !== 'notes') {
    console.error(
      'usage: release.mjs <verify-tag|notes> --tag <vX.Y.Z> [--root <dir>] [--output <path>] [--github-output <path>]',
    );
    process.exit(2);
  }

  let options;
  try {
    options = parseCliArgs(rest);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(2);
  }

  if (!options.tag) {
    console.error('::error::--tag is required.');
    process.exit(2);
  }

  const root = options.root ?? process.cwd();

  if (command === 'verify-tag') {
    const result = verifyReleaseTag({ root, tag: options.tag });
    if (!result.ok) {
      for (const message of result.errors) {
        console.log(`::error::${message}`);
      }
      process.exit(1);
    }
    writeGithubOutput(options['github-output'], {
      tag: result.parsed.tag,
      version: result.parsed.version,
      prerelease: result.parsed.prerelease,
    });
    console.log(
      `Verified release tag ${result.parsed.tag} (version ${result.parsed.version}, prerelease=${result.parsed.prerelease}).`,
    );
    return;
  }

  let resolved;
  try {
    resolved = resolveReleaseNotes({ root, tag: options.tag });
  } catch (error) {
    console.log(`::error::${error.message}`);
    process.exit(1);
  }

  if (resolved.body !== null && options.output) {
    writeFileSync(options.output, `${resolved.body}\n`, 'utf8');
  }
  writeGithubOutput(options['github-output'], {
    source: resolved.source,
    'has-notes': resolved.body !== null,
  });
  console.log(`Resolved release notes for ${options.tag} from ${resolved.source}.`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
