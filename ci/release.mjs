#!/usr/bin/env node
// Release metadata validation and release-notes extraction for
// .github/workflows/release.yml.
//
// Subcommands:
//   verify-tag --tag <vX.Y.Z> [--root <dir>] [--github-output <path>]
//   notes      --tag <vX.Y.Z> [--root <dir>] [--output <path>] [--github-output <path>]
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_TAG =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const COMPATIBILITY_ENV_PATH = 'release/compatibility.env';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse a release tag of the form `v<major>.<minor>.<patch>[-<prerelease>]`.
 * Rejects build metadata (`+...`), leading zeros, whitespace, and non-`v` tags.
 */
export function parseReleaseTag(tag) {
  if (typeof tag !== 'string') {
    throw new Error('Release tag must be a string.');
  }
  const match = SEMVER_TAG.exec(tag);
  if (!match) {
    throw new Error(
      `Release tag "${tag}" must match v<major>.<minor>.<patch> (with optional -<prerelease>).`,
    );
  }
  return {
    tag,
    version: tag.slice(1),
    prerelease: Boolean(match[4]),
  };
}

function parseCompatibilityTag(source) {
  const matches = [];
  for (const rawLine of source.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^(?:export\s+)?NEXUS_RELEASE_TAG=(.*)$/.exec(trimmed);
    if (!match) continue;
    let value = match[1].trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    matches.push(value);
  }
  return matches;
}

/**
 * Verify that `tag` is a valid semver `v*` tag matching root `package.json`,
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

  const workspaces = Array.isArray(rootManifest.workspaces) ? rootManifest.workspaces : [];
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
    const declaredTags = parseCompatibilityTag(compatSource);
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

  return { ok: errors.length === 0, errors, parsed };
}

/**
 * Extract the markdown body for `version` from a Keep a Changelog file.
 * Ignores headings inside fenced code blocks, strips trailing unreferenced
 * link definitions (such as Keep a Changelog version comparison links), and
 * returns `null` if no non-empty section matches `version`.
 */
export function extractChangelogSection(markdown, version) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let capturing = false;
  const captured = [];

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const rest = fenceMatch[2];
      if (!inFence) {
        if (marker[0] === '~' || !rest.includes('`')) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
        }
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && rest.trim() === '') {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      if (capturing) captured.push(line);
      continue;
    }

    if (!inFence && /^##\s+/.test(line)) {
      if (capturing) break;
      const heading = line.replace(/^##\s+/, '').trim();
      const match = /^(?:\[v?([^\s\]]+)\]|v?([^\s(]+))(?:\s|$|\()/.exec(heading);
      const headingVersion = match ? (match[1] ?? match[2]) : null;
      if (headingVersion === version) {
        capturing = true;
        continue;
      }
    }

    if (capturing) {
      captured.push(line);
    }
  }

  if (!capturing) return null;

  // Trim trailing blank lines and trailing link reference definitions whose
  // labels are not referenced by the captured body (e.g. Keep a Changelog's
  // `[unreleased]: ...` / `[1.0.0]: ...` footer links for heading anchors).
  let end = captured.length;
  while (end > 0) {
    const line = captured[end - 1];
    if (line.trim() === '') {
      end -= 1;
      continue;
    }
    const refDef = /^ {0,3}\[([^\]]+)\]:\s+\S+/.exec(line);
    if (refDef) {
      const label = refDef[1];
      const prefix = captured.slice(0, end - 1).join('\n');
      const labelPattern = new RegExp(`\\[${escapeRegExp(label)}\\]`, 'i');
      if (!labelPattern.test(prefix)) {
        end -= 1;
        continue;
      }
    }
    break;
  }

  let start = 0;
  while (start < end && captured[start].trim() === '') {
    start += 1;
  }

  if (start >= end) return null;
  return captured.slice(start, end).join('\n');
}

/** Return true if `markdown` references `tag` as a standalone version token. */
export function releaseNotesMentionsTag(markdown, tag) {
  const pattern = new RegExp(
    `(?<![0-9A-Za-z._-])${escapeRegExp(tag)}(?![0-9A-Za-z_-]|\\.[0-9A-Za-z])`,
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

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const key = arg.slice(2);
    if (!['tag', 'root', 'output', 'github-output'].includes(key)) {
      throw new Error(`Unknown option: ${arg}`);
    }
    const value = argv[i + 1];
    if (value === undefined) {
      throw new Error(`Missing value for option: ${arg}`);
    }
    options[key] = value;
    i += 1;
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
