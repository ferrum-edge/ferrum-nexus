#!/usr/bin/env node
// Release metadata validation and release-notes extraction for
// .github/workflows/release.yml.
//
// Subcommands:
//   verify-tag     --tag <vX.Y.Z> [--root <dir>] [--github-output <path>]
//   notes          --tag <vX.Y.Z> [--root <dir>] [--output <path>] [--github-output <path>]
//                  [--repo <owner/name> --ref <commit-or-tag>] [--server-url <url>]
//   is-latest      --tag <vX.Y.Z> [--current-latest <vA.B.C>]
//   highest-stable (reads newline-delimited tags on stdin)
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HTML5_LEGACY_NAMED_ENTITIES,
  HTML5_NAMED_ENTITIES,
  unicodeCaseFold,
} from './html5-entities.mjs';

// SemVer 2.0.0 §9 with lowercase prerelease identifiers (so tags remain unique
// under GitHub Actions' case-insensitive concurrency groups). Numeric
// prerelease identifiers must not include leading zeros.
const PRERELEASE_ID = '(?:0|[1-9]\\d*|\\d*[a-z-][0-9a-z-]*)';
const SEMVER_TAG = new RegExp(
  `^v(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?$`,
);

const COMPATIBILITY_ENV_PATH = 'release/compatibility.env';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeLabel(label) {
  // CommonMark §4.7 strips and collapses ASCII whitespace (`[ \t\r\n]+`) only
  // (keeping U+00A0 non-breaking spaces distinct from regular spaces) and
  // applies Unicode default case folding (CaseFolding.txt C+F).
  return unicodeCaseFold(label.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').replace(/[ \t\r\n]+/g, ' '));
}

function trimAsciiHorizontal(line) {
  return line.replace(/^[ \t]+|[ \t]+$/g, '');
}

function normalizeWorkspaceLiteral(relPath) {
  return relPath
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^(?:\/+|\.\/)+/, '')
    .replace(/\/+$/, '');
}

function joinRawPath(base, tail) {
  if (!tail) return base;
  if (base.endsWith(sep)) return `${base}${tail}`;
  return `${base}${sep}${tail}`;
}

/**
 * Canonicalize a path segment-by-segment (POSIX `realpath -m` semantics) so
 * symlinks (including nested symlinks whose targets contain `..`) are resolved
 * BEFORE collapsing `..`, dangling symlinks resolve to their real target, and
 * literal backslashes on POSIX are preserved as filename characters.
 */
function canonicalPath(filePath, depth = 0) {
  if (depth > 40) {
    throw new Error(`Too many levels of symbolic links resolving ${filePath}.`);
  }
  const splitPattern = sep === '\\' ? /[\\/]+/ : /\/+/;
  let current;
  let rest;
  if (isAbsolute(filePath)) {
    const parsed = parse(filePath);
    current = parsed.root;
    rest = filePath.slice(parsed.root.length);
  } else {
    current = realpathSync(process.cwd());
    rest = filePath;
  }

  const segments = rest.split(splitPattern).filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === '.') continue;
    if (segment === '..') {
      current = dirname(current);
      continue;
    }
    const candidate = join(current, segment);
    try {
      const lstat = lstatSync(candidate);
      if (lstat.isSymbolicLink()) {
        const target = readlinkSync(candidate);
        // Concatenate raw strings without path.join() so `..` inside `target`
        // is not lexically collapsed before resolving preceding symlinks.
        const resolvedTarget = isAbsolute(target) ? target : joinRawPath(current, target);
        const remaining = segments.slice(i + 1).join(sep);
        const nextPath = remaining ? joinRawPath(resolvedTarget, remaining) : resolvedTarget;
        return canonicalPath(nextPath, depth + 1);
      }
      current = candidate;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      current = candidate;
    }
  }
  return current;
}

function pathsAliasSameFile(pathA, pathB) {
  if (canonicalPath(pathA) === canonicalPath(pathB)) {
    return true;
  }
  if (existsSync(pathA) && existsSync(pathB)) {
    const statA = statSync(pathA);
    const statB = statSync(pathB);
    if (statA.dev === statB.dev && statA.ino === statB.ino) {
      return true;
    }
  }
  return false;
}

/**
 * Extract the version string from an entry of `npm pkg get version --workspaces --json`.
 * Supports both npm 10/11 (string value) and npm 12+ (`{ version: string }` object).
 */
export function extractWorkspaceVersion(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && typeof entry.version === 'string') {
    return entry.version;
  }
  return null;
}

/**
 * Parse a release tag of the form `v<major>.<minor>.<patch>[-<prerelease>]`.
 * Rejects build metadata (`+...`), uppercase characters, `.lock` suffix (disallowed
 * by `git check-ref-format`), leading zeros (including in numeric prerelease
 * identifiers per SemVer §9), whitespace, and non-`v` tags.
 */
export function parseReleaseTag(tag) {
  if (typeof tag !== 'string') {
    throw new Error('Release tag must be a string.');
  }
  const match = SEMVER_TAG.exec(tag);
  if (!match || tag.endsWith('.lock')) {
    throw new Error(
      `Release tag "${tag}" must match lowercase SemVer v<major>.<minor>.<patch> (with optional -<prerelease>, not ending in .lock).`,
    );
  }
  return {
    tag,
    version: tag.slice(1),
    prerelease: Boolean(match[4]),
  };
}

/**
 * Compare two SemVer `v*` tags per SemVer 2.0.0 §11. Returns -1, 0, or 1.
 */
export function compareReleaseTags(tagA, tagB) {
  const parseAnySemver = (raw) => {
    const m = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(
      raw,
    );
    if (!m) return null;
    return {
      core: [Number(m[1]), Number(m[2]), Number(m[3])],
      pre: m[4] ? m[4].split('.') : null,
    };
  };
  const a = parseAnySemver(tagA);
  const b = parseAnySemver(tagB);
  if (!a || !b) {
    throw new Error(`Cannot compare non-SemVer tags: "${tagA}" vs "${tagB}".`);
  }
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  const len = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    const idA = a.pre[i];
    const idB = b.pre[i];
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) return Number(idA) < Number(idB) ? -1 : 1;
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }
  if (a.pre.length !== b.pre.length) return a.pre.length < b.pre.length ? -1 : 1;
  return 0;
}

/**
 * Return true if publishing `tag` is strictly higher SemVer precedence than
 * `currentLatestTag` (or `currentLatestTag` is absent). Prereleases, older
 * stable releases, and SemVer precedence ties (including build-metadata ties
 * such as `v1.2.3` vs `v1.2.3+build.1`) return false.
 */
export function shouldMarkLatest(tag, currentLatestTag = null) {
  const parsed = parseReleaseTag(tag);
  if (parsed.prerelease) return false;
  if (!currentLatestTag) return true;
  try {
    return compareReleaseTags(tag, currentLatestTag) > 0;
  } catch {
    return true;
  }
}

/**
 * Return the highest stable (non-prerelease) SemVer `v*` tag from an iterable
 * of tag names, or `null` if none are valid stable SemVer tags.
 */
export function highestStableTag(tags) {
  let highest = null;
  for (const raw of tags) {
    const tag = typeof raw === 'string' ? raw.trim() : '';
    if (!tag) continue;
    if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+.*)?$/.test(tag)) continue;
    if (highest === null || compareReleaseTags(tag, highest) > 0) {
      highest = tag;
    }
  }
  return highest;
}

/**
 * Parse `NEXUS_RELEASE_TAG` assignments from a Bash-sourced flat `.env` file.
 * Uses ASCII-only whitespace handling (matching Bash, which preserves Unicode
 * whitespace like U+00A0), rejects CRLF, rejects non-assignment shell syntax
 * and shell metacharacters in unquoted values, and supports empty, unquoted,
 * single-quoted, and double-quoted values with optional trailing `# comment`.
 */
function parseCompatibilityTag(source) {
  const matches = [];
  const syntaxErrors = [];

  if (source.includes('\r')) {
    return {
      matches,
      syntaxErrors: [`${COMPATIBILITY_ENV_PATH} must use LF line endings (found CR).`],
    };
  }

  for (const [index, rawLine] of source.split('\n').entries()) {
    const trimmed = trimAsciiHorizontal(rawLine);
    if (!trimmed || trimmed.startsWith('#')) continue;

    const envLine = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
    if (!envLine) {
      syntaxErrors.push(
        `Unsupported non-assignment statement in ${COMPATIBILITY_ENV_PATH} at line ${index + 1}.`,
      );
      continue;
    }

    const [, key, rhs] = envLine;
    const emptyValue = /^(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);
    const singleQuoted = /^'([^']*)'(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);
    const doubleQuoted = /^"([^"\\`$]*)"(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);
    const unquoted = /^([A-Za-z0-9_./:@+=-]+)(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);

    if (!emptyValue && !singleQuoted && !doubleQuoted && !unquoted) {
      syntaxErrors.push(
        `Invalid ${key} assignment in ${COMPATIBILITY_ENV_PATH} at line ${index + 1}.`,
      );
      continue;
    }

    if (key === 'NEXUS_RELEASE_TAG') {
      matches.push(emptyValue ? '' : (singleQuoted ?? doubleQuoted ?? unquoted)[1]);
    }
  }

  return { matches, syntaxErrors };
}

/**
 * Return deduplicated positive (non-negated), non-glob workspace directory
 * literals declared in `patterns`.
 */
function collectLiteralWorkspaceCandidates(patterns) {
  const literals = new Set();
  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string' || rawPattern.trim() === '') continue;
    let bangs = 0;
    while (rawPattern[bangs] === '!') bangs += 1;
    if (bangs % 2 === 1) continue;
    const normalized = posix.normalize(normalizeWorkspaceLiteral(rawPattern.slice(bangs)));
    if (
      !normalized ||
      normalized === '.' ||
      normalized === '..' ||
      normalized.startsWith('../') ||
      normalized.startsWith('/')
    ) {
      continue;
    }
    const isGlob = /[*?[\]{}]|[@+*?!]\(/.test(normalized);
    if (!isGlob) {
      literals.add(normalized);
    }
  }
  return [...literals].sort();
}

/**
 * Query workspace versions using npm's public CLI (`npm pkg get version --workspaces --json`)
 * with workspace-filter env vars and external npm configs scrubbed, refusing any
 * project `.npmrc` that configures a singular `workspace` filter (while allowing
 * `workspaces=true`), and verifying via npm itself that every non-excluded
 * literal workspace has a `package.json`.
 */
function readWorkspaceVersions(repoRoot, rootManifest) {
  const workspacesField = rootManifest.workspaces;
  if (workspacesField === undefined) {
    return { versions: {}, errors: [] };
  }
  let patterns;
  if (Array.isArray(workspacesField)) {
    patterns = workspacesField;
  } else if (
    workspacesField !== null &&
    typeof workspacesField === 'object' &&
    Array.isArray(workspacesField.packages)
  ) {
    patterns = workspacesField.packages;
  } else {
    return {
      versions: {},
      errors: ['package.json workspaces must be an array or { packages: [...] }.'],
    };
  }

  const errors = [];
  const missingLiterals = collectLiteralWorkspaceCandidates(patterns).filter(
    (literalDir) => !existsSync(join(repoRoot, literalDir, 'package.json')),
  );

  const cleanEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // Strip all inherited npm_config_* variables (including npm_config_call /
    // npm_config_package set by `npx -c` and workspace/prefix filters) so the
    // isolated offline workspace probe is deterministic.
    if (/^npm_config_/i.test(key)) {
      continue;
    }
    cleanEnv[key] = value;
  }
  const emptyCfgDir = mkdtempSync(join(tmpdir(), 'nexus-npm-cfg-'));
  cleanEnv.npm_config_update_notifier = 'false';
  cleanEnv.npm_config_loglevel = 'error';
  cleanEnv.npm_config_userconfig = join(emptyCfgDir, 'user.npmrc');
  cleanEnv.npm_config_globalconfig = join(emptyCfgDir, 'global.npmrc');

  try {
    if (missingLiterals.length > 0) {
      // Delegate missing-literal evaluation to npm itself in an ephemeral probe dir
      // so leading-slash, globstar, extglob, and re-inclusion rules match npm exactly.
      const probeDir = mkdtempSync(join(tmpdir(), 'nexus-ws-probe-'));
      try {
        const probeRoot = resolve(probeDir);
        writeFileSync(
          join(probeDir, 'package.json'),
          JSON.stringify({
            name: 'nexus-ws-probe-root',
            private: true,
            workspaces: rootManifest.workspaces,
          }),
        );
        const nameToDir = new Map();
        for (const [idx, literalDir] of missingLiterals.entries()) {
          const targetDir = resolve(probeDir, literalDir);
          if (!targetDir.startsWith(`${probeRoot}${sep}`)) continue;
          const probeName = `@nexus-ws-probe/ws-${idx}`;
          nameToDir.set(probeName, literalDir);
          mkdirSync(targetDir, { recursive: true });
          writeFileSync(
            join(targetDir, 'package.json'),
            JSON.stringify({ name: probeName, version: '0.0.0' }),
          );
        }
        if (nameToDir.size > 0) {
          try {
            const probeRaw = execFileSync(
              'npm',
              ['pkg', 'get', 'version', '--workspaces', '--include-workspace-root=false', '--json'],
              {
                cwd: probeDir,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                env: cleanEnv,
              },
            );
            const probeParsed = JSON.parse(probeRaw);
            if (probeParsed && typeof probeParsed === 'object' && !Array.isArray(probeParsed)) {
              for (const [probeName, literalDir] of nameToDir.entries()) {
                if (Object.hasOwn(probeParsed, probeName)) {
                  errors.push(
                    `Declared workspace ${literalDir} is missing ${literalDir}/package.json.`,
                  );
                }
              }
            }
          } catch (probeError) {
            const probeStderr = probeError.stderr?.toString() ?? '';
            if (
              !probeStderr.includes('No workspaces found') &&
              !probeStderr.includes('ENOWORKSPACES')
            ) {
              const detail = probeStderr.trim() || probeError.message;
              errors.push(`Unable to validate missing literal workspaces via npm: ${detail}`);
            }
          }
        }
      } finally {
        rmSync(probeDir, { recursive: true, force: true });
      }
    }
    if (existsSync(join(repoRoot, '.npmrc'))) {
      try {
        // `--workspaces=false` overrides `workspaces=true` cleanly, while npm
        // still rejects any singular `workspace=...` filter configured in .npmrc.
        execFileSync('npm', ['config', 'get', 'loglevel', '--workspaces=false'], {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: cleanEnv,
        });
      } catch (configError) {
        const stderr = configError.stderr?.toString() ?? '';
        if (stderr.includes('--workspace') || stderr.includes('ENOWORKSPACES')) {
          errors.push(
            'Project .npmrc configures a workspace filter that could exclude workspaces from release verification.',
          );
          return { versions: {}, errors };
        }
      }
    }

    const raw = execFileSync(
      'npm',
      ['pkg', 'get', 'version', '--workspaces', '--include-workspace-root=false', '--json'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cleanEnv,
      },
    );
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push('Unexpected output from npm pkg get version --workspaces --json.');
      return { versions: {}, locations: [], errors };
    }
    const locations = [];
    if (Object.keys(parsed).length > 0) {
      const rawDirs = execFileSync(
        'npm',
        [
          'exec',
          '--workspaces',
          '--include-workspace-root=false',
          '--offline',
          '--',
          process.execPath,
          '-e',
          'const path = require("node:path"); process.stdout.write(JSON.stringify(process.env.npm_package_json ? path.relative(process.env.INIT_CWD || process.cwd(), path.dirname(process.env.npm_package_json)) : process.cwd()) + "\\n")',
        ],
        {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: cleanEnv,
        },
      );
      const realRoot = realpathSync(repoRoot);
      for (const line of rawDirs.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const wsPath = JSON.parse(trimmed);
        const relLoc = (isAbsolute(wsPath) ? relative(realRoot, realpathSync(wsPath)) : wsPath)
          .split(sep)
          .join('/');
        if (!relLoc || relLoc === '..' || relLoc.startsWith('../')) {
          errors.push(`Resolved workspace path "${relLoc || wsPath}" escapes the repository root.`);
          continue;
        }
        const absWsDir = resolve(repoRoot, wsPath);
        let realLoc;
        let realManifest;
        try {
          realLoc = relative(realRoot, realpathSync(absWsDir)).split(sep).join('/');
          realManifest = relative(realRoot, realpathSync(join(absWsDir, 'package.json')))
            .split(sep)
            .join('/');
        } catch (err) {
          errors.push(`Unable to resolve workspace path "${relLoc}": ${err.message}`);
          continue;
        }
        if (!realLoc || realLoc === '..' || realLoc.startsWith('../')) {
          errors.push(
            `Resolved workspace "${relLoc}" points outside the repository root (${realLoc || wsPath}).`,
          );
          continue;
        }
        if (!realManifest || realManifest === '..' || realManifest.startsWith('../')) {
          errors.push(
            `Workspace manifest "${relLoc}/package.json" points outside the repository root (${realManifest}).`,
          );
          continue;
        }
        locations.push(relLoc);
      }
      if (locations.length !== Object.keys(parsed).length) {
        errors.push(
          `Expected ${Object.keys(parsed).length} in-tree workspace locations for package-lock.json verification, found ${locations.length}.`,
        );
      }
    }
    return { versions: parsed, locations, errors };
  } catch (error) {
    const detail = error.stderr?.toString().trim() || error.message;
    errors.push(`Unable to query npm workspace versions: ${detail}`);
    return { versions: {}, locations: [], errors };
  } finally {
    rmSync(emptyCfgDir, { recursive: true, force: true });
  }
}

/**
 * Verify that `tag` is a valid lowercase SemVer `v*` tag matching root
 * `package.json`, `package-lock.json` (root and every workspace entry), every
 * npm workspace `package.json`, and `NEXUS_RELEASE_TAG` in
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

  const realRoot = realpathSync(repoRoot);
  function checkInTreeFile(absPath, label) {
    try {
      const rel = relative(realRoot, realpathSync(absPath)).split(sep).join('/');
      if (!rel || rel === '..' || rel.startsWith('../')) {
        errors.push(`${label} points outside the repository root (${rel}).`);
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  const rootManifestPath = join(repoRoot, 'package.json');
  checkInTreeFile(rootManifestPath, 'package.json');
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

  const declaredWorkspacePatterns = Array.isArray(rootManifest.workspaces)
    ? rootManifest.workspaces
    : rootManifest.workspaces && Array.isArray(rootManifest.workspaces.packages)
      ? rootManifest.workspaces.packages
      : [];
  for (const entry of declaredWorkspacePatterns) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.startsWith('!')) continue;
    // npm treats leading slashes in workspace patterns as repository-relative.
    const normalized = trimmed.replace(/\\/g, '/').replace(/^\/+/, '');
    const resolvedRel = relative(repoRoot, resolve(repoRoot, normalized)).split(sep).join('/');
    if (/^[A-Za-z]:/.test(normalized) || resolvedRel === '..' || resolvedRel.startsWith('../')) {
      errors.push(`Workspace declaration "${entry}" escapes the repository root.`);
    }
  }

  const {
    versions: workspaceVersions,
    locations: workspaceLocations = [],
    errors: workspaceErrors,
  } = readWorkspaceVersions(repoRoot, rootManifest);
  errors.push(...workspaceErrors);

  for (const [workspaceName, rawEntry] of Object.entries(workspaceVersions).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const version = extractWorkspaceVersion(rawEntry);
    if (version !== parsed.version) {
      errors.push(
        `Tag ${tag} does not match workspace ${workspaceName} version (${version ?? 'missing'}).`,
      );
    }
  }

  const lockfilePath = join(repoRoot, 'package-lock.json');
  if (!existsSync(lockfilePath)) {
    errors.push('Missing package-lock.json.');
  } else {
    checkInTreeFile(lockfilePath, 'package-lock.json');
    let lockfile;
    let lockfileParsed = false;
    try {
      lockfile = JSON.parse(readFileSync(lockfilePath, 'utf8'));
      lockfileParsed = true;
    } catch (error) {
      errors.push(`Unable to read package-lock.json: ${error.message}`);
    }
    if (lockfileParsed && lockfile && typeof lockfile === 'object' && !Array.isArray(lockfile)) {
      if (typeof lockfile.version !== 'string' || lockfile.version !== parsed.version) {
        errors.push(
          `Tag ${tag} does not match package-lock.json version (${String(lockfile.version)}).`,
        );
      }
      const lockPackages =
        lockfile.packages &&
        typeof lockfile.packages === 'object' &&
        !Array.isArray(lockfile.packages)
          ? lockfile.packages
          : null;
      if (!lockPackages) {
        errors.push('package-lock.json is missing packages metadata.');
      } else {
        const rootLockEntry = lockPackages[''];
        if (
          !rootLockEntry ||
          typeof rootLockEntry !== 'object' ||
          rootLockEntry.version !== parsed.version
        ) {
          errors.push(
            `Tag ${tag} does not match package-lock.json root package version (${String(rootLockEntry?.version)}).`,
          );
        }
        const sortedLocations = [...new Set(workspaceLocations)].sort((a, b) => a.localeCompare(b));
        for (const wsLoc of sortedLocations) {
          const entry = Object.prototype.hasOwnProperty.call(lockPackages, wsLoc)
            ? lockPackages[wsLoc]
            : null;
          if (!entry || typeof entry !== 'object' || entry.link) {
            errors.push(`package-lock.json is missing workspace entry for ${wsLoc}.`);
            continue;
          }
          if (entry.version !== parsed.version) {
            const label =
              typeof entry.name === 'string' && entry.name ? `${entry.name} (${wsLoc})` : wsLoc;
            errors.push(
              `Tag ${tag} does not match package-lock.json workspace ${label} version (${String(entry.version)}).`,
            );
          }
        }
      }
    } else if (lockfileParsed) {
      errors.push('package-lock.json must contain a JSON object.');
    }
  }

  const compatPath = join(repoRoot, COMPATIBILITY_ENV_PATH);
  if (!existsSync(compatPath)) {
    errors.push(`Missing ${COMPATIBILITY_ENV_PATH}.`);
  } else {
    checkInTreeFile(compatPath, COMPATIBILITY_ENV_PATH);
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

/**
 * Per CommonMark §6.1, a code span opened by `tickCount` backticks is closed
 * only by a run of EXACTLY `tickCount` backticks (not a prefix of a longer run).
 */
function findClosingCodeSpan(text, startIdx, tickCount) {
  let i = startIdx;
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 1;
      while (i + run < text.length && text[i + run] === '`') run += 1;
      if (run === tickCount) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Parse a CommonMark §6.3 link destination at the start of `text` (after optional
 * leading spaces/tabs). Supports both `<...>` angle-bracketed destinations and
 * plain destinations (including escaped or unescaped `<`/`>` after the first
 * character and balanced parentheses). Returns `{ leadingWs, dest, rest }` or `null`.
 */
function parseRefDefDestination(text) {
  let j = 0;
  while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j += 1;
  const destStart = j;
  if (j >= text.length) return null;

  if (text[j] === '<') {
    j += 1;
    while (j < text.length && text[j] !== '>') {
      if (text[j] === '<' || text[j] === '\r' || text[j] === '\n') return null;
      if (text[j] === '\\' && j + 1 < text.length) {
        j += 2;
        continue;
      }
      j += 1;
    }
    if (j >= text.length || text[j] !== '>') return null;
    j += 1;
  } else {
    let parenDepth = 0;
    while (j < text.length) {
      const code = text.charCodeAt(j);
      if (code <= 0x20 || code === 0x7f) break;
      if (text[j] === '\\' && j + 1 < text.length) {
        j += 2;
        continue;
      }
      if (text[j] === '(') {
        parenDepth += 1;
      } else if (text[j] === ')') {
        if (parenDepth === 0) return null;
        parenDepth -= 1;
      }
      j += 1;
    }
    if (j === destStart || parenDepth !== 0) return null;
  }

  return {
    leadingWs: text.slice(0, destStart),
    dest: text.slice(destStart, j),
    rest: text.slice(j),
  };
}

function parseSingleLineRefDefTail(line, startIdx) {
  const parsed = parseRefDefDestination(line.slice(startIdx));
  if (!parsed) return -1;
  let j = startIdx + parsed.leadingWs.length + parsed.dest.length;

  const wsStart = j;
  while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
  if (j === line.length) return j;
  if (j === wsStart) return -1;

  const opener = line[j];
  if (opener !== '"' && opener !== "'" && opener !== '(') return -1;
  const closer = opener === '(' ? ')' : opener;
  j += 1;
  while (j < line.length && line[j] !== closer) {
    if (line[j] === '\\' && j + 1 < line.length) {
      j += 2;
      continue;
    }
    if (opener === '(' && line[j] === '(') return -1;
    j += 1;
  }
  if (j >= line.length || line[j] !== closer) return -1;
  j += 1;
  while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
  return j === line.length ? j : -1;
}

/**
 * Scan a prose line for HTML comments (`<!-- ... -->`) while skipping inline
 * code spans (`` `...` ``), autolinks, inline link destinations/titles, and
 * single-line reference definition titles, updating `state.inComment` and
 * `state.codeSpanTicks`.
 */
function scanLineHtmlComments(
  line,
  state,
  canCloseCodeSpanOnLaterLine = null,
  findLinkTail = null,
  lineIndex = -1,
  findRefDefTitleEnd = null,
  { type2CommentCol = -1, canCloseCommentInParagraph = null } = {},
) {
  const startedInside = state.inComment;
  let visible = '';
  let unclosedCommentIdx = -1;
  let i = 0;

  if (state.skipUntilLine !== -1 && lineIndex !== -1) {
    if (lineIndex < state.skipUntilLine) {
      return {
        kind: 'prose',
        visibleText: line,
        startedInsideComment: false,
        unclosedCommentIdx: -1,
      };
    }
    if (lineIndex === state.skipUntilLine) {
      visible = line.slice(0, state.skipUntilCol);
      i = state.skipUntilCol;
    }
    state.skipUntilLine = -1;
    state.skipUntilCol = 0;
  }

  while (i < line.length) {
    if (state.inComment) {
      const closeIdx = line.indexOf('-->', i);
      if (closeIdx === -1) {
        return {
          kind: 'comment',
          visibleText: visible,
          startedInsideComment: startedInside,
          unclosedCommentIdx,
        };
      }
      state.inComment = false;
      unclosedCommentIdx = -1;
      i = closeIdx + 3;
      continue;
    }

    if (state.codeSpanTicks > 0) {
      const closeIdx = findClosingCodeSpan(line, i, state.codeSpanTicks);
      if (closeIdx === -1) {
        visible += line.slice(i);
        break;
      }
      visible += line.slice(i, closeIdx + state.codeSpanTicks);
      i = closeIdx + state.codeSpanTicks;
      state.codeSpanTicks = 0;
      continue;
    }

    if (
      line[i] === '\\' &&
      i + 1 < line.length &&
      /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(line[i + 1])
    ) {
      visible += line.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (line[i] === '`') {
      let ticks = 1;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(line, i + ticks, ticks);
      if (closeIdx !== -1) {
        visible += line.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      if (canCloseCodeSpanOnLaterLine && canCloseCodeSpanOnLaterLine(ticks)) {
        visible += line.slice(i);
        state.codeSpanTicks = ticks;
        break;
      }
      visible += '`'.repeat(ticks);
      i += ticks;
      continue;
    }

    if (line[i] === ']' && line[i + 1] === '(') {
      const tail = parseInlineLinkTail(line, i + 1);
      if (tail) {
        visible += line.slice(i, tail.closeIdx + 1);
        i = tail.closeIdx + 1;
        continue;
      }
      if (findLinkTail) {
        const multilineTail = findLinkTail(i + 1);
        if (multilineTail && multilineTail.endLineIdx > lineIndex) {
          state.skipUntilLine = multilineTail.endLineIdx;
          state.skipUntilCol = multilineTail.endCol;
          visible += line.slice(i);
          break;
        }
      }
    }

    if (line[i] === ']' && line[i + 1] === ':' && /^ {0,3}(?:> ?)*\[/.test(line.slice(0, i + 1))) {
      const refEnd = parseSingleLineRefDefTail(line, i + 2);
      if (refEnd !== -1) {
        visible += line.slice(i, refEnd);
        i = refEnd;
        continue;
      }
      if (findRefDefTitleEnd) {
        const multilineRefEnd = findRefDefTitleEnd(i + 2);
        if (multilineRefEnd && multilineRefEnd.endLineIdx > lineIndex) {
          state.skipUntilLine = multilineRefEnd.endLineIdx;
          state.skipUntilCol = multilineRefEnd.endCol;
          visible += line.slice(i);
          break;
        }
      }
    }

    if (line[i] === '<' && !line.startsWith('<!--', i)) {
      const autolinkEnd = findAutolinkEnd(line, i);
      if (autolinkEnd !== -1) {
        visible += line.slice(i, autolinkEnd + 1);
        i = autolinkEnd + 1;
        continue;
      }
      const htmlTagEnd = findInlineHtmlTagEnd(line, i);
      if (htmlTagEnd !== -1) {
        visible += line.slice(i, htmlTagEnd + 1);
        i = htmlTagEnd + 1;
        continue;
      }
    }

    if (line.startsWith('<!--', i)) {
      const closesOnThisLine = line.indexOf('-->', i + 4) !== -1;
      const startsType2Block = type2CommentCol !== -1 && i === type2CommentCol;
      if (
        closesOnThisLine ||
        startsType2Block ||
        (canCloseCommentInParagraph && canCloseCommentInParagraph())
      ) {
        state.inComment = true;
        unclosedCommentIdx = i;
        i += 4;
        continue;
      }
      // CommonMark §6.6: an unclosed mid-paragraph `<!--` that has no closing
      // `-->` before the paragraph ends is literal text, not a multi-block comment.
      visible += '<!--';
      i += 4;
      continue;
    }

    visible += line[i];
    i += 1;
  }

  if (startedInside || state.inComment) {
    return {
      kind: 'comment',
      visibleText: visible,
      startedInsideComment: startedInside,
      unclosedCommentIdx,
    };
  }
  if (line.includes('<!--') && visible.trim() === '') {
    return {
      kind: 'comment',
      visibleText: '',
      startedInsideComment: false,
      unclosedCommentIdx: -1,
    };
  }
  return {
    kind: 'prose',
    visibleText: visible,
    startedInsideComment: false,
    unclosedCommentIdx: -1,
  };
}

function measureLeadingIndent(line, startCol = 0) {
  let col = startCol;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') col += 1;
    else if (ch === '\t') col += 4 - (col % 4);
    else break;
  }
  return col - startCol;
}

function expandLeadingTabs(str, startCol = 0) {
  if (!/^[ \t]*\t/.test(str)) return str;
  let col = startCol;
  let i = 0;
  let expanded = '';
  while (i < str.length && (str[i] === ' ' || str[i] === '\t')) {
    if (str[i] === '\t') {
      const tabWidth = 4 - (col % 4);
      expanded += ' '.repeat(tabWidth);
      col += tabWidth;
    } else {
      expanded += ' ';
      col += 1;
    }
    i += 1;
  }
  return expanded + str.slice(i);
}

/**
 * Measure leading spaces/tabs in `str` starting from column `startCol` per
 * CommonMark §2.2. Returns `{ idx, cols, endCol }` if the leading indent is
 * at most 3 columns, or `null` if it reaches 4+ columns.
 */
function matchLeadingIndentUpTo3(str, startCol = 0) {
  let col = startCol;
  let idx = 0;
  while (idx < str.length && (str[idx] === ' ' || str[idx] === '\t')) {
    const step = str[idx] === '\t' ? 4 - (col % 4) : 1;
    if (col - startCol + step > 3) return null;
    col += step;
    idx += 1;
  }
  return { idx, cols: col - startCol, endCol: col };
}

function stripLeadingColumns(str, colsToStrip, startCol = 0) {
  let col = startCol;
  const targetCol = startCol + colsToStrip;
  let i = 0;
  let remainder = '';
  while (i < str.length && col < targetCol) {
    const ch = str[i];
    if (ch === ' ') {
      col += 1;
      i += 1;
    } else if (ch === '\t') {
      const nextCol = col + (4 - (col % 4));
      if (nextCol > targetCol) {
        remainder = ' '.repeat(nextCol - targetCol);
        col = nextCol;
        i += 1;
        break;
      }
      col = nextCol;
      i += 1;
    } else {
      break;
    }
  }
  return remainder + expandLeadingTabs(str.slice(i), col);
}

function stripBlockquoteMarkers(line, maxDepth = Infinity, startCol = 0) {
  let depth = 0;
  let rest = line;
  let col = startCol;
  while (depth < maxDepth) {
    const match = /^( {0,3})>([ \t]?)(.*)$/.exec(rest);
    if (!match) break;
    depth += 1;
    col += match[1].length + 1;
    if (match[2] === '\t') {
      const tabWidth = 4 - (col % 4);
      // 1 column of the tab is consumed as the optional space after `>`; the
      // remaining `tabWidth - 1` virtual spaces start at column `col + 1`.
      col += 1;
      rest = `${' '.repeat(tabWidth - 1)}${match[3]}`;
    } else if (match[2] === ' ') {
      col += 1;
      rest = match[3];
    } else {
      rest = match[3];
    }
  }
  // Expand leading tabs in `rest` against the exact column offset `col` after
  // stripping the blockquote marker(s), per CommonMark §2.2 tab stop rules.
  if (depth > 0) {
    rest = expandLeadingTabs(rest, col);
  }
  return { depth, rest, endCol: col };
}

function matchListItemMarker(str, leadingIndent, colOffset = 0) {
  if (/^(?:[-*_][ \t]*){3,}$/.test(str)) return null;
  const match = /^((?:[-+*]|\d{1,9}[.)]))(?:([ \t]+)(.*)|$)/.exec(str);
  if (!match) return null;
  const markerLen = match[1].length;
  const afterWs = match[2] ?? '';
  const rest = match[3] ?? '';
  let wsWidth = 0;
  let col = colOffset + leadingIndent + markerLen;
  for (let i = 0; i < afterWs.length; i += 1) {
    if (afterWs[i] === '\t') {
      const step = 4 - (col % 4);
      wsWidth += step;
      col += step;
    } else {
      wsWidth += 1;
      col += 1;
    }
  }
  if (!rest || rest.trim() === '') {
    return {
      contentIndent: leadingIndent + markerLen + 1,
      remainingRest: '',
      delim: match[1].endsWith('.') ? '.' : match[1].endsWith(')') ? ')' : match[1],
    };
  }
  const delim = match[1].endsWith('.') ? '.' : match[1].endsWith(')') ? ')' : match[1];
  if (wsWidth > 4) {
    // CommonMark §5.2: 5+ columns after marker => 1 column separator + indented code.
    return {
      contentIndent: leadingIndent + markerLen + 1,
      remainingRest: `${' '.repeat(wsWidth - 1)}${rest}`,
      delim,
    };
  }
  return { contentIndent: leadingIndent + markerLen + wsWidth, remainingRest: rest, delim };
}

function splitContainerPrefix(
  line,
  blockquoteDepth,
  baseIndent,
  { requireExactBq = true, startCol = 0 } = {},
) {
  let pos = 0;
  let col = startCol;
  let prefix = '';
  let virtualSpaces = 0;
  let depth = 0;

  while (depth < blockquoteDepth) {
    let indentCols = virtualSpaces;
    let p = pos;
    let c = col;
    let ok = true;
    while (p < line.length && (line[p] === ' ' || line[p] === '\t')) {
      const step = line[p] === '\t' ? 4 - (c % 4) : 1;
      if (indentCols + step > 3) {
        ok = false;
        break;
      }
      indentCols += step;
      c += step;
      p += 1;
    }
    if (!ok || line[p] !== '>') {
      if (requireExactBq) return null;
      break;
    }
    prefix += ' '.repeat(virtualSpaces) + line.slice(pos, p + 1);
    col = c + 1;
    pos = p + 1;
    virtualSpaces = 0;
    depth += 1;

    if (line[pos] === ' ') {
      prefix += ' ';
      col += 1;
      pos += 1;
    } else if (line[pos] === '\t') {
      const tabWidth = 4 - (col % 4);
      prefix += ' ';
      col += tabWidth;
      pos += 1;
      virtualSpaces = tabWidth - 1;
    }
  }

  let strippedCols = 0;
  if (virtualSpaces > 0 && baseIndent > 0) {
    const take = Math.min(virtualSpaces, baseIndent);
    prefix += ' '.repeat(take);
    strippedCols += take;
    virtualSpaces -= take;
  }
  while (pos < line.length && strippedCols < baseIndent) {
    const ch = line[pos];
    if (ch === ' ') {
      prefix += ' ';
      strippedCols += 1;
      col += 1;
      pos += 1;
    } else if (ch === '\t') {
      const tabWidth = 4 - (col % 4);
      if (strippedCols + tabWidth > baseIndent) {
        const take = baseIndent - strippedCols;
        prefix += ' '.repeat(take);
        virtualSpaces += tabWidth - take;
        strippedCols = baseIndent;
        col += tabWidth;
        pos += 1;
        break;
      }
      prefix += '\t';
      strippedCols += tabWidth;
      col += tabWidth;
      pos += 1;
    } else {
      break;
    }
  }

  return {
    prefix,
    content: ' '.repeat(virtualSpaces) + line.slice(pos),
    startCol: col - virtualSpaces,
  };
}

const HTML_BLOCK_TYPE6_START =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|\/?>|$)/i;

/**
 * Return true if `line` is a CommonMark §4.6 Type 7 standalone complete HTML
 * open or closing tag followed only by optional spaces/tabs. Uses a linear-time
 * character scanner (no nested quantifiers) and rejects autolinks (`<https://...>`).
 */
function isStandaloneCompleteHtmlTag(line) {
  const s = line.replace(/^ {0,3}/, '');
  if (!s.startsWith('<') || s.startsWith('<!--') || s.startsWith('<?') || s.startsWith('<!')) {
    return false;
  }
  if (s[1] === '/') {
    return /^<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>[ \t]*$/.test(s);
  }
  const tagNameMatch = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(s);
  if (!tagNameMatch) return false;
  let i = tagNameMatch[0].length;

  while (i < s.length) {
    const wsStart = i;
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
    const sawWs = i > wsStart;

    if (s[i] === '>') {
      return /^[ \t]*$/.test(s.slice(i + 1));
    }
    if (s[i] === '/' && s[i + 1] === '>') {
      return /^[ \t]*$/.test(s.slice(i + 2));
    }
    if (!sawWs) return false;

    const attrNameMatch = /^[A-Za-z_:][A-Za-z0-9_.:-]*/.exec(s.slice(i));
    if (!attrNameMatch) return false;
    i += attrNameMatch[0].length;

    const afterName = i;
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
    if (s[i] === '=') {
      i += 1;
      while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
      if (s[i] === '"' || s[i] === "'") {
        const quote = s[i];
        const closeIdx = s.indexOf(quote, i + 1);
        if (closeIdx === -1) return false;
        i = closeIdx + 1;
      } else {
        const valStart = i;
        while (i < s.length && !/[\s"'=<>`]/.test(s[i])) i += 1;
        if (i === valStart) return false;
      }
    } else {
      i = afterName;
    }
  }
  return false;
}

const TYPE1_HTML_END_PATTERNS = {
  pre: /<\/pre>/i,
  script: /<\/script>/i,
  style: /<\/style>/i,
  textarea: /<\/textarea>/i,
};

/**
 * Match CommonMark §4.6 HTML block start conditions for types 1, 3, 4, 5, 6,
 * and (when `allowType7` is true, i.e. not interrupting a paragraph) type 7
 * (type 2 `<!--` is handled by `scanLineHtmlComments`).
 * Returns `{ endPattern: RegExp | null }` (`null` means ends on blank line) or `null`.
 */
function matchHtmlBlockStart(line, { allowType7 = false } = {}) {
  const type1 = /^ {0,3}<(pre|script|style|textarea)(?:[ \t>]|$)/i.exec(line);
  if (type1) {
    const tag = type1[1].toLowerCase();
    return {
      endPattern: TYPE1_HTML_END_PATTERNS[tag],
      endClose: `</${tag}>`,
      isPreBlock: tag === 'pre',
    };
  }
  if (/^ {0,3}<\?/.test(line)) {
    return { endPattern: /\?>/, endClose: '?>' };
  }
  if (/^ {0,3}<![A-Za-z]/.test(line)) {
    return { endPattern: />/, endClose: '>' };
  }
  if (/^ {0,3}<!\[CDATA\[/.test(line)) {
    return { endPattern: /\]\]>/, endClose: ']]>' };
  }
  if (HTML_BLOCK_TYPE6_START.test(line)) {
    return { endPattern: null };
  }
  if (allowType7 && isStandaloneCompleteHtmlTag(line)) {
    return { endPattern: null };
  }
  return null;
}

function canListItemInterruptParagraph(probe, listMatch) {
  if (listMatch.remainingRest.trim() === '') return false;
  const ordMatch = /^(\d{1,9})[.)]/.exec(probe);
  return !ordMatch || Number(ordMatch[1]) === 1;
}

function isParagraphInterruptingLine(line, blockquoteDepth, baseListIndent, startCol = 0) {
  const { depth, rest, endCol } = stripBlockquoteMarkers(line, Infinity, startCol);
  if (depth > blockquoteDepth) return true;
  if (rest.trim() === '') return true;
  const leadingIndent = measureLeadingIndent(rest, endCol);
  const stripCols = Math.min(leadingIndent, baseListIndent);
  const stripped = stripLeadingColumns(rest, stripCols, endCol);
  if (/^ {0,3}(?:`{3,}|~{3,})/.test(stripped)) return true;
  if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(stripped)) return true;
  if (isThematicBreak(stripped)) return true;
  if (matchHtmlBlockStart(stripped, { allowType7: false })) return true;
  const relIndent = leadingIndent - stripCols;
  const probe = stripped.replace(/^[ \t]+/, '');
  const listMatch = relIndent <= 3 ? matchListItemMarker(probe, leadingIndent, endCol) : null;
  if (listMatch && canListItemInterruptParagraph(probe, listMatch)) {
    return true;
  }
  return false;
}

function paragraphHasClosingCodeSpan(lines, currentIndex, ticks, blockquoteDepth, baseListIndent) {
  for (let j = currentIndex + 1; j < lines.length; j += 1) {
    const nextLine = lines[j];
    if (isParagraphInterruptingLine(nextLine, blockquoteDepth, baseListIndent)) {
      return false;
    }
    const { rest } = stripBlockquoteMarkers(nextLine);
    if (findClosingCodeSpan(rest, 0, ticks) !== -1) {
      return true;
    }
  }
  return false;
}

const FOOTNOTE_DEF_START_PATTERN = /^ {0,3}\[\^([^\s[\]]+)\]:(.*)$/;
const FOOTNOTE_LABEL_PATTERN = /^\^([^\s[\]]+)$/;

function isThematicBreak(line) {
  return /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function isBlockBoundaryLine(line) {
  return line.trim() === '' || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) || isThematicBreak(line);
}

function findMultilineLinkTail(lines, index, openParenIdx, blockquoteDepth, baseListIndent) {
  const paraLines = [lines[index]];
  for (let j = index + 1; j < lines.length; j += 1) {
    if (isParagraphInterruptingLine(lines[j], blockquoteDepth, baseListIndent)) break;
    paraLines.push(lines[j]);
  }
  if (paraLines.length < 2) return null;
  const joined = paraLines.join('\n');
  const tail = parseInlineLinkTail(joined, openParenIdx, {
    allowBlockquoteContinuation: blockquoteDepth > 0,
  });
  if (!tail) return null;
  let offset = 0;
  for (let k = 0; k < paraLines.length; k += 1) {
    const lineEnd = offset + paraLines[k].length;
    if (tail.closeIdx <= lineEnd) {
      return { endLineIdx: index + k, endCol: tail.closeIdx - offset + 1 };
    }
    offset = lineEnd + 1;
  }
  return null;
}

function paragraphHasClosingHtmlComment(lines, currentIndex, blockquoteDepth, baseListIndent) {
  for (let j = currentIndex + 1; j < lines.length; j += 1) {
    const nextLine = lines[j];
    if (isParagraphInterruptingLine(nextLine, blockquoteDepth, baseListIndent)) {
      return false;
    }
    if (nextLine.includes('-->')) {
      return true;
    }
  }
  return false;
}

function findMultilineRefDefTitleEnd(
  lines,
  index,
  afterColonIdx,
  blockquoteDepth,
  baseListIndent,
  nestedBqPreIndent = 0,
) {
  const parsedDest = parseRefDefDestination(lines[index].slice(afterColonIdx));
  if (!parsedDest) return null;
  const titleStartMatch = /^([ \t]+)(["'(])/.exec(parsedDest.rest);
  if (!titleStartMatch) return null;
  const openerIdx =
    afterColonIdx +
    parsedDest.leadingWs.length +
    parsedDest.dest.length +
    titleStartMatch[1].length;
  const titleRes = consumeReferenceTitle(
    lines,
    index,
    lines[index],
    openerIdx,
    blockquoteDepth,
    baseListIndent,
    nestedBqPreIndent,
  );
  if (!titleRes || titleRes.endIndex <= index) return null;
  return { endLineIdx: titleRes.endIndex, endCol: lines[titleRes.endIndex].length };
}

function createMarkdownState() {
  return {
    fence: {
      inFence: false,
      char: '',
      len: 0,
      containerIndent: 0,
      blockquoteDepth: 0,
      preBqIndent: 0,
    },
    htmlBlock: null,
    comment: {
      inComment: false,
      codeSpanTicks: 0,
      containerIndent: 0,
      blockquoteDepth: 0,
      preBqIndent: 0,
      isType2Block: false,
      skipUntilLine: -1,
      skipUntilCol: 0,
    },
    inIndentedCode: false,
    canStartBlock: true,
    listStack: [],
    listDelims: [],
    blockquoteDepth: 0,
    nestedBqDepth: 0,
    nestedBqListStack: [],
    nestedBqListDelims: [],
  };
}

/**
 * Advance CommonMark container-aware (blockquotes + nested lists), mutually
 * exclusive fenced-code, 4-space indented-code, multiline inline code-span,
 * and HTML-comment states for `lines[index]`.
 */
function classifyMarkdownLine(lines, index, state) {
  const line = lines[index];
  if (state.comment.inComment) {
    const commentLineAfterPreBq =
      state.comment.preBqIndent > 0 && measureLeadingIndent(line) >= state.comment.preBqIndent
        ? stripLeadingColumns(line, state.comment.preBqIndent)
        : line;
    const commentPreBqOk =
      state.comment.preBqIndent === 0 ||
      line.trim() === '' ||
      measureLeadingIndent(line) >= state.comment.preBqIndent;
    const { depth: commentBqDepth, rest: commentRest } = stripBlockquoteMarkers(
      commentLineAfterPreBq,
      state.comment.blockquoteDepth,
      state.comment.preBqIndent,
    );
    const leftBlockquote = !commentPreBqOk || commentBqDepth < state.comment.blockquoteDepth;
    const dedentedOutOfList =
      commentRest.trim() !== '' &&
      measureLeadingIndent(commentRest) < state.comment.containerIndent;
    if (!leftBlockquote && !dedentedOutOfList) {
      const activeCommentBq = state.comment.blockquoteDepth;
      const activeCommentIndent = state.comment.containerIndent;
      const activeCommentPreBq = state.comment.preBqIndent;
      const wasType2Block = state.comment.isType2Block;
      const info = scanLineHtmlComments(
        line,
        state.comment,
        (ticks) =>
          paragraphHasClosingCodeSpan(lines, index, ticks, activeCommentBq, activeCommentIndent),
        (openParenIdx) =>
          findMultilineLinkTail(lines, index, openParenIdx, activeCommentBq, activeCommentIndent),
        index,
        (afterColonIdx) =>
          findMultilineRefDefTitleEnd(
            lines,
            index,
            afterColonIdx,
            activeCommentBq,
            activeCommentIndent,
            activeCommentPreBq,
          ),
        {
          canCloseCommentInParagraph: () =>
            paragraphHasClosingHtmlComment(lines, index, activeCommentBq, activeCommentIndent),
        },
      );
      state.inIndentedCode = false;
      if (!state.comment.inComment) {
        state.comment.containerIndent = 0;
        state.comment.blockquoteDepth = 0;
        state.comment.preBqIndent = 0;
        state.comment.isType2Block = false;
        state.canStartBlock = wasType2Block;
      }
      return {
        ...info,
        isInlineComment: !wasType2Block,
        inContainer: state.blockquoteDepth > 0 || state.listStack.length > 0,
        blockquoteDepth: state.blockquoteDepth,
        containerBaseIndent:
          state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
      };
    }
    // Dedented out of the enclosing list item or blockquote; CommonMark closes
    // the HTML comment block at the container boundary.
    state.comment.inComment = false;
    state.comment.containerIndent = 0;
    state.comment.blockquoteDepth = 0;
    state.comment.preBqIndent = 0;
    state.comment.isType2Block = false;
    state.canStartBlock = true;
  }

  if (state.htmlBlock) {
    const htmlPreBqIndent = state.htmlBlock.preBqIndent ?? 0;
    const htmlLineAfterPreBq =
      htmlPreBqIndent > 0 && measureLeadingIndent(line) >= htmlPreBqIndent
        ? stripLeadingColumns(line, htmlPreBqIndent)
        : line;
    const htmlPreBqOk =
      htmlPreBqIndent === 0 || line.trim() === '' || measureLeadingIndent(line) >= htmlPreBqIndent;
    const { depth: htmlBqDepth, rest: htmlRest } = stripBlockquoteMarkers(
      htmlLineAfterPreBq,
      state.htmlBlock.blockquoteDepth,
      htmlPreBqIndent,
    );
    state.comment.codeSpanTicks = 0;
    if (htmlRest.trim() === '') {
      if (
        htmlPreBqOk &&
        state.htmlBlock.endPattern &&
        htmlBqDepth >= state.htmlBlock.blockquoteDepth
      ) {
        return {
          kind: 'html-block',
          isRawHtmlBlock: true,
          isPreHtmlBlock: Boolean(state.htmlBlock.isPreBlock),
          visibleText: line,
          startedInsideComment: false,
          unclosedCommentIdx: -1,
          inContainer: state.blockquoteDepth > 0 || state.listStack.length > 0,
          blockquoteDepth: state.blockquoteDepth,
          containerBaseIndent:
            state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
        };
      }
      // Blank line terminates Type 6 HTML blocks (or leaving owning blockquote terminates Types 1/3/4/5).
      state.htmlBlock = null;
      state.canStartBlock = true;
    } else {
      const htmlLeadingIndent = measureLeadingIndent(htmlRest);
      if (
        htmlPreBqOk &&
        htmlBqDepth >= state.htmlBlock.blockquoteDepth &&
        htmlLeadingIndent >= state.htmlBlock.containerIndent
      ) {
        const isRawHtmlBlock = Boolean(state.htmlBlock.endPattern);
        const isPreHtmlBlock = Boolean(state.htmlBlock.isPreBlock);
        if (state.htmlBlock.endPattern && state.htmlBlock.endPattern.test(htmlRest)) {
          state.htmlBlock = null;
          state.canStartBlock = true;
        } else {
          state.canStartBlock = false;
        }
        state.inIndentedCode = false;
        return {
          kind: 'html-block',
          isRawHtmlBlock,
          isPreHtmlBlock,
          visibleText: line,
          startedInsideComment: false,
          unclosedCommentIdx: -1,
          inContainer: state.blockquoteDepth > 0 || state.listStack.length > 0,
          blockquoteDepth: state.blockquoteDepth,
          containerBaseIndent:
            state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
        };
      }
      // Dedented out of owning container; end the HTML block and classify normally.
      state.htmlBlock = null;
      state.canStartBlock = true;
    }
  }

  if (state.fence.inFence) {
    // Only strip up to the fence's owning blockquote depth (and any enclosing
    // list indent before `>`) so a literal `> ``` ` inside a top-level or
    // shallower fenced block is never treated as a closer.
    const fenceLineAfterPreBq =
      state.fence.preBqIndent > 0 && measureLeadingIndent(line) >= state.fence.preBqIndent
        ? stripLeadingColumns(line, state.fence.preBqIndent)
        : line;
    const preBqOk =
      state.fence.preBqIndent === 0 ||
      line.trim() === '' ||
      measureLeadingIndent(line) >= state.fence.preBqIndent;
    const { depth: fenceBqDepth, rest: fenceRest } = stripBlockquoteMarkers(
      fenceLineAfterPreBq,
      state.fence.blockquoteDepth,
      state.fence.preBqIndent,
    );
    state.comment.codeSpanTicks = 0;
    if (fenceRest.trim() === '') {
      if (preBqOk && fenceBqDepth >= state.fence.blockquoteDepth) {
        return {
          kind: 'fence',
          visibleText: line,
          startedInsideComment: false,
          unclosedCommentIdx: -1,
          inContainer: state.blockquoteDepth > 0 || state.listStack.length > 0,
          blockquoteDepth: state.blockquoteDepth,
          containerBaseIndent:
            state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
        };
      }
      // Left the blockquote that owned this fence; close the fence.
      const hadPreBqIndent = state.fence.preBqIndent > 0;
      state.fence.inFence = false;
      state.fence.char = '';
      state.fence.len = 0;
      state.fence.containerIndent = 0;
      state.fence.blockquoteDepth = 0;
      state.fence.preBqIndent = 0;
      state.blockquoteDepth = fenceBqDepth;
      if (!hadPreBqIndent) {
        state.listStack.length = 0;
        state.listDelims.length = 0;
      }
      state.inIndentedCode = false;
      state.canStartBlock = true;
      return {
        kind: 'prose',
        visibleText: line,
        startedInsideComment: false,
        unclosedCommentIdx: -1,
        inContainer: fenceBqDepth > 0 || state.listStack.length > 0,
        blockquoteDepth: fenceBqDepth,
        containerBaseIndent:
          state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
      };
    }

    const fenceLeadingIndent = measureLeadingIndent(fenceRest);
    if (
      preBqOk &&
      fenceBqDepth >= state.fence.blockquoteDepth &&
      fenceLeadingIndent >= state.fence.containerIndent
    ) {
      const stripped = stripLeadingColumns(fenceRest, state.fence.containerIndent);
      updateFenceState(stripped, state.fence);
      state.inIndentedCode = false;
      state.canStartBlock = !state.fence.inFence;
      return {
        kind: 'fence',
        visibleText: line,
        startedInsideComment: false,
        unclosedCommentIdx: -1,
        inContainer: state.blockquoteDepth > 0 || state.listStack.length > 0,
        blockquoteDepth: state.blockquoteDepth,
        containerBaseIndent:
          state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
      };
    }

    // Dedented out of the container that owned the fence; close the fence and
    // continue classifying this line normally.
    state.fence.inFence = false;
    state.fence.char = '';
    state.fence.len = 0;
    state.fence.containerIndent = 0;
    state.fence.blockquoteDepth = 0;
    state.fence.preBqIndent = 0;
    state.canStartBlock = true;
  }

  // If we are inside a top-level list (`state.listStack.length > 0 && state.blockquoteDepth === 0`)
  // and this non-blank line is indented at least to the enclosing list item before any `>` marker,
  // treat that `>` as a nested blockquote inside the list item without clearing `state.listStack`.
  let bqDepth = 0;
  let rest = line;
  let nestedBqInsideList = false;
  let nestedBqPreIndent = 0;
  let enteredBlockquote = false;
  const prevNestedBqDepth = state.nestedBqDepth;
  const rawLeadingIndent = measureLeadingIndent(line);
  let restStartCol = 0;
  if (
    state.blockquoteDepth === 0 &&
    state.listStack.length > 0 &&
    line.trim() !== '' &&
    rawLeadingIndent >= state.listStack[0]
  ) {
    while (
      state.listStack.length > 0 &&
      rawLeadingIndent < state.listStack[state.listStack.length - 1]
    ) {
      state.listStack.pop();
      state.listDelims.pop();
    }
    const listBase = state.listStack[state.listStack.length - 1];
    const afterList = stripLeadingColumns(line, listBase);
    const innerBq = stripBlockquoteMarkers(afterList, Infinity, listBase);
    if (innerBq.depth > 0) {
      nestedBqInsideList = true;
      nestedBqPreIndent = listBase;
      bqDepth = innerBq.depth;
      rest = innerBq.rest;
      restStartCol = innerBq.endCol;
      if (bqDepth !== prevNestedBqDepth) {
        state.nestedBqListStack.length = 0;
        state.nestedBqListDelims.length = 0;
        if (bqDepth > prevNestedBqDepth) {
          enteredBlockquote = true;
          state.canStartBlock = true;
        }
      }
      state.nestedBqDepth = bqDepth;
    }
  }

  if (!nestedBqInsideList) {
    state.nestedBqDepth = 0;
    state.nestedBqListStack.length = 0;
    state.nestedBqListDelims.length = 0;
    const strippedTop = stripBlockquoteMarkers(line);
    bqDepth = strippedTop.depth;
    rest = strippedTop.rest;
    restStartCol = strippedTop.endCol;

    if (bqDepth !== state.blockquoteDepth) {
      if (bqDepth > state.blockquoteDepth) {
        enteredBlockquote = true;
        state.comment.codeSpanTicks = 0;
        state.canStartBlock = true;
      } else if (rest.trim() === '') {
        state.comment.codeSpanTicks = 0;
        state.canStartBlock = true;
      } else if (state.inIndentedCode) {
        state.canStartBlock = true;
      }
      state.blockquoteDepth = bqDepth;
      state.listStack.length = 0;
      state.listDelims.length = 0;
      state.inIndentedCode = false;
    }
  }

  if (rest.trim() === '') {
    // In cmark-gfm, a blank line inside a blockquote closes any open footnote
    // definition inside that blockquote (`delim === null`), so subsequent
    // 4-space-indented quote lines render as indented code rather than footnote body.
    if (nestedBqInsideList) {
      while (
        state.nestedBqListDelims.length > 0 &&
        state.nestedBqListDelims[state.nestedBqListDelims.length - 1] === null
      ) {
        state.nestedBqListStack.pop();
        state.nestedBqListDelims.pop();
      }
    } else if (bqDepth > 0) {
      while (
        state.listDelims.length > 0 &&
        state.listDelims[state.listDelims.length - 1] === null
      ) {
        state.listStack.pop();
        state.listDelims.pop();
      }
    }
    state.comment.codeSpanTicks = 0;
    state.canStartBlock = true;
    return {
      kind: 'prose',
      visibleText: line,
      startedInsideComment: false,
      unclosedCommentIdx: -1,
      inContainer: bqDepth > 0 || state.blockquoteDepth > 0 || state.listStack.length > 0,
      blockquoteDepth: nestedBqInsideList ? bqDepth : state.blockquoteDepth,
      containerBaseIndent:
        state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
      isBlank: true,
    };
  }

  const leadingIndent = measureLeadingIndent(rest, restStartCol);
  const activeListStack = nestedBqInsideList ? state.nestedBqListStack : state.listStack;
  const activeListDelims = nestedBqInsideList ? state.nestedBqListDelims : state.listDelims;
  let poppedListItem = false;
  while (
    activeListStack.length > 0 &&
    leadingIndent < activeListStack[activeListStack.length - 1]
  ) {
    activeListStack.pop();
    activeListDelims.pop();
    poppedListItem = true;
  }

  const baseIndent = activeListStack.length > 0 ? activeListStack[activeListStack.length - 1] : 0;
  const relIndent = leadingIndent - baseIndent;

  if ((state.canStartBlock || state.inIndentedCode) && relIndent >= 4) {
    state.comment.codeSpanTicks = 0;
    state.inIndentedCode = true;
    state.canStartBlock = false;
    return {
      kind: 'indented-code',
      visibleText: line,
      startedInsideComment: false,
      unclosedCommentIdx: -1,
      inContainer: bqDepth > 0 || state.blockquoteDepth > 0 || state.listStack.length > 0,
      blockquoteDepth: nestedBqInsideList ? bqDepth : state.blockquoteDepth,
      containerBaseIndent: nestedBqInsideList ? nestedBqPreIndent : baseIndent,
    };
  }
  state.inIndentedCode = false;

  // Strip active list-container indentation and peel any nested list markers on
  // this line (e.g. `- ```bash` or `- - item`) before testing for fences.
  let currentIndent = leadingIndent;
  let content = stripLeadingColumns(rest, baseIndent, restStartCol);
  let matchedListMarker = false;

  let extraNestedBqDepth = 0;
  if (relIndent <= 3) {
    let probe = content.replace(/^[ \t]+/, '');
    while (true) {
      const listMatch = matchListItemMarker(probe, currentIndent, restStartCol);
      if (!listMatch) break;
      // CommonMark §5.2: an empty list item (e.g. a single-dash Setext underline `-`)
      // or an ordered list not starting at 1 cannot interrupt a paragraph (but sibling
      // items of an already-open list such as `2.` after `1.` are always allowed).
      if (
        !matchedListMarker &&
        !poppedListItem &&
        !state.canStartBlock &&
        !canListItemInterruptParagraph(probe, listMatch)
      ) {
        break;
      }
      matchedListMarker = true;
      state.comment.codeSpanTicks = 0;
      activeListStack.push(listMatch.contentIndent);
      activeListDelims.push(listMatch.delim);
      content = listMatch.remainingRest;
      const nextExtra = measureLeadingIndent(content, restStartCol + listMatch.contentIndent);
      currentIndent = listMatch.contentIndent + nextExtra;
      if (nextExtra >= 4 || content.trim() === '') break;
      probe = content.replace(/^[ \t]+/, '');
    }

    // Peel any blockquote(s) and nested list markers opening on the same line
    // after a list marker (e.g. `- > ```md`, `- > - [ref]: url`, `> - > [ref]: url`).
    if (matchedListMarker && content.trim() !== '') {
      let innerColOffset = restStartCol + currentIndent;
      let innerBq = stripBlockquoteMarkers(content, Infinity, innerColOffset);
      while (innerBq.depth > 0) {
        enteredBlockquote = true;
        if (!nestedBqInsideList && state.blockquoteDepth === 0) {
          nestedBqInsideList = true;
          nestedBqPreIndent = state.listStack[state.listStack.length - 1];
          bqDepth = innerBq.depth;
          state.nestedBqDepth = bqDepth;
          state.nestedBqListStack.length = 0;
          state.nestedBqListDelims.length = 0;
        } else {
          extraNestedBqDepth += innerBq.depth;
        }
        content = innerBq.rest;
        innerColOffset = innerBq.endCol;

        let innerIndent = measureLeadingIndent(content, innerColOffset);
        if (innerIndent <= 3 && content.trim() !== '') {
          let innerProbe = content.replace(/^[ \t]+/, '');
          while (true) {
            const innerListMatch = matchListItemMarker(innerProbe, innerIndent, innerColOffset);
            if (!innerListMatch) break;
            if (nestedBqInsideList && extraNestedBqDepth === 0) {
              state.nestedBqListStack.push(innerListMatch.contentIndent);
              state.nestedBqListDelims.push(innerListMatch.delim);
            }
            content = innerListMatch.remainingRest;
            const innerExtra = measureLeadingIndent(
              content,
              innerColOffset + innerListMatch.contentIndent,
            );
            innerIndent = innerListMatch.contentIndent + innerExtra;
            if (innerExtra >= 4 || content.trim() === '') break;
            innerProbe = content.replace(/^[ \t]+/, '');
          }
        }
        innerColOffset += innerIndent;
        innerBq =
          content.trim() !== ''
            ? stripBlockquoteMarkers(content, Infinity, innerColOffset)
            : { depth: 0, rest: '', endCol: innerColOffset };
      }
    }
  }

  // GFM footnote definitions (`[^id]: ...`) allow 4-space-indented continuation
  // paragraphs without turning them into indented code blocks — except inside
  // blockquotes, where cmark-gfm closes footnotes on a blank quote line.
  const effectiveBqDepth =
    (nestedBqInsideList ? bqDepth : state.blockquoteDepth) + extraNestedBqDepth;
  let isFootnoteDefStart = false;
  let isEmptyFootnoteDefStart = false;
  let footnoteListFrames = null;
  let footnoteOuterListFrames = null;
  let footnoteEnclosingIndent = 0;
  if (relIndent <= 3) {
    const fnMatch = FOOTNOTE_DEF_START_PATTERN.exec(content);
    if (fnMatch) {
      isFootnoteDefStart = true;
      isEmptyFootnoteDefStart = fnMatch[2].trim() === '';
      const buildFrames = (stack, delims) =>
        stack.map((contentIndent, idx) => ({
          parentIndent: idx === 0 ? 0 : stack[idx - 1],
          contentIndent,
          delim: delims[idx] ?? null,
        }));
      if (nestedBqInsideList) {
        footnoteListFrames = buildFrames(state.nestedBqListStack, state.nestedBqListDelims);
        footnoteOuterListFrames = buildFrames(state.listStack, state.listDelims);
        footnoteEnclosingIndent =
          state.nestedBqListStack.length > 0
            ? state.nestedBqListStack[state.nestedBqListStack.length - 1]
            : 0;
        state.nestedBqListStack.push(footnoteEnclosingIndent + 4);
        state.nestedBqListDelims.push(null);
      } else if (!matchedListMarker) {
        footnoteListFrames = buildFrames(state.listStack, state.listDelims);
        footnoteEnclosingIndent = baseIndent;
        state.listStack.push(baseIndent + 4);
        state.listDelims.push(null);
      } else {
        footnoteListFrames = buildFrames(state.listStack, state.listDelims);
        footnoteEnclosingIndent =
          state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0;
        state.listStack.push(footnoteEnclosingIndent + 4);
        state.listDelims.push(null);
      }
    }
  }

  const containerIndent = nestedBqInsideList
    ? state.nestedBqListStack.length > 0
      ? state.nestedBqListStack[state.nestedBqListStack.length - 1]
      : 0
    : state.listStack.length > 0
      ? state.listStack[state.listStack.length - 1]
      : 0;
  const inContainer = effectiveBqDepth > 0 || state.listStack.length > 0;

  if (matchedListMarker && content.trim() !== '' && measureLeadingIndent(content) >= 4) {
    state.comment.codeSpanTicks = 0;
    state.inIndentedCode = true;
    state.canStartBlock = false;
    return {
      kind: 'indented-code',
      visibleText: line,
      startedInsideComment: false,
      unclosedCommentIdx: -1,
      inContainer,
      blockquoteDepth: effectiveBqDepth,
      containerBaseIndent: baseIndent,
    };
  }

  if (updateFenceState(content, state.fence)) {
    state.comment.codeSpanTicks = 0;
    state.fence.containerIndent = containerIndent;
    state.fence.blockquoteDepth = effectiveBqDepth;
    state.fence.preBqIndent = nestedBqInsideList ? nestedBqPreIndent : 0;
    state.canStartBlock = false;
    return {
      kind: 'fence',
      visibleText: line,
      startedInsideComment: false,
      unclosedCommentIdx: -1,
      inContainer,
      blockquoteDepth: effectiveBqDepth,
      containerBaseIndent: nestedBqInsideList ? nestedBqPreIndent : baseIndent,
    };
  }

  const htmlStart = matchHtmlBlockStart(content, {
    allowType7: state.canStartBlock || matchedListMarker,
  });
  if (htmlStart) {
    state.comment.codeSpanTicks = 0;
    const isPreHtmlBlock = Boolean(htmlStart.isPreBlock);
    if (htmlStart.endPattern && htmlStart.endPattern.test(content)) {
      state.htmlBlock = null;
      state.canStartBlock = true;
    } else {
      state.htmlBlock = {
        endPattern: htmlStart.endPattern,
        endClose: htmlStart.endClose ?? null,
        isPreBlock: isPreHtmlBlock,
        containerIndent,
        blockquoteDepth: effectiveBqDepth,
        preBqIndent: nestedBqInsideList ? nestedBqPreIndent : 0,
      };
      state.canStartBlock = false;
    }
    return {
      kind: 'html-block',
      isRawHtmlBlock: Boolean(htmlStart.endPattern),
      isPreHtmlBlock,
      visibleText: line,
      startedInsideComment: false,
      unclosedCommentIdx: -1,
      inContainer,
      blockquoteDepth: effectiveBqDepth,
      containerBaseIndent: nestedBqInsideList ? nestedBqPreIndent : baseIndent,
    };
  }

  const blockBoundary = isBlockBoundaryLine(content);
  const isSetextUnderline =
    !state.canStartBlock &&
    !matchedListMarker &&
    !nestedBqInsideList &&
    relIndent <= 3 &&
    /^ {0,3}(?:=+|-+)[ \t]*$/.test(content);
  if (blockBoundary || isSetextUnderline) {
    state.comment.codeSpanTicks = 0;
  }

  const trimmedCommentStart = /^ {0,3}(<!--.*)$/.exec(content);
  const type2CommentCol =
    trimmedCommentStart && line.endsWith(trimmedCommentStart[1])
      ? line.length - trimmedCommentStart[1].length
      : -1;
  const info = scanLineHtmlComments(
    line,
    state.comment,
    (ticks) =>
      !blockBoundary &&
      paragraphHasClosingCodeSpan(lines, index, ticks, effectiveBqDepth, containerIndent),
    (openParenIdx) =>
      blockBoundary
        ? null
        : findMultilineLinkTail(lines, index, openParenIdx, effectiveBqDepth, containerIndent),
    index,
    (afterColonIdx) =>
      blockBoundary
        ? null
        : findMultilineRefDefTitleEnd(
            lines,
            index,
            afterColonIdx,
            effectiveBqDepth,
            containerIndent,
            nestedBqInsideList ? nestedBqPreIndent : 0,
          ),
    {
      type2CommentCol,
      canCloseCommentInParagraph: () =>
        !blockBoundary &&
        paragraphHasClosingHtmlComment(lines, index, effectiveBqDepth, containerIndent),
    },
  );
  const isType2CommentLine = type2CommentCol !== -1;
  if (state.comment.inComment) {
    state.comment.containerIndent = containerIndent;
    state.comment.blockquoteDepth = effectiveBqDepth;
    state.comment.preBqIndent = nestedBqInsideList ? nestedBqPreIndent : 0;
    state.comment.isType2Block = isType2CommentLine;
  }
  const isInlineComment = info.kind === 'comment' && !isType2CommentLine;
  state.canStartBlock =
    (info.kind === 'comment' && !isInlineComment) ||
    (matchedListMarker && content.trim() === '') ||
    isEmptyFootnoteDefStart ||
    blockBoundary ||
    isSetextUnderline;
  return {
    ...info,
    isInlineComment,
    inContainer,
    blockquoteDepth: effectiveBqDepth,
    containerBaseIndent: nestedBqInsideList ? nestedBqPreIndent : baseIndent,
    matchedListMarker,
    enteredBlockquote,
    nestedBqPreIndent: nestedBqInsideList ? nestedBqPreIndent : 0,
    nestedBqInnerIndent: nestedBqInsideList ? baseIndent : 0,
    isFootnoteDefStart,
    footnoteListFrames,
    footnoteOuterListFrames,
    footnoteEnclosingIndent,
    isBlockBoundary: blockBoundary,
    listContentIndent: containerIndent,
    lineContent: matchedListMarker ? content : null,
    lineContentPrefix:
      matchedListMarker && line.endsWith(content)
        ? line.slice(0, line.length - content.length)
        : null,
  };
}

function splitRefDefContinuation(line, blockquoteDepth, continuationIndent, nestedBqPreIndent = 0) {
  if (line.trim() === '') return null;
  if (nestedBqPreIndent > 0 && blockquoteDepth > 0) {
    if (measureLeadingIndent(line) >= nestedBqPreIndent) {
      const preSplit = splitContainerPrefix(line, 0, nestedBqPreIndent);
      if (!preSplit) return null;
      if (
        isParagraphInterruptingLine(
          preSplit.content,
          blockquoteDepth,
          continuationIndent,
          preSplit.startCol,
        )
      ) {
        return null;
      }
      const bqSplit = splitContainerPrefix(preSplit.content, blockquoteDepth, continuationIndent, {
        requireExactBq: false,
        startCol: preSplit.startCol,
      });
      if (!bqSplit || bqSplit.content.trim() === '') return null;
      return {
        prefix: preSplit.prefix + bqSplit.prefix,
        content: bqSplit.content,
        startCol: bqSplit.startCol,
      };
    }
    if (isParagraphInterruptingLine(line, 0, 0)) return null;
    return { prefix: '', content: line, startCol: 0 };
  }
  if (isParagraphInterruptingLine(line, blockquoteDepth, continuationIndent)) return null;
  const split = splitContainerPrefix(line, blockquoteDepth, continuationIndent, {
    requireExactBq: false,
  });
  if (!split || split.content.trim() === '') return null;
  return split;
}

/**
 * Consume a CommonMark §4.7 single-line or multiline link title starting at
 * `openerIdx` within `firstLineContent` (on `lines[startLineIdx]`). Blank lines,
 * container exits, block-interrupting lines, or trailing non-whitespace after
 * the closing delimiter fail. Returns `{ endIndex, extraDedentedLines }` or `null`.
 */
function consumeReferenceTitle(
  lines,
  startLineIdx,
  firstLineContent,
  openerIdx,
  blockquoteDepth,
  continuationIndent,
  nestedBqPreIndent = 0,
) {
  const opener = firstLineContent[openerIdx];
  if (opener !== '"' && opener !== "'" && opener !== '(') return null;
  const closer = opener === '(' ? ')' : opener;

  let lineIdx = startLineIdx;
  let content = firstLineContent;
  let k = openerIdx + 1;
  const extraDedentedLines = [];

  while (true) {
    while (k < content.length) {
      const ch = content[k];
      if (ch === '\\' && k + 1 < content.length) {
        k += 2;
        continue;
      }
      if (opener === '(' && ch === '(') return null;
      if (ch === closer) {
        if (!/^[ \t]*$/.test(content.slice(k + 1))) return null;
        return { endIndex: lineIdx, extraDedentedLines };
      }
      k += 1;
    }

    lineIdx += 1;
    if (lineIdx >= lines.length) return null;
    const nextSplit = splitRefDefContinuation(
      lines[lineIdx],
      blockquoteDepth,
      continuationIndent,
      nestedBqPreIndent,
    );
    if (!nextSplit) return null;
    content = nextSplit.content;
    extraDedentedLines.push(expandLeadingTabs(content, nextSplit.startCol ?? 0));
    k = 0;
  }
}

function isParagraphInterruptedByGfmTable(
  lines,
  startIdx,
  firstContent,
  blockquoteDepth,
  continuationIndent,
  nestedBqPreIndent = 0,
) {
  function stripParaLine(lineIdx) {
    const rawLine = lines[lineIdx];
    if (rawLine.trim() === '') return null;
    if (nestedBqPreIndent > 0 && blockquoteDepth > 0) {
      if (measureLeadingIndent(rawLine) < nestedBqPreIndent) return null;
      const preSplit = splitContainerPrefix(rawLine, 0, nestedBqPreIndent);
      if (!preSplit) return null;
      if (
        isParagraphInterruptingLine(
          preSplit.content,
          blockquoteDepth,
          continuationIndent,
          preSplit.startCol,
        )
      ) {
        return null;
      }
      const bqSplit = splitContainerPrefix(preSplit.content, blockquoteDepth, continuationIndent, {
        requireExactBq: true,
        startCol: preSplit.startCol,
      });
      return bqSplit ? expandLeadingTabs(bqSplit.content, bqSplit.startCol) : null;
    }
    if (isParagraphInterruptingLine(rawLine, blockquoteDepth, continuationIndent)) return null;
    const split = splitContainerPrefix(rawLine, blockquoteDepth, continuationIndent, {
      requireExactBq: true,
    });
    return split ? expandLeadingTabs(split.content, split.startCol) : null;
  }

  for (let j = startIdx; j + 1 < lines.length; j += 1) {
    const cur = j === startIdx ? firstContent : stripParaLine(j);
    if (cur === null || cur.trim() === '') break;
    // A Setext underline line triggers CommonMark ref-def extraction before any
    // subsequent GFM table can split the paragraph.
    if (j > startIdx && /^ {0,3}(?:=+|-+)[ \t]*$/.test(cur)) break;
    const next = stripParaLine(j + 1);
    if (next === null || next.trim() === '') break;
    if (isGfmTableStart(cur, next)) return true;
  }
  return false;
}

/**
 * Parse a CommonMark §4.7 link reference definition starting at `lines[index]`,
 * accounting for enclosing blockquote/list container indentation (including
 * definitions starting on the same line as a list item marker, e.g. `- [ref]: ...`),
 * multiline labels (`[release\n  guide]: ...`), and single-line or multiline titles.
 */
function parseReferenceDefinition(
  lines,
  index,
  canStartDef,
  {
    blockquoteDepth = 0,
    containerBaseIndent = 0,
    matchedListMarker = false,
    enteredBlockquote = false,
    nestedBqPreIndent = 0,
    nestedBqInnerIndent = 0,
    listContentIndent = 0,
    isFootnoteDefStart = false,
    lineContent = null,
    lineContentPrefix = null,
  } = {},
) {
  let firstSplit;
  let continuationIndent = containerBaseIndent;
  if (matchedListMarker && lineContent !== null && lineContentPrefix !== null) {
    // A new list item always begins a fresh block inside the item.
    firstSplit = { prefix: lineContentPrefix, content: lineContent, startCol: listContentIndent };
    continuationIndent = listContentIndent;
  } else {
    if (!canStartDef && !enteredBlockquote && !isFootnoteDefStart) return null;
    if (nestedBqPreIndent > 0 && blockquoteDepth > 0) {
      const preSplit = splitContainerPrefix(lines[index], 0, nestedBqPreIndent);
      const bqSplit = preSplit
        ? splitContainerPrefix(preSplit.content, blockquoteDepth, nestedBqInnerIndent, {
            startCol: preSplit.startCol,
          })
        : null;
      firstSplit =
        preSplit && bqSplit
          ? {
              prefix: preSplit.prefix + bqSplit.prefix,
              content: bqSplit.content,
              startCol: bqSplit.startCol,
            }
          : null;
      continuationIndent = nestedBqInnerIndent;
    } else {
      firstSplit = splitContainerPrefix(lines[index], blockquoteDepth, containerBaseIndent);
    }
  }
  if (!firstSplit) return null;

  if (isFootnoteDefStart) {
    // A GFM footnote definition starts a fresh block immediately after `[^id]:`
    // and may begin with a link reference definition on the same opening line
    // (e.g. `[^migration]: [guide]: docs/operations.md`).
    const fnIndent = matchLeadingIndentUpTo3(firstSplit.content, firstSplit.startCol ?? 0);
    if (!fnIndent) return null;
    const fnHeadMatch = /^(\[\^[^\s[\]]+\]:[ \t]*)(.*)$/.exec(
      firstSplit.content.slice(fnIndent.idx),
    );
    if (!fnHeadMatch) return null;
    firstSplit = {
      prefix: firstSplit.prefix + firstSplit.content.slice(0, fnIndent.idx) + fnHeadMatch[1],
      content: fnHeadMatch[2],
      startCol: 0,
    };
    continuationIndent = listContentIndent;
  }

  const openIndent = matchLeadingIndentUpTo3(firstSplit.content, firstSplit.startCol ?? 0);
  if (!openIndent || firstSplit.content[openIndent.idx] !== '[') return null;
  // GFM footnote definitions (`[^id]: ...`) are not link reference definitions.
  if (firstSplit.content[openIndent.idx + 1] === '^') return null;

  const firstDedentedContent = expandLeadingTabs(firstSplit.content, firstSplit.startCol ?? 0);

  // In cmark-gfm, when a GFM table interrupts an open paragraph (or uses the
  // candidate line itself as a 1-column table header), cmark-gfm closes the
  // preceding paragraph text without extracting link reference definitions.
  if (
    isParagraphInterruptedByGfmTable(
      lines,
      index,
      firstDedentedContent,
      blockquoteDepth,
      continuationIndent,
      nestedBqPreIndent,
    )
  ) {
    return null;
  }

  let headerEndLineIdx = index;
  let headerSplit = firstSplit;
  let k = openIndent.idx + 1;
  const labelParts = [];
  const dedentedLines = [firstDedentedContent];
  let restRaw = null;
  let headerContentUpToColon = null;
  let labelCharCount = 0;

  while (true) {
    const cur = headerSplit.content;
    let part = '';
    let closed = false;
    while (k < cur.length) {
      const ch = cur[k];
      if (ch === '\\' && k + 1 < cur.length) {
        part += cur.slice(k, k + 2);
        labelCharCount += 2;
        k += 2;
        if (labelCharCount > 999) return null;
        continue;
      }
      if (ch === '[') return null;
      if (ch === ']') {
        if (cur[k + 1] !== ':') return null;
        labelParts.push(part);
        headerContentUpToColon = cur.slice(0, k + 2);
        restRaw = cur.slice(k + 2);
        closed = true;
        break;
      }
      part += ch;
      labelCharCount += 1;
      if (labelCharCount > 999) return null;
      k += 1;
    }
    if (closed) break;

    labelParts.push(part);
    labelCharCount += 1;
    if (labelCharCount > 999) return null;

    headerEndLineIdx += 1;
    if (headerEndLineIdx >= lines.length) return null;
    const nextLabelSplit = splitRefDefContinuation(
      lines[headerEndLineIdx],
      blockquoteDepth,
      continuationIndent,
      nestedBqPreIndent,
    );
    if (!nextLabelSplit) return null;
    headerSplit = nextLabelSplit;
    dedentedLines.push(expandLeadingTabs(headerSplit.content, headerSplit.startCol ?? 0));
    k = 0;
  }

  const label = labelParts.join('\n');
  if (label.trim() === '') return null;

  let destLineIdx = headerEndLineIdx;
  let destLineContent = restRaw;
  let destSplit = headerSplit;
  if (restRaw.trim() === '') {
    if (headerEndLineIdx + 1 >= lines.length) return null;
    const nextSplit = splitRefDefContinuation(
      lines[headerEndLineIdx + 1],
      blockquoteDepth,
      continuationIndent,
      nestedBqPreIndent,
    );
    if (!nextSplit) return null;
    destLineIdx = headerEndLineIdx + 1;
    destLineContent = nextSplit.content;
    destSplit = nextSplit;
    dedentedLines.push(expandLeadingTabs(destLineContent, nextSplit.startCol ?? 0));
  }

  const parsedDest = parseRefDefDestination(destLineContent);
  if (!parsedDest) return null;
  const afterDest = parsedDest.rest;
  let endIndex = destLineIdx;

  if (afterDest.trim() !== '') {
    const titleStartMatch = /^([ \t]+)(["'(])/.exec(afterDest);
    if (!titleStartMatch) return null;
    const openerIdx =
      parsedDest.leadingWs.length + parsedDest.dest.length + titleStartMatch[1].length;
    const titleRes = consumeReferenceTitle(
      lines,
      destLineIdx,
      destLineContent,
      openerIdx,
      blockquoteDepth,
      continuationIndent,
      nestedBqPreIndent,
    );
    if (!titleRes) return null;
    endIndex = titleRes.endIndex;
    dedentedLines.push(...titleRes.extraDedentedLines);
  } else if (destLineIdx + 1 < lines.length && lines[destLineIdx + 1].trim() !== '') {
    const titleSplit = splitRefDefContinuation(
      lines[destLineIdx + 1],
      blockquoteDepth,
      continuationIndent,
      nestedBqPreIndent,
    );
    if (titleSplit) {
      const nextTitleMatch = /^([ \t]*)(["'(])/.exec(titleSplit.content);
      if (nextTitleMatch) {
        const titleRes = consumeReferenceTitle(
          lines,
          destLineIdx + 1,
          titleSplit.content,
          nextTitleMatch[1].length,
          blockquoteDepth,
          continuationIndent,
          nestedBqPreIndent,
        );
        if (titleRes) {
          endIndex = titleRes.endIndex;
          dedentedLines.push(
            expandLeadingTabs(titleSplit.content, titleSplit.startCol ?? 0),
            ...titleRes.extraDedentedLines,
          );
        }
      }
    }
  }

  return {
    key: normalizeLabel(label),
    lines: dedentedLines,
    firstSplit,
    headerEndLineIdx,
    headerSplit,
    headerContentUpToColon,
    destLineIdx,
    destSplit,
    continuationIndent,
    endIndex,
  };
}

const VISIBLE_VOID_HTML_TAGS = new Set([
  'img',
  'video',
  'audio',
  'svg',
  'hr',
  'iframe',
  'canvas',
  'object',
  'embed',
  'input',
  'picture',
  'source',
]);

function htmlOrProseHasVisibleContent(text, { isHtmlBlock = false, blockquoteDepth = 0 } = {}) {
  let i = 0;
  const lower = text.toLowerCase();
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (!isHtmlBlock && ch === '`') {
      return true;
    }
    if (text.startsWith('<!--', i)) {
      const closeIdx = text.indexOf('-->', i + 4);
      if (closeIdx !== -1) {
        i = closeIdx + 3;
        continue;
      }
      return false;
    }
    if (ch === '<') {
      if (!isHtmlBlock && findAutolinkEnd(text, i) !== -1) {
        return true;
      }
      const tagEnd = findInlineHtmlTagEnd(text, i, { blockquoteDepth });
      if (tagEnd !== -1) {
        const tag = text.slice(i, tagEnd + 1);
        const rawNonRendering = /^<(script|style)(?:[ \t\r\n/>]|$)/i.exec(tag);
        if (rawNonRendering) {
          const closePrefix = `</${rawNonRendering[1].toLowerCase()}`;
          let searchPos = tagEnd + 1;
          let closeEndPos = -1;
          while (searchPos < text.length) {
            const idx = lower.indexOf(closePrefix, searchPos);
            if (idx === -1) break;
            const k = skipHtmlTagWhitespace(text, idx + closePrefix.length, blockquoteDepth);
            if (text[k] === '>') {
              closeEndPos = k + 1;
              break;
            }
            searchPos = idx + closePrefix.length;
          }
          if (closeEndPos !== -1) {
            i = closeEndPos;
            continue;
          }
          return false;
        }
        const openName = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(tag);
        if (openName && VISIBLE_VOID_HTML_TAGS.has(openName[1].toLowerCase())) {
          return true;
        }
        i = tagEnd + 1;
        continue;
      }
    }
    return true;
  }
  return false;
}

function hasVisibleMarkdownContent(lines) {
  const state = createMarkdownState();
  const htmlBlockBuf = [];
  let htmlBlockBqDepth = 0;

  function flushHtmlBlockCheck() {
    if (htmlBlockBuf.length === 0) return false;
    const blockText = htmlBlockBuf.join('\n');
    const bqDepth = htmlBlockBqDepth;
    htmlBlockBuf.length = 0;
    htmlBlockBqDepth = 0;
    return htmlOrProseHasVisibleContent(blockText, {
      isHtmlBlock: true,
      blockquoteDepth: bqDepth,
    });
  }

  for (let i = 0; i < lines.length; i += 1) {
    const info = classifyMarkdownLine(lines, i, state);
    if (info.kind === 'html-block') {
      if (htmlBlockBuf.length > 0 && info.blockquoteDepth !== htmlBlockBqDepth) {
        if (flushHtmlBlockCheck()) return true;
      }
      if (htmlBlockBuf.length === 0) {
        htmlBlockBqDepth = info.blockquoteDepth ?? 0;
      }
      htmlBlockBuf.push(stripReferenceUsageLinePrefix(lines[i], info));
      if (!state.htmlBlock && flushHtmlBlockCheck()) return true;
      continue;
    }
    if (flushHtmlBlockCheck()) return true;
    if (info.kind === 'fence' || info.kind === 'indented-code') {
      return true;
    }
    let text = stripReferenceUsageLinePrefix(info.visibleText, info);
    if (info.matchedListMarker) {
      text = text.replace(/^(?:[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$))+/, '');
    }
    if (
      text.trim() !== '' &&
      htmlOrProseHasVisibleContent(text, {
        isHtmlBlock: false,
        blockquoteDepth: info.blockquoteDepth ?? 0,
      })
    ) {
      return true;
    }
  }
  return flushHtmlBlockCheck();
}

/**
 * Return the index of the closing `>` if `text` starts with a CommonMark §6.5
 * URI or email autolink at `startIdx`, or `-1` otherwise.
 */
function findAutolinkEnd(text, startIdx) {
  if (text[startIdx] !== '<') return -1;
  const closeIdx = text.indexOf('>', startIdx + 1);
  if (closeIdx === -1) return -1;
  const inner = text.slice(startIdx + 1, closeIdx);
  const schemeMatch = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:/.exec(inner);
  if (schemeMatch) {
    for (let k = schemeMatch[0].length; k < inner.length; k += 1) {
      const code = inner.charCodeAt(k);
      if (code <= 0x20 || code === 0x7f || code === 0x3c || code === 0x3e) {
        return -1;
      }
    }
    return closeIdx;
  }
  if (
    /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(
      inner,
    )
  ) {
    return closeIdx;
  }
  return -1;
}

function skipHtmlTagWhitespace(text, idx, blockquoteDepth = 0) {
  let j = idx;
  while (j < text.length) {
    if (text[j] === ' ' || text[j] === '\t' || text[j] === '\r') {
      j += 1;
      continue;
    }
    if (text[j] === '\n') {
      j += 1;
      if (blockquoteDepth > 0) {
        for (let d = 0; d < blockquoteDepth; d += 1) {
          const m = /^[ \t]*>[ \t]?/.exec(text.slice(j));
          if (!m) break;
          j += m[0].length;
        }
      }
      continue;
    }
    break;
  }
  return j;
}

/**
 * Return the index of the closing `>` if `text` starts with a CommonMark §6.6
 * inline raw HTML tag (open tag, closing tag, processing instruction,
 * declaration, or CDATA — excluding `<!--` comments) at `startIdx`, or `-1`.
 */
function findInlineHtmlTagEnd(text, startIdx, { blockquoteDepth = 0 } = {}) {
  if (text[startIdx] !== '<' || text.startsWith('<!--', startIdx)) return -1;
  const next = text[startIdx + 1];
  if (!next) return -1;

  if (next === '?') {
    const closeIdx = text.indexOf('?>', startIdx + 2);
    return closeIdx === -1 ? -1 : closeIdx + 1;
  }
  if (text.startsWith('<![CDATA[', startIdx)) {
    const closeIdx = text.indexOf(']]>', startIdx + 9);
    return closeIdx === -1 ? -1 : closeIdx + 2;
  }
  if (next === '!' && startIdx + 2 < text.length && /[A-Za-z]/.test(text[startIdx + 2])) {
    const closeIdx = text.indexOf('>', startIdx + 3);
    return closeIdx;
  }

  let i = startIdx + 1;
  if (next === '/') {
    i += 1;
    if (i >= text.length || !/[A-Za-z]/.test(text[i])) return -1;
    i += 1;
    while (i < text.length && /[A-Za-z0-9-]/.test(text[i])) i += 1;
    i = skipHtmlTagWhitespace(text, i, blockquoteDepth);
    return text[i] === '>' ? i : -1;
  }

  if (!/[A-Za-z]/.test(next)) return -1;
  i += 1;
  while (i < text.length && /[A-Za-z0-9-]/.test(text[i])) i += 1;

  while (i < text.length) {
    const wsStart = i;
    i = skipHtmlTagWhitespace(text, i, blockquoteDepth);
    const sawWs = i > wsStart;

    if (text[i] === '>') return i;
    if (text[i] === '/' && text[i + 1] === '>') return i + 1;
    if (!sawWs) return -1;

    if (i >= text.length || !/[A-Za-z_:]/.test(text[i])) return -1;
    i += 1;
    while (i < text.length && /[A-Za-z0-9_.:-]/.test(text[i])) i += 1;

    const afterName = i;
    i = skipHtmlTagWhitespace(text, i, blockquoteDepth);
    if (text[i] === '=') {
      i += 1;
      i = skipHtmlTagWhitespace(text, i, blockquoteDepth);
      if (text[i] === '"' || text[i] === "'") {
        const quote = text[i];
        const closeQuote = text.indexOf(quote, i + 1);
        if (closeQuote === -1) return -1;
        i = closeQuote + 1;
      } else {
        const valStart = i;
        while (i < text.length && !/[\s"'=<>`]/.test(text[i])) i += 1;
        if (i === valStart) return -1;
      }
    } else {
      i = afterName;
    }
  }
  return -1;
}

/**
 * Find closing `]` matching `[` at `startIdx`, skipping backslash escapes,
 * inline code spans, HTML comments, autolinks, and inline raw HTML tags.
 * When `allowNested` is true, permits balanced nested `[...]` (for linked
 * images such as `[![badge](badge.png)](README.md)`).
 */
function findMatchingBracket(
  text,
  startIdx,
  { allowNested = false, allowBlockquoteContinuation = false } = {},
) {
  let i = startIdx + 1;
  let depth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(text, i + ticks, ticks);
      if (closeIdx !== -1) {
        i = closeIdx + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const closeIdx = text.indexOf('-->', i + 4);
      if (closeIdx !== -1) {
        i = closeIdx + 3;
        continue;
      }
      i += 4;
      continue;
    }
    if (ch === '<') {
      const autolinkEnd = findAutolinkEnd(text, i);
      if (autolinkEnd !== -1) {
        i = autolinkEnd + 1;
        continue;
      }
      const htmlTagEnd = findInlineHtmlTagEnd(text, i);
      if (htmlTagEnd !== -1) {
        i = htmlTagEnd + 1;
        continue;
      }
    }
    if (ch === '[') {
      if (!allowNested) return -1;
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      if (depth === 0) return i;
      depth -= 1;
      if (allowNested && text[i + 1] === '(') {
        const tail = parseInlineLinkTail(text, i + 1, { allowBlockquoteContinuation });
        if (tail) {
          i = tail.closeIdx + 1;
          continue;
        }
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

function isUnescapedBangBefore(text, bracketIdx) {
  if (bracketIdx <= 0 || text[bracketIdx - 1] !== '!') return false;
  let backslashes = 0;
  let k = bracketIdx - 2;
  while (k >= 0 && text[k] === '\\') {
    backslashes += 1;
    k -= 1;
  }
  return backslashes % 2 === 0;
}

function findGfmBareAutolinkEnd(text, startIdx) {
  if (startIdx > 0 && !/[ \t\r\n(*_~]/.test(text[startIdx - 1])) {
    return -1;
  }
  const slice = text.slice(startIdx);
  let prefixLen = 0;
  if (/^https?:\/\//i.test(slice)) {
    prefixLen = slice.indexOf('://') + 3;
  } else if (/^www\./i.test(slice)) {
    prefixLen = 4;
  } else {
    return -1;
  }

  let end = startIdx + prefixLen;
  while (end < text.length && !/[ \t\r\n<]/.test(text[end])) {
    end += 1;
  }
  if (end <= startIdx + prefixLen) return -1;

  // GFM §6.9: strip trailing punctuation, unbalanced `)`, and trailing HTML entities.
  while (end > startIdx + prefixLen) {
    const last = text[end - 1];
    if ('?!.,:*_~'.includes(last)) {
      end -= 1;
      continue;
    }
    if (last === ')') {
      const candidate = text.slice(startIdx, end);
      let opens = 0;
      let closes = 0;
      for (const c of candidate) {
        if (c === '(') opens += 1;
        else if (c === ')') closes += 1;
      }
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    if (last === ';') {
      const entityTail = /&[A-Za-z0-9]+;$/.exec(text.slice(startIdx, end));
      if (entityTail) {
        end -= entityTail[0].length;
        continue;
      }
    }
    break;
  }

  const afterPrefix = text.slice(startIdx + prefixLen, end);
  const hostMatch = /^([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+)(?:[:/?#]|$)/.exec(afterPrefix);
  if (!hostMatch) return -1;
  const hostSegments = hostMatch[1].split('.');
  if (
    hostSegments[hostSegments.length - 1].includes('_') ||
    hostSegments[hostSegments.length - 2].includes('_')
  ) {
    return -1;
  }
  return end - 1;
}

function collectReferencedLabelsInChunk(text, referenced, usage = null, footnotes = null) {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(text, i + ticks, ticks);
      i = closeIdx !== -1 ? closeIdx + ticks : i + ticks;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const closeIdx = text.indexOf('-->', i + 4);
      if (closeIdx !== -1) {
        i = closeIdx + 3;
        continue;
      }
      i += 4;
      continue;
    }
    if (ch === '<') {
      const autolinkEnd = findAutolinkEnd(text, i);
      if (autolinkEnd !== -1) {
        i = autolinkEnd + 1;
        continue;
      }
      const htmlTagEnd = findInlineHtmlTagEnd(text, i);
      if (htmlTagEnd !== -1) {
        i = htmlTagEnd + 1;
        continue;
      }
    }
    if (ch === 'h' || ch === 'H' || ch === 'w' || ch === 'W') {
      const bareAutolinkEnd = findGfmBareAutolinkEnd(text, i);
      if (bareAutolinkEnd !== -1) {
        i = bareAutolinkEnd + 1;
        continue;
      }
    }
    if (ch === '[') {
      const isImg = isUnescapedBangBefore(text, i);
      const close = findMatchingBracket(text, i, { allowNested: true });
      if (close !== -1) {
        const inner = text.slice(i + 1, close);
        const next = text[close + 1];
        if (next === '(') {
          const tail = parseInlineLinkTail(text, close + 1, {
            allowBlockquoteContinuation: true,
          });
          if (tail) {
            if (inner.includes('[')) {
              collectReferencedLabelsInChunk(inner, referenced, usage, footnotes);
            }
            i = tail.closeIdx + 1;
            continue;
          }
        }
        if (next === '[') {
          const secondClose = findMatchingBracket(text, close + 1);
          if (secondClose !== -1) {
            const labelText = text.slice(close + 2, secondClose);
            const hasUnescapedNestedBracket = findMatchingBracket(text, i) !== close;
            if (
              !FOOTNOTE_LABEL_PATTERN.test(labelText) &&
              (labelText.length > 0 ||
                (!hasUnescapedNestedBracket && !FOOTNOTE_LABEL_PATTERN.test(inner)))
            ) {
              const rawLabel = labelText.length > 0 ? labelText : inner;
              if (rawLabel) {
                const norm = normalizeLabel(rawLabel);
                referenced.add(norm);
                if (usage) (isImg ? usage.imageLabels : usage.linkLabels).add(norm);
              }
              if (labelText.length > 0 && inner.includes('[')) {
                collectReferencedLabelsInChunk(inner, referenced, usage, footnotes);
              }
              i = secondClose + 1;
              continue;
            }
          }
        }
        if (findMatchingBracket(text, i) === close) {
          const fnMatch = FOOTNOTE_LABEL_PATTERN.exec(inner);
          if (fnMatch) {
            if (footnotes) footnotes.add(normalizeLabel(fnMatch[1]));
          } else if (inner) {
            const norm = normalizeLabel(inner);
            referenced.add(norm);
            if (usage) (isImg ? usage.imageLabels : usage.linkLabels).add(norm);
          }
          i = close + 1;
          continue;
        }
      }
    }
    i += 1;
  }
}

function stripReferenceUsageLinePrefix(text, info) {
  let out = text;
  if (info.blockquoteDepth > 0) {
    let remainingBq = info.blockquoteDepth;
    const topBq = stripBlockquoteMarkers(out, remainingBq);
    out = topBq.rest;
    remainingBq -= topBq.depth;
    if (remainingBq > 0) {
      if (info.matchedListMarker) {
        out = out.replace(/^(?:[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)+/, '');
      } else if (info.containerBaseIndent > 0) {
        out = stripLeadingColumns(out, info.containerBaseIndent);
      }
      const innerBq = stripBlockquoteMarkers(out, remainingBq);
      out = innerBq.rest;
    }
  }
  if (info.isFootnoteDefStart) {
    out = out.replace(/^[ \t]*\[\^[^\s[\]]+\]:/, '');
  }
  return out;
}

function splitGfmTableRowSegments(line) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    // Per cmark-gfm's table extension (`scan_table_cell`), any `|` immediately
    // preceded by `\` (even `\\|`) stays inside the current cell rather than
    // splitting a column.
    if (line[i] === '|' && (i === 0 || line[i - 1] !== '\\')) {
      parts.push(line.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(line.slice(start));
  return parts;
}

function stripContainerForTableCheck(line, bqDepth, baseIndent) {
  let rest = line;
  if (bqDepth > 0) {
    const bq = stripBlockquoteMarkers(rest, bqDepth);
    if (bq.depth !== bqDepth) return null;
    rest = bq.rest;
  }
  if (baseIndent > 0) {
    if (measureLeadingIndent(rest) < baseIndent) return null;
    rest = stripLeadingColumns(rest, baseIndent);
  }
  return rest;
}

function collectReferenceUsage(lines) {
  const chunks = [];
  const definedLabels = new Set();
  let current = [];
  let currentBqDepth = 0;
  let gfmTablePhase = 0;
  let tableBqDepth = 0;
  let tableBaseIndent = 0;
  let tableColumns = 0;
  const state = createMarkdownState();
  let canStartDef = true;

  function flushCurrent() {
    if (current.length > 0) {
      chunks.push(current.join('\n'));
      current = [];
    }
    currentBqDepth = 0;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const info = classifyMarkdownLine(lines, i, state);
    if (info.kind === 'fence' || info.kind === 'indented-code' || info.kind === 'html-block') {
      flushCurrent();
      gfmTablePhase = 0;
      canStartDef = true;
      continue;
    }
    if (
      info.kind === 'prose' ||
      (info.kind === 'comment' && info.isInlineComment && !info.startedInsideComment)
    ) {
      const def = parseReferenceDefinition(lines, i, canStartDef, info);
      if (def) {
        if (def.key) definedLabels.add(def.key);
        flushCurrent();
        gfmTablePhase = 0;
        state.comment.inComment = false;
        state.comment.codeSpanTicks = 0;
        state.comment.containerIndent = 0;
        state.comment.blockquoteDepth = 0;
        state.comment.preBqIndent = 0;
        state.comment.isType2Block = false;
        i = def.endIndex;
        canStartDef = true;
        state.canStartBlock = false;
        continue;
      }
    }
    if (info.kind === 'comment') {
      if (info.isInlineComment) {
        const canBeTableRow = !info.startedInsideComment && !state.comment.inComment;
        if (canBeTableRow && gfmTablePhase === 2) {
          const strippedRow =
            !info.matchedListMarker &&
            !info.isFootnoteDefStart &&
            info.blockquoteDepth === tableBqDepth
              ? stripContainerForTableCheck(lines[i], tableBqDepth, tableBaseIndent)
              : null;
          if (strippedRow !== null) {
            for (const cell of parseGfmTableCells(strippedRow).slice(0, tableColumns)) {
              if (cell.trim() !== '') chunks.push(cell);
            }
            state.comment.codeSpanTicks = 0;
            canStartDef = false;
            continue;
          }
          gfmTablePhase = 0;
        } else {
          gfmTablePhase = 0;
        }
        if (
          info.matchedListMarker ||
          info.isFootnoteDefStart ||
          (current.length > 0 && info.blockquoteDepth > currentBqDepth)
        ) {
          flushCurrent();
        }
        if (canBeTableRow && i + 1 < lines.length && !info.isFootnoteDefStart) {
          const rowBq = info.blockquoteDepth;
          const rowBase = info.matchedListMarker
            ? info.listContentIndent
            : info.containerBaseIndent;
          const headerCandidate = stripReferenceUsageLinePrefix(lines[i], info);
          const delimCandidate = stripContainerForTableCheck(lines[i + 1], rowBq, rowBase);
          if (delimCandidate !== null && isGfmTableStart(headerCandidate, delimCandidate)) {
            flushCurrent();
            tableColumns = countGfmTableCells(delimCandidate);
            for (const cell of parseGfmTableCells(headerCandidate).slice(0, tableColumns)) {
              if (cell.trim() !== '') chunks.push(cell);
            }
            gfmTablePhase = 1;
            tableBqDepth = rowBq;
            tableBaseIndent = rowBase;
            state.comment.codeSpanTicks = 0;
            canStartDef = false;
            continue;
          }
        }
        if (current.length === 0) currentBqDepth = info.blockquoteDepth;
        current.push(stripReferenceUsageLinePrefix(lines[i], info));
        canStartDef = false;
        continue;
      }
      gfmTablePhase = 0;
      if (info.visibleText.trim() === '') {
        flushCurrent();
        canStartDef = true;
        continue;
      }
      flushCurrent();
      if (!info.startedInsideComment) {
        const raw =
          info.unclosedCommentIdx !== -1 ? lines[i].slice(0, info.unclosedCommentIdx) : lines[i];
        if (raw.trim() !== '') {
          chunks.push(stripReferenceUsageLinePrefix(raw, info));
        }
      } else {
        const closeIdx = lines[i].indexOf('-->');
        if (closeIdx !== -1) {
          const after =
            info.unclosedCommentIdx !== -1 && info.unclosedCommentIdx >= closeIdx + 3
              ? lines[i].slice(closeIdx + 3, info.unclosedCommentIdx)
              : lines[i].slice(closeIdx + 3);
          if (after.trim() !== '') {
            chunks.push(stripReferenceUsageLinePrefix(after, info));
          }
        }
      }
      canStartDef = true;
      continue;
    }
    if (info.isBlank) {
      flushCurrent();
      gfmTablePhase = 0;
      canStartDef = true;
      continue;
    }
    if (info.isBlockBoundary) {
      flushCurrent();
      gfmTablePhase = 0;
      chunks.push(stripReferenceUsageLinePrefix(lines[i], info));
      canStartDef = true;
      continue;
    }

    if (gfmTablePhase === 1) {
      gfmTablePhase = 2;
      state.comment.codeSpanTicks = 0;
      canStartDef = false;
      continue;
    }
    if (gfmTablePhase === 2) {
      const strippedRow =
        !info.matchedListMarker && !info.isFootnoteDefStart && info.blockquoteDepth === tableBqDepth
          ? stripContainerForTableCheck(lines[i], tableBqDepth, tableBaseIndent)
          : null;
      if (strippedRow !== null) {
        for (const cell of parseGfmTableCells(strippedRow).slice(0, tableColumns)) {
          if (cell.trim() !== '') chunks.push(cell);
        }
        state.comment.codeSpanTicks = 0;
        canStartDef = false;
        continue;
      }
      gfmTablePhase = 0;
    }

    if (
      info.matchedListMarker ||
      info.isFootnoteDefStart ||
      (current.length > 0 && info.blockquoteDepth > currentBqDepth)
    ) {
      flushCurrent();
    }

    if (i + 1 < lines.length && !info.isFootnoteDefStart) {
      const rowBq = info.blockquoteDepth;
      const rowBase = info.matchedListMarker ? info.listContentIndent : info.containerBaseIndent;
      const headerCandidate = stripReferenceUsageLinePrefix(lines[i], info);
      const delimCandidate = stripContainerForTableCheck(lines[i + 1], rowBq, rowBase);
      if (delimCandidate !== null && isGfmTableStart(headerCandidate, delimCandidate)) {
        flushCurrent();
        tableColumns = countGfmTableCells(delimCandidate);
        for (const cell of parseGfmTableCells(headerCandidate).slice(0, tableColumns)) {
          if (cell.trim() !== '') chunks.push(cell);
        }
        gfmTablePhase = 1;
        tableBqDepth = rowBq;
        tableBaseIndent = rowBase;
        state.comment.codeSpanTicks = 0;
        canStartDef = false;
        continue;
      }
    }

    if (current.length === 0) currentBqDepth = info.blockquoteDepth;
    current.push(stripReferenceUsageLinePrefix(lines[i], info));
    canStartDef = state.canStartBlock;
  }
  flushCurrent();

  const referenced = new Set();
  const footnotes = new Set();
  const usage = { imageLabels: new Set(), linkLabels: new Set() };
  for (const chunk of chunks) {
    collectReferencedLabelsInChunk(chunk, referenced, usage, footnotes);
  }
  const hasUnclosedTrailingBlock =
    (state.fence.inFence && state.fence.blockquoteDepth === 0) ||
    Boolean(
      state.htmlBlock && state.htmlBlock.endPattern && state.htmlBlock.blockquoteDepth === 0,
    ) ||
    (state.comment.inComment && state.comment.blockquoteDepth === 0);
  return { referenced, footnotes, definedLabels, hasUnclosedTrailingBlock, ...usage };
}

function canInterruptFootnoteParagraph(
  line,
  indent,
  { isLazy = false, activeListDelim = null } = {},
) {
  if (FOOTNOTE_DEF_START_PATTERN.test(line)) return true;
  if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) return true;
  if (!isLazy && /^ {0,3}(=+|-+)[ \t]*$/.test(line)) return true;
  if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) return true;
  if (/^ {0,3}>/.test(line)) return true;
  if (isThematicBreak(line)) return true;
  if (matchHtmlBlockStart(line, { allowType7: false })) return true;
  if (indent > 3) return false;
  const trimmed = line.replace(/^[ \t]+/, '');
  const listMatch = matchListItemMarker(trimmed, indent);
  if (listMatch) {
    const hasContent = listMatch.remainingRest.trim() !== '';
    const isSibling = activeListDelim !== null && listMatch.delim === activeListDelim;
    if (hasContent || isSibling) {
      const ordMatch = /^(\d{1,9})([.)])/.exec(trimmed);
      if (!ordMatch || Number(ordMatch[1]) === 1 || isSibling) return true;
    }
  }
  return false;
}

function stripFootnoteContainerLine(
  rawLine,
  {
    blockquoteDepth = 0,
    containerBaseIndent = 0,
    nestedBqPreIndent = 0,
    isFirstLine = false,
    lineContent = null,
  } = {},
) {
  if (isFirstLine && lineContent !== null) {
    return lineContent;
  }
  if (nestedBqPreIndent > 0 && blockquoteDepth > 0) {
    if (rawLine.trim() === '' || measureLeadingIndent(rawLine) < nestedBqPreIndent) return null;
    const afterPre = stripLeadingColumns(rawLine, nestedBqPreIndent);
    const bq = stripBlockquoteMarkers(afterPre, blockquoteDepth, nestedBqPreIndent);
    if (bq.depth < blockquoteDepth) return null;
    let rest = bq.rest;
    if (containerBaseIndent > 0) {
      if (rest.trim() === '') return '';
      if (measureLeadingIndent(rest, bq.endCol) < containerBaseIndent) return null;
      rest = stripLeadingColumns(rest, containerBaseIndent, bq.endCol);
    }
    return rest;
  }
  if (blockquoteDepth > 0) {
    const bq = stripBlockquoteMarkers(rawLine, blockquoteDepth);
    if (bq.depth < blockquoteDepth) return null;
    let rest = bq.rest;
    if (containerBaseIndent > 0) {
      if (rest.trim() === '') return '';
      if (measureLeadingIndent(rest, bq.endCol) < containerBaseIndent) return null;
      rest = stripLeadingColumns(rest, containerBaseIndent, bq.endCol);
    }
    return rest;
  }
  if (containerBaseIndent > 0) {
    if (rawLine.trim() === '') return '';
    if (measureLeadingIndent(rawLine) < containerBaseIndent) return null;
    return stripLeadingColumns(rawLine, containerBaseIndent);
  }
  return rawLine;
}

function extractFootnoteLazyLine(
  rawLine,
  {
    blockquoteDepth = 0,
    containerBaseIndent = 0,
    nestedBqPreIndent = 0,
    listFrames = null,
    outerListFrames = null,
  } = {},
) {
  if (rawLine.trim() === '') return null;
  if (nestedBqPreIndent > 0 && blockquoteDepth > 0) {
    const rawIndent = measureLeadingIndent(rawLine);
    if (rawIndent >= nestedBqPreIndent) {
      const afterPre = stripLeadingColumns(rawLine, nestedBqPreIndent);
      const bq = stripBlockquoteMarkers(afterPre, Infinity, nestedBqPreIndent);
      if (bq.depth > blockquoteDepth || bq.rest.trim() === '') return null;
      return {
        line: bq.rest,
        indent: measureLeadingIndent(bq.rest, bq.endCol),
        startCol: bq.endCol,
        frames: bq.depth === blockquoteDepth ? (listFrames ?? []) : [],
      };
    }
    const topBq = stripBlockquoteMarkers(rawLine);
    if (topBq.depth > 0) return null;
    return {
      line: rawLine,
      indent: rawIndent,
      startCol: 0,
      frames: outerListFrames ?? [],
    };
  }
  if (blockquoteDepth > 0) {
    const bq = stripBlockquoteMarkers(rawLine);
    if (bq.depth > blockquoteDepth || bq.rest.trim() === '') return null;
    return {
      line: bq.rest,
      indent: measureLeadingIndent(bq.rest, bq.endCol),
      startCol: bq.endCol,
      frames: bq.depth === blockquoteDepth ? (listFrames ?? []) : [],
    };
  }
  if (containerBaseIndent > 0) {
    return {
      line: rawLine,
      indent: measureLeadingIndent(rawLine),
      startCol: 0,
      frames: listFrames ?? [],
    };
  }
  return null;
}

/**
 * Parse a GFM footnote definition (`[^label]: ...`) starting at `startIndex`
 * (either top-level or inside a blockquote/list container), including
 * 4-space-indented continuation blocks (across blank lines) and lazy
 * continuation lines of an open paragraph. Returns dedented top-level `lines`
 * suitable for exporting when the footnote is defined outside the selected
 * section, along with `bodyLines` for scanning nested references.
 */
function parseFootnoteDefinition(lines, startIndex, containerCtx = {}) {
  const firstStripped = stripFootnoteContainerLine(lines[startIndex], {
    ...containerCtx,
    isFirstLine: true,
  });
  if (firstStripped === null) return null;
  const match = FOOTNOTE_DEF_START_PATTERN.exec(firstStripped);
  if (!match) return null;

  const key = normalizeLabel(match[1]);
  const firstBodyLine = match[2].replace(/^[ \t]+/, '');
  const fnState = createMarkdownState();
  const bodyLines = [firstBodyLine];
  const dedentedLines = [firstStripped];
  const firstInfo = classifyMarkdownLine(bodyLines, 0, fnState);
  let canLazyContinue =
    firstInfo.kind === 'prose' &&
    !firstInfo.isBlank &&
    !firstInfo.isBlockBoundary &&
    !firstInfo.startedInsideComment &&
    !fnState.comment.inComment;

  let lastIncluded = startIndex;
  let hadBlank = false;
  const pendingBlanks = [];

  for (let j = startIndex + 1; j < lines.length; j += 1) {
    const raw = stripFootnoteContainerLine(lines[j], containerCtx);
    if (raw === null) {
      if (
        hadBlank ||
        !canLazyContinue ||
        fnState.fence.inFence ||
        fnState.htmlBlock ||
        fnState.comment.inComment
      ) {
        break;
      }
      const lazy = extractFootnoteLazyLine(lines[j], containerCtx);
      if (!lazy) break;
      let frameIndent = 0;
      let activeListDelim = null;
      for (const frame of lazy.frames) {
        if (frame.contentIndent <= lazy.indent) {
          frameIndent = frame.contentIndent;
        }
      }
      for (const frame of lazy.frames) {
        if (frame.parentIndent === frameIndent && frame.delim !== null) {
          activeListDelim = frame.delim;
        }
      }
      const relIndent = lazy.indent - frameIndent;
      if (relIndent <= 3) {
        const strippedLazy = stripLeadingColumns(lazy.line, frameIndent, lazy.startCol);
        if (
          canInterruptFootnoteParagraph(strippedLazy, relIndent, {
            isLazy: true,
            activeListDelim,
          })
        ) {
          break;
        }
      }
      const normalizedLazy = expandLeadingTabs(lazy.line, lazy.startCol).replace(/^[ \t]+/, '');
      bodyLines.push(normalizedLazy);
      dedentedLines.push(normalizedLazy);
      const subInfo = classifyMarkdownLine(bodyLines, bodyLines.length - 1, fnState);
      lastIncluded = j;
      canLazyContinue =
        subInfo.kind === 'prose' &&
        !subInfo.isBlank &&
        !subInfo.isBlockBoundary &&
        !subInfo.startedInsideComment &&
        !fnState.comment.inComment;
      continue;
    }
    if (raw.trim() === '') {
      // In cmark-gfm, a blank line inside a blockquote always closes a footnote
      // definition; subsequent 4-space-indented quote lines render as code.
      if ((containerCtx.blockquoteDepth ?? 0) > 0) break;
      hadBlank = true;
      canLazyContinue = false;
      pendingBlanks.push('');
      continue;
    }

    const indent = measureLeadingIndent(raw);
    if (indent >= 4) {
      for (const blank of pendingBlanks) {
        bodyLines.push(blank);
        dedentedLines.push('');
        classifyMarkdownLine(bodyLines, bodyLines.length - 1, fnState);
      }
      pendingBlanks.length = 0;
      const dedented = stripLeadingColumns(raw, 4);
      bodyLines.push(dedented);
      dedentedLines.push(raw);
      const subInfo = classifyMarkdownLine(bodyLines, bodyLines.length - 1, fnState);
      lastIncluded = j;
      hadBlank = false;
      canLazyContinue =
        subInfo.kind === 'prose' &&
        !subInfo.isBlank &&
        !subInfo.isBlockBoundary &&
        !subInfo.startedInsideComment &&
        !fnState.comment.inComment;
      continue;
    }

    if (
      hadBlank ||
      !canLazyContinue ||
      fnState.fence.inFence ||
      fnState.htmlBlock ||
      fnState.comment.inComment
    ) {
      break;
    }

    if (canInterruptFootnoteParagraph(raw, indent)) {
      break;
    }

    bodyLines.push(raw);
    dedentedLines.push(raw);
    const subInfo = classifyMarkdownLine(bodyLines, bodyLines.length - 1, fnState);
    lastIncluded = j;
    canLazyContinue =
      subInfo.kind === 'prose' &&
      !subInfo.isBlank &&
      !subInfo.isBlockBoundary &&
      !subInfo.startedInsideComment &&
      !fnState.comment.inComment;
  }

  return {
    key,
    startIndex,
    endIndex: lastIncluded,
    lines: dedentedLines,
    bodyLines,
  };
}

/**
 * Extract the version token from a level-2 changelog heading, supporting plain
 * text (`1.2.3`, `v1.2.3`, `` `v1.2.3` ``), shortcut/collapsed/full reference
 * links (`[1.2.3]`, `[1.2.3][]`, `[1.2.3][v123]`), and inline links
 * (`[1.2.3](https://...)`).
 */
function extractHeadingVersion(heading, definedLabels = null) {
  const trimmed = heading.trim();
  if (trimmed.startsWith('[')) {
    const closeIdx = findMatchingBracket(trimmed, 0);
    if (closeIdx === -1) return null;
    const inner = extractRenderedInlineText(trimmed.slice(1, closeIdx), definedLabels);
    const versionMatch = /^v?([^\s\]`]+)$/.exec(inner);
    if (!versionMatch) return null;

    let nextIdx = closeIdx + 1;
    if (trimmed[nextIdx] === '[') {
      const labelClose = findMatchingBracket(trimmed, nextIdx);
      if (labelClose === -1) return null;
      nextIdx = labelClose + 1;
    } else if (trimmed[nextIdx] === '(') {
      const tail = parseInlineLinkTail(trimmed, nextIdx);
      if (tail) {
        nextIdx = tail.closeIdx + 1;
      }
    }

    if (
      nextIdx === trimmed.length ||
      /^(?:[ \t(\u2013\u2014:]|-[ \t])/.test(trimmed.slice(nextIdx))
    ) {
      return versionMatch[1];
    }
    return null;
  }

  const rendered = extractRenderedInlineText(trimmed, definedLabels);
  if (rendered.startsWith('[')) {
    const bracketMatch = /^\[v?([^\s\]]+)\](?=$|[ \t(\u2013\u2014:]|-[ \t])/.exec(rendered);
    return bracketMatch ? bracketMatch[1] : null;
  }
  const plainMatch = /^v?([^\s(\u2013\u2014:]+)(?=$|[ \t(\u2013\u2014:])/.exec(rendered);
  return plainMatch ? plainMatch[1] : null;
}

function countGfmTableCells(line, { allowPipeFreeSingleCell = false } = {}) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) {
    return allowPipeFreeSingleCell && trimmed !== '' ? 1 : 0;
  }
  let inner = trimmed;
  if (inner.startsWith('|')) inner = inner.slice(1);
  if (inner.endsWith('|') && !inner.endsWith('\\|')) {
    inner = inner.slice(0, -1);
  }
  let cells = 1;
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '|' && (i === 0 || inner[i - 1] !== '\\')) cells += 1;
  }
  return cells;
}

function isGfmTableStart(headerLine, delimiterLine) {
  if (!headerLine || !delimiterLine || headerLine.trim() === '') return false;
  if (/^(?: {4,}|\t)/.test(headerLine) || /^(?: {4,}|\t)/.test(delimiterLine)) {
    return false;
  }
  if (!delimiterLine.includes('|')) return false;
  if (
    !/^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/.test(delimiterLine)
  ) {
    return false;
  }
  const delimCells = countGfmTableCells(delimiterLine);
  const headerCells = countGfmTableCells(headerLine, { allowPipeFreeSingleCell: true });
  return delimCells > 0 && headerCells === delimCells;
}

function findMultilineHtmlTagEnd(lines, index, startCol, { isHtmlBlock = false } = {}) {
  const chunkLines = [lines[index]];
  for (let j = index + 1; j < lines.length; j += 1) {
    if (lines[j].trim() === '') break;
    if (!isHtmlBlock && isParagraphInterruptingLine(lines[j], 0, 0)) break;
    chunkLines.push(lines[j]);
  }
  if (chunkLines.length < 2) return null;
  const joined = chunkLines.join('\n');
  const tagEnd = findInlineHtmlTagEnd(joined, startCol);
  if (tagEnd === -1) return null;
  let offset = 0;
  for (let k = 0; k < chunkLines.length; k += 1) {
    const lineEnd = offset + chunkLines[k].length;
    if (tagEnd <= lineEnd) {
      return {
        inner: joined.slice(startCol + 1, tagEnd),
        endLineIdx: index + k,
        endCol: tagEnd - offset + 1,
      };
    }
    offset = lineEnd + 1;
  }
  return null;
}

function updateDetailsDepth(
  line,
  depth,
  { isHtmlBlock = false, lines = null, lineIndex = -1, skipState = null } = {},
) {
  let nextDepth = depth;
  let i = 0;

  if (skipState && lineIndex !== -1 && skipState.untilLine !== -1) {
    if (lineIndex < skipState.untilLine) {
      return nextDepth;
    }
    if (lineIndex === skipState.untilLine) {
      i = skipState.untilCol;
    }
    skipState.untilLine = -1;
    skipState.untilCol = 0;
  }

  while (i < line.length) {
    if (isHtmlBlock && skipState && skipState.inHtmlComment) {
      const closeIdx = line.indexOf('-->', i);
      if (closeIdx === -1) {
        return nextDepth;
      }
      skipState.inHtmlComment = false;
      i = closeIdx + 3;
      continue;
    }
    if (!isHtmlBlock && skipState && skipState.codeSpanTicks > 0) {
      const closeIdx = findClosingCodeSpan(line, i, skipState.codeSpanTicks);
      if (closeIdx === -1) {
        return nextDepth;
      }
      i = closeIdx + skipState.codeSpanTicks;
      skipState.codeSpanTicks = 0;
      continue;
    }

    const ch = line[i];
    if (!isHtmlBlock && ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (!isHtmlBlock && ch === '`') {
      let ticks = 1;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(line, i + ticks, ticks);
      if (closeIdx !== -1) {
        i = closeIdx + ticks;
        continue;
      }
      if (
        skipState &&
        lines &&
        lineIndex !== -1 &&
        paragraphHasClosingCodeSpan(lines, lineIndex, ticks, 0, 0)
      ) {
        skipState.codeSpanTicks = ticks;
        return nextDepth;
      }
      i += ticks;
      continue;
    }
    if (!isHtmlBlock && ch === ']' && line[i + 1] === '(') {
      const tail = parseInlineLinkTail(line, i + 1);
      if (tail) {
        i = tail.closeIdx + 1;
        continue;
      }
      if (skipState && lines && lineIndex !== -1 && line === lines[lineIndex]) {
        const multilineTail = findMultilineLinkTail(lines, lineIndex, i + 1, 0, 0);
        if (multilineTail && multilineTail.endLineIdx > lineIndex) {
          skipState.untilLine = multilineTail.endLineIdx;
          skipState.untilCol = multilineTail.endCol;
          return nextDepth;
        }
      }
    }
    if (line.startsWith('<!--', i)) {
      const closeIdx = line.indexOf('-->', i + 4);
      if (closeIdx !== -1) {
        i = closeIdx + 3;
        continue;
      }
      if (isHtmlBlock) {
        if (skipState) skipState.inHtmlComment = true;
        break;
      }
      i += 4;
      continue;
    }
    if (ch === '<') {
      if (!isHtmlBlock) {
        const autolinkEnd = findAutolinkEnd(line, i);
        if (autolinkEnd !== -1) {
          i = autolinkEnd + 1;
          continue;
        }
      }
      const tagEnd = findInlineHtmlTagEnd(line, i);
      if (tagEnd !== -1) {
        const inner = line.slice(i + 1, tagEnd);
        if (/^details(?:[ \t\r\n/]|$)/i.test(inner)) {
          nextDepth += 1;
        } else if (/^\/details(?:[ \t\r\n]|$)/i.test(inner)) {
          nextDepth = Math.max(0, nextDepth - 1);
        }
        i = tagEnd + 1;
        continue;
      }
      if (lines && lineIndex !== -1 && line === lines[lineIndex]) {
        const multiTag = findMultilineHtmlTagEnd(lines, lineIndex, i, { isHtmlBlock });
        if (multiTag) {
          if (/^details(?:[ \t\r\n/]|$)/i.test(multiTag.inner)) {
            nextDepth += 1;
          } else if (/^\/details(?:[ \t\r\n]|$)/i.test(multiTag.inner)) {
            nextDepth = Math.max(0, nextDepth - 1);
          }
          if (skipState && multiTag.endLineIdx > lineIndex) {
            skipState.untilLine = multiTag.endLineIdx;
            skipState.untilCol = multiTag.endCol;
            return nextDepth;
          }
          i = multiTag.endCol;
          continue;
        }
      }
    }
    i += 1;
  }
  return nextDepth;
}

// WHATWG HTML Living Standard §13.2.5.80 numeric character reference end state
// C1 control replacement table (Windows-1252 mappings for 0x80–0x9F).
const HTML5_NUMERIC_REPLACEMENTS = {
  0x80: 0x20ac,
  0x82: 0x201a,
  0x83: 0x0192,
  0x84: 0x201e,
  0x85: 0x2026,
  0x86: 0x2020,
  0x87: 0x2021,
  0x88: 0x02c6,
  0x89: 0x2030,
  0x8a: 0x0160,
  0x8b: 0x2039,
  0x8c: 0x0152,
  0x8e: 0x017d,
  0x91: 0x2018,
  0x92: 0x2019,
  0x93: 0x201c,
  0x94: 0x201d,
  0x95: 0x2022,
  0x96: 0x2013,
  0x97: 0x2014,
  0x98: 0x02dc,
  0x99: 0x2122,
  0x9a: 0x0161,
  0x9b: 0x203a,
  0x9c: 0x0153,
  0x9e: 0x017e,
  0x9f: 0x0178,
};

function decodeHtmlEntitiesOnly(value, { html5Numeric = false } = {}) {
  const pattern = html5Numeric
    ? /&#([0-9]+);?|&#[xX]([0-9A-Fa-f]+);?|&([A-Za-z][A-Za-z0-9]{1,31});|&([A-Za-z][A-Za-z0-9]{1,6})(?![A-Za-z0-9=])/g
    : /&#([0-9]{1,7});|&#[xX]([0-9A-Fa-f]{1,6});|&([A-Za-z][A-Za-z0-9]{1,31});/g;
  return value.replace(pattern, (full, dec, hex, named, legacyNamed) => {
    if (dec !== undefined || hex !== undefined) {
      const cp = Number.parseInt(dec ?? hex, dec !== undefined ? 10 : 16);
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return '\uFFFD';
      }
      const mapped = html5Numeric ? (HTML5_NUMERIC_REPLACEMENTS[cp] ?? cp) : cp;
      return String.fromCodePoint(mapped);
    }
    if (named !== undefined) {
      return HTML5_NAMED_ENTITIES[named] ?? full;
    }
    if (legacyNamed !== undefined && HTML5_LEGACY_NAMED_ENTITIES.has(legacyNamed)) {
      return HTML5_NAMED_ENTITIES[legacyNamed];
    }
    return full;
  });
}

function parseGfmTableCells(row) {
  let trimmed = row.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }
  return splitGfmTableRowSegments(trimmed).map((cell) => cell.replace(/\\\|/g, '|'));
}

function extractRenderedInlineText(text, definedLabels = null) {
  const pieces = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (
      ch === '\\' &&
      i + 1 < text.length &&
      /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(text[i + 1])
    ) {
      pieces.push({ type: 'text', value: text[i + 1] });
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(text, i + ticks, ticks);
      if (closeIdx !== -1) {
        let content = text.slice(i + ticks, closeIdx).replace(/\n/g, ' ');
        if (
          content.length >= 2 &&
          content.startsWith(' ') &&
          content.endsWith(' ') &&
          content.trim() !== ''
        ) {
          content = content.slice(1, -1);
        }
        pieces.push({ type: 'text', value: content });
        i = closeIdx + ticks;
        continue;
      }
      pieces.push({ type: 'text', value: '`'.repeat(ticks) });
      i += ticks;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const closeIdx = text.indexOf('-->', i + 4);
      if (closeIdx !== -1) {
        i = closeIdx + 3;
        continue;
      }
      pieces.push({ type: 'text', value: '<!--' });
      i += 4;
      continue;
    }
    if (ch === '<') {
      const autolinkEnd = findAutolinkEnd(text, i);
      if (autolinkEnd !== -1) {
        pieces.push({ type: 'text', value: text.slice(i + 1, autolinkEnd) });
        i = autolinkEnd + 1;
        continue;
      }
      const htmlTagEnd = findInlineHtmlTagEnd(text, i);
      if (htmlTagEnd !== -1) {
        i = htmlTagEnd + 1;
        continue;
      }
    }
    if ((ch === '!' && text[i + 1] === '[') || ch === '[') {
      const bracketStart = ch === '!' ? i + 1 : i;
      const closeBracket = findMatchingBracket(text, bracketStart, { allowNested: true });
      if (closeBracket !== -1) {
        const inner = text.slice(bracketStart + 1, closeBracket);
        const next = text[closeBracket + 1];
        if (next === '(') {
          const tail = parseInlineLinkTail(text, closeBracket + 1);
          if (tail) {
            pieces.push({ type: 'text', value: extractRenderedInlineText(inner, definedLabels) });
            i = tail.closeIdx + 1;
            continue;
          }
        }
        if (next === '[' && definedLabels) {
          const secondClose = findMatchingBracket(text, closeBracket + 1);
          if (secondClose !== -1) {
            const labelText = text.slice(closeBracket + 2, secondClose);
            const rawLabel = labelText.length > 0 ? labelText : inner;
            if (rawLabel && definedLabels.has(normalizeLabel(rawLabel))) {
              pieces.push({ type: 'text', value: extractRenderedInlineText(inner, definedLabels) });
              i = secondClose + 1;
              continue;
            }
          }
        }
        if (definedLabels && inner && definedLabels.has(normalizeLabel(inner))) {
          pieces.push({ type: 'text', value: extractRenderedInlineText(inner, definedLabels) });
          i = closeBracket + 1;
          continue;
        }
      }
    }
    if (ch === '*' || ch === '_' || ch === '~') {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === ch) runEnd += 1;
      const count = runEnd - i;
      const prev = i > 0 ? text[i - 1] : '';
      const next = runEnd < text.length ? text[runEnd] : '';
      const prevWs = !prev || /\s/.test(prev);
      const nextWs = !next || /\s/.test(next);
      const prevPunct = Boolean(prev) && /[\p{P}\p{S}]/u.test(prev);
      const nextPunct = Boolean(next) && /[\p{P}\p{S}]/u.test(next);
      const leftFlanking = !nextWs && (!nextPunct || prevWs || prevPunct);
      const rightFlanking = !prevWs && (!prevPunct || nextWs || nextPunct);
      let canOpen = false;
      let canClose = false;
      if (ch === '~') {
        canOpen = count <= 2 && leftFlanking;
        canClose = count <= 2 && rightFlanking;
      } else if (ch === '*') {
        canOpen = leftFlanking;
        canClose = rightFlanking;
      } else {
        canOpen = leftFlanking && (!rightFlanking || prevPunct);
        canClose = rightFlanking && (!leftFlanking || nextPunct);
      }
      pieces.push({ type: 'delim', ch, count, origCount: count, canOpen, canClose });
      i = runEnd;
      continue;
    }
    if (ch === '&') {
      const entityMatch =
        /^&#([0-9]{1,7});|^&#[xX]([0-9A-Fa-f]{1,6});|^&([A-Za-z][A-Za-z0-9]{1,31});/.exec(
          text.slice(i),
        );
      if (entityMatch) {
        pieces.push({ type: 'text', value: decodeHtmlEntitiesOnly(entityMatch[0]) });
        i += entityMatch[0].length;
        continue;
      }
    }
    pieces.push({ type: 'text', value: ch });
    i += 1;
  }

  for (let c = 0; c < pieces.length; c += 1) {
    const closer = pieces[c];
    if (closer.type !== 'delim' || !closer.canClose || closer.count <= 0) continue;
    while (closer.count > 0) {
      let openerIdx = -1;
      for (let o = c - 1; o >= 0; o -= 1) {
        const cand = pieces[o];
        if (cand.type !== 'delim' || !cand.canOpen || cand.count <= 0 || cand.ch !== closer.ch) {
          continue;
        }
        if (closer.ch === '~') {
          if (cand.count !== closer.count) continue;
        } else if (
          (cand.canClose || closer.canOpen) &&
          (cand.origCount + closer.origCount) % 3 === 0 &&
          (cand.origCount % 3 !== 0 || closer.origCount % 3 !== 0)
        ) {
          continue;
        }
        openerIdx = o;
        break;
      }
      if (openerIdx === -1) break;
      const opener = pieces[openerIdx];
      const used =
        closer.ch === '~' ? closer.count : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
      opener.count -= used;
      closer.count -= used;
      for (let m = openerIdx + 1; m < c; m += 1) {
        if (pieces[m].type === 'delim') pieces[m].canOpen = false;
      }
    }
  }

  const out = pieces
    .map((p) => (p.type === 'text' ? p.value : p.count > 0 ? p.ch.repeat(p.count) : ''))
    .join('');
  return out.replace(/[ \t\r\n]+/g, ' ').trim();
}

/**
 * Extract the markdown body for `version` from a Keep a Changelog file.
 * Supports CommonMark 0–3-space indented ATX headings (even when a heading line
 * trails into a multiline HTML comment), keeps fenced-code, 4-space indented
 * code, and HTML-comment states mutually exclusive, respects CommonMark's
 * paragraph-interruption rule for reference definitions, stops at the next
 * level-1 or level-2 heading, preserves any link reference definitions
 * referenced by the body anywhere in the file, drops unreferenced definitions,
 * and returns `null` if no visible non-empty section matches `version`.
 */
export function extractChangelogSection(markdown, version) {
  const lines = markdown
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');

  // Pass 1: collect all valid link reference definitions and GFM footnote
  // definitions across the file (first wins).
  const allDefs = new Map();
  const defLineIndices = new Set();
  const inPlaceWinningDefLines = new Map();
  const keptWinningListDefKeys = new Map();
  const shadowedListDefKeys = new Map();
  const allFootnotes = new Map();
  const footnoteDefLineIndices = new Set();
  const inPlaceWinningFootnoteLines = new Map();
  const keptWinningContainerFootnoteKeys = new Map();
  const shadowedContainerFootnoteKeys = new Map();
  {
    const state = createMarkdownState();
    let canStartDef = true;
    for (let i = 0; i < lines.length; i += 1) {
      const info = classifyMarkdownLine(lines, i, state);
      const canCheckCommentDef =
        info.kind === 'comment' &&
        info.isInlineComment &&
        !info.startedInsideComment &&
        canStartDef;
      if (info.kind !== 'prose' && !canCheckCommentDef) {
        canStartDef = info.kind === 'comment' && info.isInlineComment ? false : true;
        continue;
      }
      if (info.kind === 'prose' && info.isFootnoteDefStart) {
        const isTopLevel =
          info.blockquoteDepth === 0 && info.containerBaseIndent === 0 && !info.matchedListMarker;
        const fn = parseFootnoteDefinition(
          lines,
          i,
          isTopLevel
            ? {}
            : {
                blockquoteDepth: info.blockquoteDepth,
                containerBaseIndent: info.footnoteEnclosingIndent ?? 0,
                nestedBqPreIndent: info.nestedBqPreIndent,
                lineContent: info.lineContent,
                listFrames: info.footnoteListFrames,
                outerListFrames: info.footnoteOuterListFrames,
              },
        );
        if (fn) {
          if (isTopLevel) {
            for (let j = i; j <= fn.endIndex; j += 1) {
              footnoteDefLineIndices.add(j);
            }
          }
          const fnWinningLinkKeys = new Set();
          const fnShadowedLinkKeys = new Set();
          const fnSubState = createMarkdownState();
          let fnCanStartDef = true;
          for (let k = 0; k < fn.bodyLines.length; k += 1) {
            const subInfo = classifyMarkdownLine(fn.bodyLines, k, fnSubState);
            if (subInfo.kind !== 'prose') {
              fnCanStartDef = true;
              continue;
            }
            const subDef = parseReferenceDefinition(fn.bodyLines, k, fnCanStartDef, subInfo);
            if (subDef) {
              if (subDef.key && !allDefs.has(subDef.key)) {
                allDefs.set(subDef.key, subDef.lines.join('\n'));
                fnWinningLinkKeys.add(subDef.key);
              } else if (subDef.key) {
                fnShadowedLinkKeys.add(subDef.key);
              }
              k = subDef.endIndex;
              fnCanStartDef = true;
              fnSubState.canStartBlock = true;
              continue;
            }
            fnCanStartDef = fnSubState.canStartBlock;
          }
          if (!allFootnotes.has(fn.key)) {
            if (!isTopLevel) {
              keptWinningContainerFootnoteKeys.set(i, fn.key);
            } else {
              for (let j = i; j <= fn.endIndex; j += 1) {
                inPlaceWinningFootnoteLines.set(j, fn.key);
              }
            }
            allFootnotes.set(fn.key, {
              ...fn,
              winningLinkKeys: fnWinningLinkKeys,
              shadowedLinkKeys: fnShadowedLinkKeys,
            });
          } else if (!isTopLevel) {
            shadowedContainerFootnoteKeys.set(i, fn.key);
          }
          if (isTopLevel) {
            i = fn.endIndex;
            state.listStack.length = 0;
            state.listDelims.length = 0;
            state.inIndentedCode = false;
            state.canStartBlock = true;
            state.comment.codeSpanTicks = 0;
            canStartDef = true;
            continue;
          }
        }
      }
      const def = parseReferenceDefinition(lines, i, canStartDef, info);
      if (def) {
        const isWinner = Boolean(def.key && !allDefs.has(def.key));
        if (info.matchedListMarker) {
          if (isWinner) {
            keptWinningListDefKeys.set(i, def.key);
          } else if (def.key) {
            shadowedListDefKeys.set(i, def.key);
          }
        } else {
          for (let j = i; j <= def.endIndex; j += 1) {
            defLineIndices.add(j);
            if (isWinner) {
              inPlaceWinningDefLines.set(j, def.key);
            }
          }
        }
        if (isWinner) {
          allDefs.set(def.key, def.lines.join('\n'));
        }
        state.comment.inComment = false;
        state.comment.codeSpanTicks = 0;
        state.comment.containerIndent = 0;
        state.comment.blockquoteDepth = 0;
        state.comment.preBqIndent = 0;
        state.comment.isType2Block = false;
        i = def.endIndex;
        canStartDef = true;
        state.canStartBlock = false;
        continue;
      }
      canStartDef = info.kind === 'comment' ? false : state.canStartBlock;
    }
  }

  // Pass 2: capture the matching level-2 section (supporting both ATX headings
  // and CommonMark §4.3 Setext headings with `===`/`---` underlines).
  let capturing = false;
  const captured = [];
  {
    const state = createMarkdownState();
    let pendingSetextStartIdx = -1;
    const pendingSetextTexts = [];
    let inLazyContainerParagraph = false;
    let inGfmTable = false;
    let detailsDepth = 0;
    const detailsSkip = { untilLine: -1, untilCol: 0, codeSpanTicks: 0, inHtmlComment: false };

    function resetDetailsInline() {
      detailsSkip.untilLine = -1;
      detailsSkip.untilCol = 0;
      detailsSkip.codeSpanTicks = 0;
      detailsSkip.inHtmlComment = false;
    }

    function resetPendingSetext() {
      pendingSetextStartIdx = -1;
      pendingSetextTexts.length = 0;
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const info = classifyMarkdownLine(lines, i, state);

      if (
        info.kind === 'fence' ||
        info.kind === 'indented-code' ||
        info.kind === 'html-block' ||
        (info.startedInsideComment && !info.isInlineComment) ||
        info.inContainer
      ) {
        if (info.kind === 'html-block' && !info.isRawHtmlBlock && !info.inContainer) {
          detailsSkip.codeSpanTicks = 0;
          detailsDepth = updateDetailsDepth(line, detailsDepth, {
            isHtmlBlock: true,
            lines,
            lineIndex: i,
            skipState: detailsSkip,
          });
        } else if (
          info.startedInsideComment &&
          !info.inContainer &&
          info.visibleText.trim() !== ''
        ) {
          detailsSkip.inHtmlComment = false;
          detailsDepth = updateDetailsDepth(info.visibleText, detailsDepth, {
            isHtmlBlock: false,
            lines,
            lineIndex: i,
            skipState: detailsSkip,
          });
        } else {
          resetDetailsInline();
        }
        resetPendingSetext();
        inGfmTable = false;
        inLazyContainerParagraph =
          info.inContainer && info.kind === 'prose' && !info.isBlank && !info.isBlockBoundary;
        if (capturing) {
          captured.push({
            index: i,
            line,
            kind: info.kind,
            inList: state.listStack.length > 0,
            listIndent:
              state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
            blockquoteDepth: info.blockquoteDepth ?? 0,
            nestedBqPreIndent: info.nestedBqPreIndent ?? 0,
            nestedBqInnerIndent: info.nestedBqInnerIndent ?? 0,
          });
        }
        continue;
      }

      const isInlineCommentLine = info.kind === 'comment' && info.isInlineComment;
      if (info.isBlank || (!isInlineCommentLine && info.visibleText.trim() === '')) {
        resetDetailsInline();
        resetPendingSetext();
        inLazyContainerParagraph = false;
        inGfmTable = false;
        if (capturing) {
          captured.push({
            index: i,
            line,
            kind: info.kind,
            inList: state.listStack.length > 0,
            listIndent:
              state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
            blockquoteDepth: info.blockquoteDepth ?? 0,
            nestedBqPreIndent: info.nestedBqPreIndent ?? 0,
            nestedBqInnerIndent: info.nestedBqInnerIndent ?? 0,
          });
        }
        continue;
      }

      // Setext heading underline (`===` level 1, `---` level 2) immediately
      // following an uninterrupted top-level paragraph line outside `<details>`.
      const setextMatch =
        detailsDepth === 0 &&
        !info.startedInsideComment &&
        !state.comment.inComment &&
        pendingSetextTexts.length > 0
          ? /^ {0,3}(=+|-+)[ \t]*$/.exec(line)
          : null;
      if (setextMatch) {
        const level = setextMatch[1][0] === '=' ? 1 : 2;
        resetDetailsInline();
        inLazyContainerParagraph = false;
        inGfmTable = false;
        if (capturing) {
          if (pendingSetextStartIdx !== -1) {
            captured.length = pendingSetextStartIdx;
          }
          break;
        }
        const heading = pendingSetextTexts.join(' ').trim();
        resetPendingSetext();
        if (level === 2) {
          const headingVersion = extractHeadingVersion(heading, allDefs);
          if (headingVersion === version) {
            capturing = true;
            continue;
          }
        }
        continue;
      }

      // ATX headings must begin with `#` on the raw line (a leading inline HTML
      // comment such as `<!-- note --> ## [1.2.2]` is not an ATX heading) and
      // must be outside collapsible `<details>` blocks.
      if (detailsDepth === 0 && /^ {0,3}#{1,2}(?:[ \t]|$)/.test(line)) {
        const headingMatch = /^ {0,3}(#{1,2})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(
          info.visibleText,
        );
        if (headingMatch) {
          resetDetailsInline();
          resetPendingSetext();
          inLazyContainerParagraph = false;
          inGfmTable = false;
          const level = headingMatch[1].length;
          if (capturing) break;
          if (level === 2) {
            const heading = (headingMatch[2] ?? '').trim();
            const headingVersion = extractHeadingVersion(heading, allDefs);
            if (headingVersion === version) {
              capturing = true;
              continue;
            }
          }
        }
      }

      const prevDetailsDepth = detailsDepth;
      if (info.isBlockBoundary) {
        resetDetailsInline();
      }
      if (!defLineIndices.has(i)) {
        detailsDepth = updateDetailsDepth(info.visibleText, detailsDepth, {
          isHtmlBlock: false,
          lines,
          lineIndex: i,
          skipState: detailsSkip,
        });
      }

      if (info.isBlockBoundary) {
        resetPendingSetext();
        inLazyContainerParagraph = false;
        inGfmTable = false;
      } else if (
        inGfmTable ||
        ((info.kind === 'prose' ||
          (info.kind === 'comment' &&
            info.isInlineComment &&
            !info.startedInsideComment &&
            !state.comment.inComment)) &&
          !inLazyContainerParagraph &&
          !defLineIndices.has(i) &&
          !footnoteDefLineIndices.has(i) &&
          isGfmTableStart(line, lines[i + 1]))
      ) {
        resetPendingSetext();
        inGfmTable = true;
      } else if (
        prevDetailsDepth === 0 &&
        detailsDepth === 0 &&
        (info.kind === 'prose' || isInlineCommentLine) &&
        !inLazyContainerParagraph &&
        !defLineIndices.has(i) &&
        !footnoteDefLineIndices.has(i)
      ) {
        if (pendingSetextTexts.length === 0) {
          pendingSetextStartIdx = captured.length;
        }
        const trimmedVisible = info.visibleText.trim();
        if (trimmedVisible !== '') {
          pendingSetextTexts.push(trimmedVisible);
        }
      } else {
        resetPendingSetext();
      }

      if (capturing) {
        captured.push({
          index: i,
          line,
          kind: info.kind,
          inList: state.listStack.length > 0,
          listIndent: state.listStack.length > 0 ? state.listStack[state.listStack.length - 1] : 0,
          blockquoteDepth: info.blockquoteDepth ?? 0,
        });
      }
    }
  }

  if (!capturing) return null;

  function guardStandaloneHtmlAfterDroppedDef(line, bqDepth, listIndent) {
    const split = splitContainerPrefix(line, bqDepth, listIndent);
    if (!split) return line;
    const expanded = expandLeadingTabs(split.content, split.startCol);
    if (
      isStandaloneCompleteHtmlTag(expanded) &&
      !matchHtmlBlockStart(expanded, { allowType7: false })
    ) {
      // Prevent a paragraph-continuing Type 7 HTML tag (e.g. `<img>`) from
      // starting an HTML block once the preceding reference definition is dropped.
      return `${line.trimEnd()}${['<!--', '-->'].join(' ')}`;
    }
    return line;
  }

  function normalizeParagraphLineAfterDroppedDef(entry, droppedEntry) {
    if (
      !entry ||
      !droppedEntry ||
      entry.line.trim() === '' ||
      (entry.kind !== 'prose' && entry.kind !== 'comment')
    ) {
      return entry ? entry.line : '';
    }
    const entryListIndent = entry.listIndent ?? 0;
    const droppedListIndent = droppedEntry.listIndent ?? 0;
    if (
      entry.blockquoteDepth < droppedEntry.blockquoteDepth ||
      (entry.blockquoteDepth === droppedEntry.blockquoteDepth &&
        entryListIndent < droppedListIndent)
    ) {
      // Lazy continuation line following a dropped definition inside a list or
      // blockquote: re-attach the dropped container's prefix so removing the
      // definition does not move the paragraph out of the list item or quote.
      if (isParagraphInterruptingLine(entry.line, entry.blockquoteDepth, entryListIndent)) {
        return entry.line;
      }
      const stripped = splitContainerPrefix(entry.line, entry.blockquoteDepth, entryListIndent);
      const body = stripped
        ? stripped.content.replace(/^[ \t]+/, '')
        : entry.line.replace(/^[ \t]+/, '');
      const bqPrefix = '> '.repeat(droppedEntry.blockquoteDepth);
      if ((droppedEntry.nestedBqPreIndent ?? 0) > 0) {
        const prePad = ' '.repeat(droppedEntry.nestedBqPreIndent);
        const innerPad = ' '.repeat(droppedEntry.nestedBqInnerIndent ?? 0);
        const reattached = `${prePad}${bqPrefix}${innerPad}${body}`;
        const innerSplit = splitContainerPrefix(
          `${bqPrefix}${innerPad}${body}`,
          droppedEntry.blockquoteDepth,
          droppedEntry.nestedBqInnerIndent ?? 0,
        );
        if (
          innerSplit &&
          isStandaloneCompleteHtmlTag(expandLeadingTabs(innerSplit.content, innerSplit.startCol)) &&
          !matchHtmlBlockStart(expandLeadingTabs(innerSplit.content, innerSplit.startCol), {
            allowType7: false,
          })
        ) {
          return `${reattached.trimEnd()}${['<!--', '-->'].join(' ')}`;
        }
        return reattached;
      }
      const listPad = ' '.repeat(droppedListIndent);
      return guardStandaloneHtmlAfterDroppedDef(
        `${bqPrefix}${listPad}${body}`,
        droppedEntry.blockquoteDepth,
        droppedListIndent,
      );
    }
    if (
      entry.blockquoteDepth !== droppedEntry.blockquoteDepth ||
      entryListIndent !== droppedListIndent
    ) {
      return entry.line;
    }
    const split = splitContainerPrefix(entry.line, entry.blockquoteDepth, entryListIndent);
    if (!split) return entry.line;
    const dedentedLine =
      measureLeadingIndent(split.content, split.startCol) >= 4
        ? `${split.prefix}${split.content.replace(/^[ \t]+/, '')}`
        : entry.line;
    return guardStandaloneHtmlAfterDroppedDef(dedentedLine, entry.blockquoteDepth, entryListIndent);
  }

  const keptWinningKeysInSection = new Set();
  const shadowedKeysInSection = new Set();
  const keptFootnoteKeysInSection = new Set();
  const shadowedFootnoteKeysInSection = new Set();
  const nonDefLines = [];
  for (let idx = 0; idx < captured.length; idx += 1) {
    const entry = captured[idx];
    if (defLineIndices.has(entry.index) || footnoteDefLineIndices.has(entry.index)) continue;
    if (keptWinningListDefKeys.has(entry.index)) {
      keptWinningKeysInSection.add(keptWinningListDefKeys.get(entry.index));
    }
    if (shadowedListDefKeys.has(entry.index)) {
      shadowedKeysInSection.add(shadowedListDefKeys.get(entry.index));
    }
    if (keptWinningContainerFootnoteKeys.has(entry.index)) {
      keptFootnoteKeysInSection.add(keptWinningContainerFootnoteKeys.get(entry.index));
    }
    if (shadowedContainerFootnoteKeys.has(entry.index)) {
      shadowedFootnoteKeysInSection.add(shadowedContainerFootnoteKeys.get(entry.index));
    }
    const prevEntry = idx > 0 ? captured[idx - 1] : null;
    const lineOut =
      prevEntry && defLineIndices.has(prevEntry.index)
        ? normalizeParagraphLineAfterDroppedDef(entry, prevEntry)
        : entry.line;
    nonDefLines.push(lineOut);
  }

  let nonDefStart = 0;
  let nonDefEnd = nonDefLines.length;
  while (nonDefStart < nonDefEnd && nonDefLines[nonDefStart].trim() === '') nonDefStart += 1;
  while (nonDefEnd > nonDefStart && nonDefLines[nonDefEnd - 1].trim() === '') nonDefEnd -= 1;
  if (nonDefStart >= nonDefEnd) return null;

  const trimmedNonDef = nonDefLines.slice(nonDefStart, nonDefEnd);
  if (!hasVisibleMarkdownContent(trimmedNonDef)) return null;

  const { referenced: referencedLabels, footnotes: referencedFootnotes } =
    collectReferenceUsage(trimmedNonDef);

  // Transitively collect any footnote definitions referenced by the section (or
  // by other appended footnotes), along with link reference labels they use.
  const resolvedFootnotes = new Set();
  const footnoteQueue = [...referencedFootnotes];
  while (footnoteQueue.length > 0) {
    const fnKey = footnoteQueue.shift();
    if (resolvedFootnotes.has(fnKey) || keptFootnoteKeysInSection.has(fnKey)) continue;
    const fn = allFootnotes.get(fnKey);
    if (!fn) continue;
    resolvedFootnotes.add(fnKey);
    for (const k of fn.winningLinkKeys) keptWinningKeysInSection.add(k);
    for (const k of fn.shadowedLinkKeys) shadowedKeysInSection.add(k);
    const fnUsage = collectReferenceUsage(fn.bodyLines);
    for (const linkKey of fnUsage.referenced) {
      referencedLabels.add(linkKey);
    }
    for (const nestedFnKey of fnUsage.footnotes) {
      if (!resolvedFootnotes.has(nestedFnKey) && !keptFootnoteKeysInSection.has(nestedFnKey)) {
        footnoteQueue.push(nestedFnKey);
      }
    }
  }

  // Keep winning referenced in-section definitions/footnotes in place so
  // removing them never merges adjacent indented code blocks; if an
  // unreferenced/shadowed definition is dropped between two indented code
  // blocks, insert an invisible comment separator to preserve block boundaries.
  const keptFlags = captured.map(({ index }) => {
    if (!defLineIndices.has(index) && !footnoteDefLineIndices.has(index)) return true;
    const defKey = inPlaceWinningDefLines.get(index);
    if (defKey !== undefined && referencedLabels.has(defKey)) {
      keptWinningKeysInSection.add(defKey);
      return true;
    }
    const fnKey = inPlaceWinningFootnoteLines.get(index);
    if (fnKey !== undefined && resolvedFootnotes.has(fnKey)) {
      keptFootnoteKeysInSection.add(fnKey);
      return true;
    }
    return false;
  });

  const bodyLines = [];
  for (let idx = 0; idx < captured.length; idx += 1) {
    if (keptFlags[idx]) {
      bodyLines.push(captured[idx].line);
      continue;
    }
    // Start of a dropped definition/footnote run.
    let runEnd = idx;
    while (runEnd + 1 < captured.length && !keptFlags[runEnd + 1]) {
      runEnd += 1;
    }
    let prevIdx = idx - 1;
    while (prevIdx >= 0 && (!keptFlags[prevIdx] || captured[prevIdx].line.trim() === '')) {
      prevIdx -= 1;
    }
    let nextIdx = runEnd + 1;
    while (
      nextIdx < captured.length &&
      (!keptFlags[nextIdx] || captured[nextIdx].line.trim() === '')
    ) {
      nextIdx += 1;
    }
    if (prevIdx >= 0 && nextIdx < captured.length) {
      const droppedEntry = captured[idx];
      const prevEntry = captured[prevIdx];
      const nextEntry = captured[nextIdx];
      let hadBlankBetween = false;
      for (let b = prevIdx + 1; b < nextIdx; b += 1) {
        if (keptFlags[b] && captured[b].line.trim() === '') {
          hadBlankBetween = true;
          break;
        }
      }
      const minSharedBq = Math.min(prevEntry.blockquoteDepth, nextEntry.blockquoteDepth);
      if (!droppedEntry.inList && (droppedEntry.blockquoteDepth === 0 || minSharedBq === 0)) {
        const wouldMergeIndentedCode =
          prevEntry.kind === 'indented-code' && nextEntry.kind === 'indented-code';
        const wouldMergeOrAttachList =
          prevEntry.inList && (nextEntry.inList || nextEntry.kind === 'indented-code');
        const wouldMergeBlockquotes =
          prevEntry.blockquoteDepth > 0 && nextEntry.blockquoteDepth > 0 && !hadBlankBetween;
        if (wouldMergeIndentedCode || wouldMergeOrAttachList || wouldMergeBlockquotes) {
          bodyLines.push(['<!--', '-->'].join(' '));
        }
      } else if (prevEntry.kind === 'indented-code' && nextEntry.kind === 'indented-code') {
        const bqPrefix = '> '.repeat(droppedEntry.blockquoteDepth);
        const listPad = ' '.repeat(droppedEntry.listIndent ?? 0);
        bodyLines.push(`${bqPrefix}${listPad}${['<!--', '-->'].join(' ')}`);
      }
    }
    if (
      runEnd + 1 < captured.length &&
      keptFlags[runEnd + 1] &&
      defLineIndices.has(captured[runEnd].index)
    ) {
      bodyLines.push(normalizeParagraphLineAfterDroppedDef(captured[runEnd + 1], captured[runEnd]));
      idx = runEnd + 1;
      continue;
    }
    idx = runEnd;
  }

  let start = 0;
  let end = bodyLines.length;
  while (start < end && bodyLines[start].trim() === '') start += 1;
  while (end > start && bodyLines[end - 1].trim() === '') end -= 1;
  if (start >= end) return null;

  const trimmedBody = bodyLines.slice(start, end);
  const { hasUnclosedTrailingBlock } = collectReferenceUsage(trimmedBody);

  const prependedFootnotes = [];
  const appendedFootnotes = [];
  const prependedFootnoteShadowedLinkKeys = new Set();
  for (const [fnKey, fn] of allFootnotes.entries()) {
    if (resolvedFootnotes.has(fnKey) && !keptFootnoteKeysInSection.has(fnKey)) {
      const hasShadowedWinningLink = [...fn.winningLinkKeys].some((k) =>
        shadowedKeysInSection.has(k),
      );
      if (
        shadowedFootnoteKeysInSection.has(fnKey) ||
        hasShadowedWinningLink ||
        hasUnclosedTrailingBlock
      ) {
        prependedFootnotes.push(fn.lines.join('\n'));
        for (const k of fn.shadowedLinkKeys) {
          prependedFootnoteShadowedLinkKeys.add(k);
        }
      } else {
        appendedFootnotes.push(fn.lines.join('\n'));
      }
    }
  }

  const prependedDefs = [];
  const appendedDefs = [];
  for (const [key, defBlock] of allDefs.entries()) {
    if (
      referencedLabels.has(key) &&
      (!keptWinningKeysInSection.has(key) || prependedFootnoteShadowedLinkKeys.has(key))
    ) {
      if (
        prependedFootnoteShadowedLinkKeys.has(key) ||
        shadowedKeysInSection.has(key) ||
        hasUnclosedTrailingBlock
      ) {
        prependedDefs.push(defBlock);
      } else {
        appendedDefs.push(defBlock);
      }
    }
  }

  const parts = [];
  if (prependedDefs.length > 0) parts.push(prependedDefs.join('\n'));
  if (prependedFootnotes.length > 0) parts.push(prependedFootnotes.join('\n\n'));
  parts.push(trimmedBody.join('\n'));
  if (appendedFootnotes.length > 0) parts.push(appendedFootnotes.join('\n\n'));
  if (appendedDefs.length > 0) parts.push(appendedDefs.join('\n'));
  return parts.join('\n\n');
}

/**
 * Return true if `docs/release-notes.md` explicitly describes Nexus release `tag`.
 * Ignores fenced/indented code blocks and HTML comments, checks the `Ferrum Nexus`
 * row (with or without outer pipes) inside `## Supported combination` when present,
 * and otherwise requires the document's first level-1 title heading (`# ...`) to
 * start with `Ferrum Nexus` immediately followed by `tag`.
 */
export function releaseNotesMatchesNexusTag(markdown, tag) {
  const lines = markdown
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const nexusTitlePrefix = /^Ferrum Nexus(?:[ \t]*[—–:-])?[ \t]+(.*)$/i;
  const exactTagAtStart = new RegExp(`^${escapeRegExp(tag)}(?![0-9A-Za-z_+-]|\\.[0-9A-Za-z_-])`);

  // Extract top-level headings (both ATX and Setext), reference definitions,
  // and actual GFM table body rows.
  const events = [];
  const definedLabels = new Set();
  const state = createMarkdownState();
  const pendingSetext = [];
  let inLazyContainerParagraph = false;
  let gfmTablePhase = 0; // 0 = none, 1 = next line is delimiter row, 2 = body rows
  let gfmTableColumns = 0;
  let detailsDepth = 0;
  const detailsSkip = { untilLine: -1, untilCol: 0, codeSpanTicks: 0, inHtmlComment: false };
  let canStartDef = true;

  function resetDetailsInline() {
    detailsSkip.untilLine = -1;
    detailsSkip.untilCol = 0;
    detailsSkip.codeSpanTicks = 0;
    detailsSkip.inHtmlComment = false;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const info = classifyMarkdownLine(lines, i, state);
    if (
      info.inContainer &&
      (info.kind === 'prose' ||
        (info.kind === 'comment' && info.isInlineComment && !info.startedInsideComment))
    ) {
      const containerDef = parseReferenceDefinition(lines, i, canStartDef, info);
      if (containerDef) {
        if (containerDef.key) definedLabels.add(containerDef.key);
        pendingSetext.length = 0;
        inLazyContainerParagraph = false;
        gfmTablePhase = 0;
        state.comment.inComment = false;
        state.comment.codeSpanTicks = 0;
        state.comment.containerIndent = 0;
        state.comment.blockquoteDepth = 0;
        state.comment.preBqIndent = 0;
        state.comment.isType2Block = false;
        i = containerDef.endIndex;
        canStartDef = true;
        state.canStartBlock = false;
        continue;
      }
    }
    if (
      info.kind === 'fence' ||
      info.kind === 'indented-code' ||
      info.kind === 'html-block' ||
      (info.startedInsideComment && !info.isInlineComment) ||
      info.inContainer
    ) {
      if (info.kind === 'html-block' && !info.isRawHtmlBlock && !info.inContainer) {
        detailsSkip.codeSpanTicks = 0;
        detailsDepth = updateDetailsDepth(raw, detailsDepth, {
          isHtmlBlock: true,
          lines,
          lineIndex: i,
          skipState: detailsSkip,
        });
      } else if (info.startedInsideComment && !info.inContainer && info.visibleText.trim() !== '') {
        detailsSkip.inHtmlComment = false;
        detailsDepth = updateDetailsDepth(info.visibleText, detailsDepth, {
          isHtmlBlock: false,
          lines,
          lineIndex: i,
          skipState: detailsSkip,
        });
      } else {
        resetDetailsInline();
      }
      pendingSetext.length = 0;
      gfmTablePhase = 0;
      inLazyContainerParagraph =
        info.inContainer && info.kind === 'prose' && !info.isBlank && !info.isBlockBoundary;
      canStartDef = info.inContainer && info.kind === 'prose' ? state.canStartBlock : true;
      continue;
    }
    const isInlineCommentLine = info.kind === 'comment' && info.isInlineComment;
    if (info.isBlank || (!isInlineCommentLine && info.visibleText.trim() === '')) {
      resetDetailsInline();
      pendingSetext.length = 0;
      inLazyContainerParagraph = false;
      gfmTablePhase = 0;
      canStartDef = true;
      continue;
    }

    if (
      (info.kind === 'prose' ||
        (info.kind === 'comment' && info.isInlineComment && !info.startedInsideComment)) &&
      pendingSetext.length === 0
    ) {
      const def = parseReferenceDefinition(lines, i, canStartDef, info);
      if (def) {
        if (def.key) definedLabels.add(def.key);
        resetDetailsInline();
        pendingSetext.length = 0;
        inLazyContainerParagraph = false;
        gfmTablePhase = 0;
        state.comment.inComment = false;
        state.comment.codeSpanTicks = 0;
        state.comment.containerIndent = 0;
        state.comment.blockquoteDepth = 0;
        state.comment.preBqIndent = 0;
        state.comment.isType2Block = false;
        i = def.endIndex;
        canStartDef = true;
        state.canStartBlock = false;
        continue;
      }
    }

    const setextMatch =
      detailsDepth === 0 &&
      !info.startedInsideComment &&
      !state.comment.inComment &&
      pendingSetext.length > 0
        ? /^ {0,3}(=+|-+)[ \t]*$/.exec(raw)
        : null;
    if (setextMatch) {
      const level = setextMatch[1][0] === '=' ? 1 : 2;
      events.push({ type: 'heading', level, text: pendingSetext.join(' ').trim() });
      resetDetailsInline();
      pendingSetext.length = 0;
      inLazyContainerParagraph = false;
      gfmTablePhase = 0;
      canStartDef = true;
      continue;
    }

    const atxSource = info.unclosedCommentIdx !== -1 ? raw.slice(0, info.unclosedCommentIdx) : raw;
    const atxMatch =
      detailsDepth === 0 && /^ {0,3}#{1,2}(?:[ \t]|$)/.test(raw)
        ? /^ {0,3}(#{1,2})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(atxSource)
        : null;
    if (atxMatch) {
      resetDetailsInline();
      pendingSetext.length = 0;
      inLazyContainerParagraph = false;
      gfmTablePhase = 0;
      events.push({ type: 'heading', level: atxMatch[1].length, text: (atxMatch[2] ?? '').trim() });
      canStartDef = true;
      continue;
    }

    const prevDetailsDepth = detailsDepth;
    if (info.isBlockBoundary) {
      resetDetailsInline();
    }
    detailsDepth = updateDetailsDepth(info.visibleText, detailsDepth, {
      isHtmlBlock: false,
      lines,
      lineIndex: i,
      skipState: detailsSkip,
    });

    if (info.isBlockBoundary) {
      pendingSetext.length = 0;
      inLazyContainerParagraph = false;
      gfmTablePhase = 0;
      events.push({ type: 'line', text: info.visibleText });
      canStartDef = true;
      continue;
    }

    if (gfmTablePhase === 1) {
      gfmTablePhase = 2;
      canStartDef = false;
      continue;
    }
    if (gfmTablePhase === 2) {
      if (prevDetailsDepth === 0 && detailsDepth === 0) {
        events.push({ type: 'table-row', text: raw, columns: gfmTableColumns });
      }
      canStartDef = false;
      continue;
    }

    if (
      prevDetailsDepth === 0 &&
      detailsDepth === 0 &&
      (info.kind === 'prose' ||
        (info.kind === 'comment' &&
          info.isInlineComment &&
          !info.startedInsideComment &&
          !state.comment.inComment)) &&
      !inLazyContainerParagraph &&
      isGfmTableStart(raw, lines[i + 1])
    ) {
      pendingSetext.length = 0;
      gfmTablePhase = 1;
      gfmTableColumns = countGfmTableCells(lines[i + 1]);
      canStartDef = false;
      continue;
    }

    if (
      prevDetailsDepth === 0 &&
      detailsDepth === 0 &&
      (info.kind === 'prose' || isInlineCommentLine) &&
      !inLazyContainerParagraph
    ) {
      pendingSetext.push(raw.trim());
    } else {
      pendingSetext.length = 0;
    }

    events.push({ type: 'line', text: info.visibleText });
    canStartDef = state.canStartBlock;
  }

  let inSupportedCombination = false;
  for (const ev of events) {
    if (ev.type === 'heading') {
      const headingText = extractRenderedInlineText(ev.text, definedLabels);
      inSupportedCombination = ev.level === 2 && /^Supported combination$/i.test(headingText);
      continue;
    }
    if (!inSupportedCombination || ev.type !== 'table-row') continue;
    if (ev.columns < 2) continue;
    const cells = parseGfmTableCells(ev.text).slice(0, ev.columns);
    if (cells.length < 2) continue;
    const componentCell = extractRenderedInlineText(cells[0], definedLabels);
    if (!/^Ferrum Nexus$/i.test(componentCell)) continue;
    const versionCell = extractRenderedInlineText(cells[1], definedLabels);
    return versionCell === tag;
  }

  for (const ev of events) {
    if (ev.type === 'heading' && ev.level === 1) {
      const titleText = extractRenderedInlineText(ev.text, definedLabels);
      const prefixMatch = nexusTitlePrefix.exec(titleText);
      return Boolean(prefixMatch && exactTagAtStart.test(prefixMatch[1]));
    }
  }
  return false;
}

function decodeCommonMarkDestination(value) {
  return value.replace(
    /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&#([0-9]{1,7});|&#[xX]([0-9A-Fa-f]{1,6});|&([A-Za-z][A-Za-z0-9]{1,31});/g,
    (full, escaped, dec, hex, named) => {
      if (escaped !== undefined) return escaped;
      if (dec !== undefined || hex !== undefined) {
        const cp = Number.parseInt(dec ?? hex, dec !== undefined ? 10 : 16);
        if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return '\uFFFD';
        }
        return String.fromCodePoint(cp);
      }
      return HTML5_NAMED_ENTITIES[named] ?? full;
    },
  );
}

function encodePathSegmentPreservingPercent(segment) {
  // `/u` processes full Unicode code points (including astral emoji).
  // `(` and `)` are explicitly percent-encoded (encodeURIComponent leaves them
  // unescaped) and `&` is percent-encoded so literal entity-like filenames
  // (e.g. `R&copy;.md`) are not decoded as HTML character references by Markdown.
  return segment.replace(/%[0-9A-Fa-f]{2}|[^A-Za-z0-9._~:@!$'*+,;=-]/gu, (match) => {
    if (match.length === 3 && match[0] === '%') return match;
    if (match === '(') return '%28';
    if (match === ')') return '%29';
    return encodeURIComponent(match);
  });
}

function encodeInlineUnsafeQueryOrHash(value) {
  // Percent-encode `(` / `)` (breaks inline destinations), whitespace, `<` / `>`
  // (breaks angle-bracketed destinations), `|` (splits GFM table cells when
  // rewritten from escaped `\|` inside table links), and `\` (so trailing
  // decoded backslashes like `&#92;` cannot escape the closing `)` or `>`),
  // then entity-escape `&` as `&amp;` before HTML character-reference syntax
  // (`&amp;`, `&copy;`, `&#58;`) so CommonMark decodes `&amp;` back to literal
  // `&` without decoding the following entity name/code.
  return value
    .replace(/[()<>|\\\s]/g, (ch) => {
      if (ch === '(') return '%28';
      if (ch === ')') return '%29';
      return encodeURIComponent(ch);
    })
    .replace(/&(?=(?:#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});)/g, '&amp;');
}

function rewriteRelativeTarget(
  rawTarget,
  {
    root,
    baseDir,
    serverUrl,
    repo,
    ref,
    isImage = false,
    sourceFile = null,
    forHtml = false,
    alreadyDecoded = false,
    inGfmTableCell = false,
  },
) {
  const effectiveRaw = inGfmTableCell ? rawTarget.replace(/\\\|/g, '|') : rawTarget;
  const trimmed = effectiveRaw.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  const isAngleBracketed = !forHtml && trimmed.startsWith('<') && trimmed.endsWith('>');
  const unwrapped = forHtml
    ? (alreadyDecoded ? trimmed : decodeHtmlEntitiesOnly(trimmed, { html5Numeric: true }))
        .replace(/[\t\r\n]/g, '')
        .replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '')
    : decodeCommonMarkDestination(
        isAngleBracketed ? trimmed.slice(1, -1).replace(/^[ \t]+|[ \t]+$/g, '') : trimmed,
      );
  if (
    (!unwrapped && isImage) ||
    unwrapped.startsWith('//') ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(unwrapped)
  ) {
    return rawTarget;
  }

  const encodeQueryOrHash = (value) =>
    forHtml
      ? value.replace(/[\s"'<>\\|]/g, (ch) => encodeURIComponent(ch))
      : encodeInlineUnsafeQueryOrHash(value);

  const baseUrl = serverUrl.replace(/\/+$/, '');
  const hashIdx = unwrapped.indexOf('#');
  const withoutHash = hashIdx === -1 ? unwrapped : unwrapped.slice(0, hashIdx);
  const hash = hashIdx === -1 ? '' : encodeQueryOrHash(unwrapped.slice(hashIdx));
  const queryIdx = withoutHash.indexOf('?');
  const pathPart = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  const query = queryIdx === -1 ? '' : encodeQueryOrHash(withoutHash.slice(queryIdx));

  if (!pathPart) {
    // Fragment-only (`#anchor`) and query-only (`?plain=1#L12`) references resolve
    // against the commit-pinned source file on GitHub (Release pages omit heading
    // IDs and live at `/releases/tag/...` rather than the source file's URL).
    if (!sourceFile) return rawTarget;
    const kind = isImage ? 'raw' : 'blob';
    const encodedSource = sourceFile.split('/').map(encodePathSegmentPreservingPercent).join('/');
    const rewritten = `${baseUrl}/${repo}/${kind}/${encodeURIComponent(ref)}/${encodedSource}${query}${hash}`;
    return isAngleBracketed ? `<${rewritten}>` : rewritten;
  }

  const normalized = pathPart.startsWith('/')
    ? posix.normalize(pathPart.slice(1))
    : posix.normalize(baseDir ? `${baseDir}/${pathPart}` : pathPart);

  if (!normalized || normalized === '..' || normalized.startsWith('../')) {
    if (!normalized) return rawTarget;
    // GitHub's repository Markdown renderer resolves links that traverse above
    // the repo root (such as `/../main/docs/operations.md` or
    // `../../main/docs/operations.md`) against the source file's GitHub URL
    // (`/<owner>/<repo>/(blob|raw)/<ref>/<baseDir>/`), supporting cross-branch
    // and repo-scoped links (such as `/../../issues/123`).
    const kind = isImage ? 'raw' : 'blob';
    const encodedBase = baseDir
      ? `${baseDir.split('/').map(encodePathSegmentPreservingPercent).join('/')}/`
      : '';
    const refBase = `${baseUrl}/${repo}/${kind}/${encodeURIComponent(ref)}/`;
    const sourceBase = pathPart.startsWith('/') ? refBase : `${refBase}${encodedBase}`;
    const rawRelative = pathPart.startsWith('/') ? pathPart.slice(1) : pathPart;
    const encodedRelative = rawRelative
      .split('/')
      .map((seg) => (seg === '.' || seg === '..' ? seg : encodePathSegmentPreservingPercent(seg)))
      .join('/');
    try {
      const baseOrigin = new URL(baseUrl).origin;
      const resolvedUrl = new URL(encodedRelative, sourceBase);
      if (
        resolvedUrl.origin === baseOrigin &&
        resolvedUrl.pathname.startsWith(`/${repo}/`) &&
        resolvedUrl.pathname.length > repo.length + 2
      ) {
        const rewritten = `${resolvedUrl.origin}${resolvedUrl.pathname}${query}${hash}`;
        return isAngleBracketed ? `<${rewritten}>` : rewritten;
      }
    } catch {
      // Leave malformed URLs unchanged.
    }
    return rawTarget;
  }

  if (normalized === '.') {
    const rootTree = `${baseUrl}/${repo}/tree/${encodeURIComponent(ref)}${query}${hash}`;
    return isAngleBracketed ? `<${rootTree}>` : rootTree;
  }

  let fsPath = normalized;
  try {
    fsPath = decodeURIComponent(normalized);
  } catch {
    // Keep raw path when percent sequences are malformed.
  }
  const fullPath = join(root, fsPath);
  const isDir = existsSync(fullPath) && statSync(fullPath).isDirectory();
  const kind = isDir ? 'tree' : isImage ? 'raw' : 'blob';
  const encodedPath = normalized.split('/').map(encodePathSegmentPreservingPercent).join('/');
  const rewritten = `${baseUrl}/${repo}/${kind}/${encodeURIComponent(ref)}/${encodedPath}${query}${hash}`;
  return isAngleBracketed ? `<${rewritten}>` : rewritten;
}

function skipInlineWhitespace(text, idx, allowBlockquoteContinuation = false) {
  let j = idx;
  while (j < text.length) {
    if (text[j] === ' ' || text[j] === '\t' || text[j] === '\r') {
      j += 1;
      continue;
    }
    if (text[j] === '\n') {
      j += 1;
      if (allowBlockquoteContinuation) {
        while (j < text.length) {
          const m = /^[ \t]*>[ \t]?/.exec(text.slice(j));
          if (!m) break;
          j += m[0].length;
        }
      }
      continue;
    }
    break;
  }
  return j;
}

/**
 * Parse an inline link's `(dest [optional title])` starting at `openParenIdx` (`(`).
 * Properly skips quoted/parenthesized titles (so an unmatched `(` inside a quoted
 * title does not break matching) and blockquote continuation markers across
 * wrapped lines, returning `{ targetStart, targetEnd, closeIdx }` or `null`.
 */
function parseInlineLinkTail(text, openParenIdx, { allowBlockquoteContinuation = false } = {}) {
  let j = skipInlineWhitespace(text, openParenIdx + 1, allowBlockquoteContinuation);
  const targetStart = j;

  if (text[j] === '<') {
    j += 1;
    while (j < text.length && text[j] !== '>' && text[j] !== '\n') {
      if (text[j] === '\\' && j + 1 < text.length) {
        j += 2;
        continue;
      }
      j += 1;
    }
    if (j >= text.length || text[j] !== '>') return null;
    j += 1;
  } else {
    let depth = 0;
    while (j < text.length) {
      const ch = text[j];
      if (ch === '\\' && j + 1 < text.length) {
        j += 2;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        if (depth === 0) break;
        depth -= 1;
      } else if (/[ \t\r\n]/.test(ch)) {
        break;
      }
      j += 1;
    }
  }

  const targetEnd = j;
  if (targetEnd <= targetStart) {
    // CommonMark §6.3 allows empty inline destinations such as `[Changelog]()` or `[Space]( )`.
    if (text[j] === ')') {
      return { targetStart, targetEnd, closeIdx: j };
    }
    return null;
  }

  let k = skipInlineWhitespace(text, targetEnd, allowBlockquoteContinuation);
  const hadWhitespace = k > targetEnd;

  if (hadWhitespace && (text[k] === '"' || text[k] === "'" || text[k] === '(')) {
    const opener = text[k];
    const closer = opener === '(' ? ')' : opener;
    k += 1;
    while (k < text.length && text[k] !== closer) {
      if (text[k] === '\\' && k + 1 < text.length) {
        k += 2;
        continue;
      }
      if (opener === '(' && text[k] === '(') return null;
      k += 1;
    }
    if (k >= text.length || text[k] !== closer) return null;
    k += 1;
    k = skipInlineWhitespace(text, k, allowBlockquoteContinuation);
  }

  if (text[k] !== ')') return null;
  return { targetStart, targetEnd, closeIdx: k };
}

const HTML_URL_ATTRS = {
  img: { src: true, srcset: true },
  source: { src: true, srcset: true },
  video: { src: true, poster: true },
  audio: { src: true },
  a: { href: false },
};

function stripHtmlContainerContinuations(rawVal, blockquoteDepth, listIndent = 0) {
  if ((blockquoteDepth <= 0 && listIndent <= 0) || !rawVal.includes('\n')) return rawVal;
  const parts = rawVal.split('\n');
  for (let p = 1; p < parts.length; p += 1) {
    let rest = parts[p];
    for (let d = 0; d < blockquoteDepth; d += 1) {
      const m = /^[ \t]*>[ \t]?/.exec(rest);
      if (!m) break;
      rest = rest.slice(m[0].length);
    }
    if (listIndent > 0) {
      const leading = measureLeadingIndent(rest);
      if (leading > 0) {
        rest = stripLeadingColumns(rest, Math.min(leading, listIndent));
      }
    }
    parts[p] = rest;
  }
  return parts.join('\n');
}

function escapeHtmlAttrValue(value, quote) {
  let out = value.replace(/&/g, '&amp;');
  if (quote === '"') out = out.replace(/"/g, '&quot;');
  else if (quote === "'") out = out.replace(/'/g, '&#39;');
  return out;
}

function rewriteHtmlSrcsetValue(rawValue, quote, ctx) {
  const decoded = decodeHtmlEntitiesOnly(rawValue, { html5Numeric: true });
  let changed = false;
  let i = 0;
  let out = '';
  while (i < decoded.length) {
    const wsStart = i;
    while (i < decoded.length && /[ \t\r\n,]/.test(decoded[i])) i += 1;
    out += decoded.slice(wsStart, i);
    if (i >= decoded.length) break;

    const urlStart = i;
    while (i < decoded.length && !/[ \t\r\n]/.test(decoded[i])) i += 1;
    let urlEnd = i;
    // Per HTML5 srcset parsing: a trailing comma with no descriptor terminates the candidate.
    while (urlEnd > urlStart && decoded[urlEnd - 1] === ',') urlEnd -= 1;
    const rawUrl = decoded.slice(urlStart, urlEnd);
    const trailingCommas = decoded.slice(urlEnd, i);
    const rewritten = rewriteRelativeTarget(rawUrl, {
      ...ctx,
      isImage: true,
      forHtml: true,
      alreadyDecoded: true,
    });
    if (rewritten !== rawUrl) changed = true;
    out += rewritten + trailingCommas;

    if (trailingCommas.length === 0) {
      const descStart = i;
      while (i < decoded.length && decoded[i] !== ',') i += 1;
      out += decoded.slice(descStart, i);
    }
  }
  return {
    changed,
    value: changed ? escapeHtmlAttrValue(out, quote) : rawValue,
  };
}

function rewriteHtmlTagAttributes(tag, ctx, { blockquoteDepth = 0, listIndent = 0 } = {}) {
  if (
    !tag.startsWith('<') ||
    tag.length < 3 ||
    tag[1] === '/' ||
    tag[1] === '!' ||
    tag[1] === '?'
  ) {
    return tag;
  }
  const nameMatch = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(tag);
  if (!nameMatch) return tag;
  const tagName = nameMatch[1].toLowerCase();
  const attrMap = HTML_URL_ATTRS[tagName];
  if (!attrMap) return tag;

  let out = nameMatch[0];
  let i = nameMatch[0].length;
  while (i < tag.length) {
    const wsStart = i;
    i = skipHtmlTagWhitespace(tag, i, blockquoteDepth);
    out += tag.slice(wsStart, i);
    if (i >= tag.length) break;
    if (tag[i] === '>' || (tag[i] === '/' && tag[i + 1] === '>')) {
      out += tag.slice(i);
      break;
    }

    const attrStart = i;
    if (!/[A-Za-z_:]/.test(tag[i])) {
      out += tag.slice(i);
      break;
    }
    i += 1;
    while (i < tag.length && /[A-Za-z0-9_.:-]/.test(tag[i])) i += 1;
    const attrName = tag.slice(attrStart, i).toLowerCase();
    out += tag.slice(attrStart, i);

    const eqWsStart = i;
    i = skipHtmlTagWhitespace(tag, i, blockquoteDepth);
    if (tag[i] !== '=') {
      out += tag.slice(eqWsStart, i);
      continue;
    }
    i += 1;
    i = skipHtmlTagWhitespace(tag, i, blockquoteDepth);
    out += tag.slice(eqWsStart, i);

    const isUrlAttr = Object.prototype.hasOwnProperty.call(attrMap, attrName);
    const isImage = isUrlAttr ? attrMap[attrName] : false;

    if (tag[i] === '"' || tag[i] === "'") {
      const quote = tag[i];
      const closeQuote = tag.indexOf(quote, i + 1);
      if (closeQuote === -1) {
        out += tag.slice(i);
        break;
      }
      const rawVal = tag.slice(i + 1, closeQuote);
      if (isUrlAttr) {
        const cleanedVal = stripHtmlContainerContinuations(rawVal, blockquoteDepth, listIndent);
        if (attrName === 'srcset') {
          const res = rewriteHtmlSrcsetValue(cleanedVal, quote, ctx);
          const finalVal =
            res.changed && blockquoteDepth > 0 && rawVal.includes('\n')
              ? res.value.replace(/[ \t]*\r?\n[ \t]*/g, ' ').trim()
              : res.changed
                ? res.value
                : rawVal;
          out += quote + finalVal + quote;
        } else {
          const rewritten = rewriteRelativeTarget(cleanedVal, { ...ctx, isImage, forHtml: true });
          out +=
            quote +
            (rewritten !== cleanedVal ? escapeHtmlAttrValue(rewritten, quote) : rawVal) +
            quote;
        }
      } else {
        out += tag.slice(i, closeQuote + 1);
      }
      i = closeQuote + 1;
    } else {
      const valStart = i;
      while (i < tag.length && !/[\s"'=<>`]/.test(tag[i])) i += 1;
      const rawVal = tag.slice(valStart, i);
      if (isUrlAttr && rawVal) {
        if (attrName === 'srcset') {
          const res = rewriteHtmlSrcsetValue(rawVal, '"', ctx);
          out += res.changed ? `"${res.value}"` : rawVal;
        } else {
          const rewritten = rewriteRelativeTarget(rawVal, { ...ctx, isImage, forHtml: true });
          out += rewritten !== rawVal ? `"${escapeHtmlAttrValue(rewritten, '"')}"` : rawVal;
        }
      } else {
        out += rawVal;
      }
    }
  }
  if (tag.includes('\n') && !out.includes('\n')) {
    // Preserve the multiline tag boundary so rewriting a split attribute value
    // never collapses an inline HTML tag into a standalone single-line tag that
    // starts a CommonMark §4.6 Type 7 HTML block and swallows following Markdown.
    let contPrefix = '';
    if (blockquoteDepth > 0) {
      const afterNl = tag.slice(tag.indexOf('\n') + 1);
      let p = 0;
      let matchedDepth = 0;
      while (matchedDepth < blockquoteDepth) {
        const m = /^[ \t]*>[ \t]?/.exec(afterNl.slice(p));
        if (!m) break;
        p += m[0].length;
        matchedDepth += 1;
      }
      contPrefix =
        matchedDepth === blockquoteDepth ? afterNl.slice(0, p) : '> '.repeat(blockquoteDepth);
    } else if (listIndent > 0) {
      contPrefix = ' '.repeat(listIndent);
    }
    out = out.replace(/^(<[A-Za-z][A-Za-z0-9-]*)[ \t]+/, `$1\n${contPrefix}`);
  }
  return out;
}

function rewriteHtmlBlockText(blockText, ctx, { blockquoteDepth = 0, listIndent = 0 } = {}) {
  let out = '';
  let i = 0;
  while (i < blockText.length) {
    if (blockText.startsWith('<!--', i)) {
      const closeIdx = blockText.indexOf('-->', i + 4);
      if (closeIdx !== -1) {
        out += blockText.slice(i, closeIdx + 3);
        i = closeIdx + 3;
        continue;
      }
      out += blockText.slice(i);
      break;
    }
    if (blockText[i] === '<') {
      const tagEnd = findInlineHtmlTagEnd(blockText, i, { blockquoteDepth });
      if (tagEnd !== -1) {
        const tag = blockText.slice(i, tagEnd + 1);
        const rawTextTag = /^<(script|style|textarea)(?:[ \t\r\n/>]|$)/i.exec(tag);
        if (rawTextTag) {
          const closePrefix = `</${rawTextTag[1].toLowerCase()}`;
          const lowerBlock = blockText.toLowerCase();
          let searchPos = tagEnd + 1;
          let closeEndPos = -1;
          while (searchPos < blockText.length) {
            const idx = lowerBlock.indexOf(closePrefix, searchPos);
            if (idx === -1) break;
            const k = skipHtmlTagWhitespace(blockText, idx + closePrefix.length, blockquoteDepth);
            if (blockText[k] === '>') {
              closeEndPos = k + 1;
              break;
            }
            searchPos = idx + closePrefix.length;
          }
          if (closeEndPos !== -1) {
            out += blockText.slice(i, closeEndPos);
            i = closeEndPos;
            continue;
          }
          out += blockText.slice(i);
          break;
        }
        out += rewriteHtmlTagAttributes(tag, ctx, { blockquoteDepth, listIndent });
        i = tagEnd + 1;
        continue;
      }
    }
    out += blockText[i];
    i += 1;
  }
  return out;
}

function normalizeLabelWithContext(
  rawLabel,
  { allowBlockquoteContinuation = false, inGfmTableCell = false } = {},
) {
  if (!rawLabel) return '';
  let cleaned = allowBlockquoteContinuation ? rawLabel.replace(/\n(?:[ \t]*>)+/g, '\n') : rawLabel;
  if (inGfmTableCell) {
    cleaned = cleaned.replace(/\\\|/g, '|');
  }
  return normalizeLabel(cleaned);
}

/**
 * Return true if `text` contains a bracketed Markdown link (inline link or
 * defined reference link, including one nested inside an image's alt text).
 * Per CommonMark §6.5, links may not contain other bracketed links, so an
 * outer `[...](target)` whose label contains a link renders `(target)` as
 * literal text and must not be rewritten into a bare URL that GFM autolinks.
 */
function containsMarkdownLink(
  text,
  definedLabels,
  { allowBlockquoteContinuation = false, blockquoteDepth = 0, inGfmTableCell = false } = {},
) {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(text, i + ticks, ticks);
      i = closeIdx !== -1 ? closeIdx + ticks : i + ticks;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const closeIdx = text.indexOf('-->', i + 4);
      if (closeIdx !== -1) {
        i = closeIdx + 3;
        continue;
      }
      i += 4;
      continue;
    }
    if (ch === '<') {
      const autolinkEnd = findAutolinkEnd(text, i);
      if (autolinkEnd !== -1) {
        i = autolinkEnd + 1;
        continue;
      }
      const htmlTagEnd = findInlineHtmlTagEnd(text, i, { blockquoteDepth });
      if (htmlTagEnd !== -1) {
        i = htmlTagEnd + 1;
        continue;
      }
    }
    if (ch === 'h' || ch === 'H' || ch === 'w' || ch === 'W') {
      const bareAutolinkEnd = findGfmBareAutolinkEnd(text, i);
      if (bareAutolinkEnd !== -1) {
        i = bareAutolinkEnd + 1;
        continue;
      }
    }
    if (ch === '[') {
      const isImg = isUnescapedBangBefore(text, i);
      const close = findMatchingBracket(text, i, {
        allowNested: true,
        allowBlockquoteContinuation,
      });
      if (close !== -1) {
        const inner = text.slice(i + 1, close);
        const next = text[close + 1];
        if (next === '(') {
          const tail = parseInlineLinkTail(text, close + 1, {
            allowBlockquoteContinuation,
          });
          if (tail) {
            if (!isImg) return true;
            if (
              inner.includes('[') &&
              containsMarkdownLink(inner, definedLabels, {
                allowBlockquoteContinuation,
                blockquoteDepth,
                inGfmTableCell,
              })
            ) {
              return true;
            }
            i = tail.closeIdx + 1;
            continue;
          }
        }
        if (next === '[') {
          const secondClose = findMatchingBracket(text, close + 1, {
            allowBlockquoteContinuation,
          });
          if (secondClose !== -1) {
            const labelText = text.slice(close + 2, secondClose);
            const hasUnescapedNestedBracket =
              findMatchingBracket(text, i, { allowBlockquoteContinuation }) !== close;
            if (
              !FOOTNOTE_LABEL_PATTERN.test(labelText) &&
              (labelText.length > 0 ||
                (!hasUnescapedNestedBracket && !FOOTNOTE_LABEL_PATTERN.test(inner)))
            ) {
              const rawLabel = labelText.length > 0 ? labelText : inner;
              const norm = normalizeLabelWithContext(rawLabel, {
                allowBlockquoteContinuation,
                inGfmTableCell,
              });
              if (norm && definedLabels && definedLabels.has(norm)) {
                if (!isImg) return true;
                if (
                  labelText.length > 0 &&
                  inner.includes('[') &&
                  containsMarkdownLink(inner, definedLabels, {
                    allowBlockquoteContinuation,
                    blockquoteDepth,
                    inGfmTableCell,
                  })
                ) {
                  return true;
                }
                i = secondClose + 1;
                continue;
              }
            }
          }
        }
        const noNestClose = findMatchingBracket(text, i, { allowBlockquoteContinuation });
        if (
          noNestClose === close &&
          next !== '[' &&
          !FOOTNOTE_LABEL_PATTERN.test(inner) &&
          inner &&
          definedLabels &&
          definedLabels.has(
            normalizeLabelWithContext(inner, {
              allowBlockquoteContinuation,
              inGfmTableCell,
            }),
          )
        ) {
          if (!isImg) return true;
          i = close + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  return false;
}

function rewriteInlineLinksInText(
  text,
  ctx,
  {
    allowBlockquoteContinuation = false,
    blockquoteDepth = 0,
    listIndent = 0,
    inGfmTableCell = false,
  } = {},
) {
  let out = '';
  let i = 0;

  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (text[i] === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(text, i + ticks, ticks);
      if (closeIdx !== -1) {
        out += text.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      out += '`'.repeat(ticks);
      i += ticks;
      continue;
    }

    if (text.startsWith('<!--', i)) {
      const closeIdx = text.indexOf('-->', i + 4);
      if (closeIdx !== -1) {
        out += text.slice(i, closeIdx + 3);
        i = closeIdx + 3;
        continue;
      }
      // Unclosed inline `<!--` is literal text; keep rewriting subsequent links.
      out += '<!--';
      i += 4;
      continue;
    }

    if (text[i] === '<') {
      const autolinkEnd = findAutolinkEnd(text, i);
      if (autolinkEnd !== -1) {
        out += text.slice(i, autolinkEnd + 1);
        i = autolinkEnd + 1;
        continue;
      }
      const htmlTagEnd = findInlineHtmlTagEnd(text, i, { blockquoteDepth });
      if (htmlTagEnd !== -1) {
        out += rewriteHtmlTagAttributes(
          text.slice(i, htmlTagEnd + 1),
          { ...ctx, inGfmTableCell },
          { blockquoteDepth, listIndent },
        );
        i = htmlTagEnd + 1;
        continue;
      }
    }

    if (text[i] === 'h' || text[i] === 'H' || text[i] === 'w' || text[i] === 'W') {
      const bareAutolinkEnd = findGfmBareAutolinkEnd(text, i);
      if (bareAutolinkEnd !== -1) {
        out += text.slice(i, bareAutolinkEnd + 1);
        i = bareAutolinkEnd + 1;
        continue;
      }
    }

    if (text[i] === '[') {
      const isImage = isUnescapedBangBefore(text, i);
      const closeBracket = findMatchingBracket(text, i, {
        allowNested: true,
        allowBlockquoteContinuation,
      });
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const tail = parseInlineLinkTail(text, closeBracket + 1, {
          allowBlockquoteContinuation,
        });
        if (tail) {
          const rawInner = text.slice(i + 1, closeBracket);
          if (
            isImage ||
            !rawInner.includes('[') ||
            !containsMarkdownLink(rawInner, ctx.definedLabels, {
              allowBlockquoteContinuation,
              blockquoteDepth,
              inGfmTableCell,
            })
          ) {
            const innerLabel = rewriteInlineLinksInText(rawInner, ctx, {
              allowBlockquoteContinuation,
              blockquoteDepth,
              listIndent,
              inGfmTableCell,
            });
            const rawTarget = text.slice(tail.targetStart, tail.targetEnd);
            const rewritten = rewriteRelativeTarget(rawTarget, {
              ...ctx,
              isImage,
              inGfmTableCell,
            });
            out +=
              `[${innerLabel}]` +
              text.slice(closeBracket + 1, tail.targetStart) +
              rewritten +
              text.slice(tail.targetEnd, tail.closeIdx + 1);
            i = tail.closeIdx + 1;
            continue;
          }
        }
      }
    }

    out += text[i];
    i += 1;
  }

  return out;
}

/**
 * Rewrite repository-relative Markdown links and images (inline, including
 * linked images, multiline destinations across blockquotes, and quoted titles,
 * and CommonMark reference definitions including definitions inside blockquotes
 * and nested lists or starting a list item) to absolute commit-pinned GitHub
 * blob/raw/tree URLs so links and screenshots work on GitHub Releases pages.
 */
export function rewriteRelativeLinks(
  markdown,
  {
    root = process.cwd(),
    baseDir = '',
    serverUrl = 'https://github.com',
    repo,
    ref,
    sourceFile = null,
  },
) {
  if (!repo || !ref) return markdown;
  const lines = markdown.replace(/^\uFEFF/, '').split('\n');
  const ctx = {
    root: resolve(root),
    baseDir,
    serverUrl,
    repo,
    ref,
    sourceFile,
  };
  const refUsage = collectReferenceUsage(lines);
  ctx.definedLabels = refUsage.definedLabels;
  const out = [];
  const proseBuffer = [];
  const htmlBlockBuffer = [];
  let htmlBlockBqDepth = 0;
  let htmlBlockListIndent = 0;
  let proseBqDepth = 0;
  let proseListIndent = 0;
  let gfmTablePhase = 0;
  let tableBqDepth = 0;
  let tableBaseIndent = 0;
  let tableColumns = 0;
  const state = createMarkdownState();
  let canStartDef = true;

  function rewriteGfmTableRow(rawLine) {
    return splitGfmTableRowSegments(rawLine)
      .map((cell) => rewriteInlineLinksInText(cell, ctx, { inGfmTableCell: true }))
      .join('|');
  }

  function flushHtmlBlock() {
    if (htmlBlockBuffer.length === 0) return;
    out.push(
      rewriteHtmlBlockText(htmlBlockBuffer.join('\n'), ctx, {
        blockquoteDepth: htmlBlockBqDepth,
        listIndent: htmlBlockListIndent,
      }),
    );
    htmlBlockBuffer.length = 0;
    htmlBlockBqDepth = 0;
    htmlBlockListIndent = 0;
  }

  function flushProse() {
    if (proseBuffer.length === 0) return;
    out.push(
      rewriteInlineLinksInText(proseBuffer.join('\n'), ctx, {
        allowBlockquoteContinuation: proseBqDepth > 0,
        blockquoteDepth: proseBqDepth,
        listIndent: proseListIndent,
      }),
    );
    proseBuffer.length = 0;
    proseBqDepth = 0;
    proseListIndent = 0;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const info = classifyMarkdownLine(lines, i, state);
    if (info.kind === 'html-block' && (!info.isRawHtmlBlock || info.isPreHtmlBlock)) {
      flushProse();
      gfmTablePhase = 0;
      const blockListIndent =
        info.nestedBqPreIndent > 0 ? info.nestedBqInnerIndent : info.containerBaseIndent;
      if (
        htmlBlockBuffer.length > 0 &&
        (info.blockquoteDepth !== htmlBlockBqDepth || blockListIndent !== htmlBlockListIndent)
      ) {
        flushHtmlBlock();
      }
      if (htmlBlockBuffer.length === 0) {
        htmlBlockBqDepth = info.blockquoteDepth;
        htmlBlockListIndent = blockListIndent;
      }
      htmlBlockBuffer.push(line);
      if (!state.htmlBlock) {
        flushHtmlBlock();
      }
      canStartDef = true;
      continue;
    }
    flushHtmlBlock();
    if (info.kind === 'fence' || info.kind === 'indented-code' || info.kind === 'html-block') {
      flushProse();
      gfmTablePhase = 0;
      out.push(line);
      canStartDef = true;
      continue;
    }

    if (
      info.kind === 'prose' ||
      (info.kind === 'comment' && info.isInlineComment && !info.startedInsideComment)
    ) {
      const def = parseReferenceDefinition(lines, i, canStartDef, info);
      if (def) {
        flushProse();
        gfmTablePhase = 0;
        const isImageDef = refUsage.imageLabels.has(def.key);
        const defCtx = { ...ctx, isImage: isImageDef };
        for (let j = i; j < def.destLineIdx; j += 1) {
          out.push(lines[j]);
        }
        if (def.destLineIdx === def.headerEndLineIdx) {
          const afterColon = def.headerSplit.content.slice(def.headerContentUpToColon.length);
          const parsedDest = parseRefDefDestination(afterColon);
          out.push(
            parsedDest
              ? `${def.headerSplit.prefix}${def.headerContentUpToColon}${parsedDest.leadingWs}${rewriteRelativeTarget(parsedDest.dest, defCtx)}${parsedDest.rest}`
              : lines[def.destLineIdx],
          );
        } else {
          const nextSplit = def.destSplit;
          const nextDest = nextSplit ? parseRefDefDestination(nextSplit.content) : null;
          out.push(
            nextDest
              ? `${nextSplit.prefix}${nextDest.leadingWs}${rewriteRelativeTarget(nextDest.dest, defCtx)}${nextDest.rest}`
              : lines[def.destLineIdx],
          );
        }
        for (let j = def.destLineIdx + 1; j <= def.endIndex; j += 1) {
          out.push(lines[j]);
        }
        state.comment.inComment = false;
        state.comment.codeSpanTicks = 0;
        state.comment.containerIndent = 0;
        state.comment.blockquoteDepth = 0;
        state.comment.preBqIndent = 0;
        state.comment.isType2Block = false;
        i = def.endIndex;
        canStartDef = true;
        state.canStartBlock = false;
        continue;
      }
    }

    if (info.kind === 'comment') {
      if (info.isInlineComment) {
        const canBeTableRow = !info.startedInsideComment && !state.comment.inComment;
        if (canBeTableRow && gfmTablePhase === 2) {
          const strippedRow =
            !info.matchedListMarker &&
            !info.isFootnoteDefStart &&
            info.blockquoteDepth === tableBqDepth
              ? stripContainerForTableCheck(line, tableBqDepth, tableBaseIndent)
              : null;
          if (strippedRow !== null) {
            out.push(rewriteGfmTableRow(line));
            state.comment.codeSpanTicks = 0;
            canStartDef = false;
            continue;
          }
          gfmTablePhase = 0;
        } else {
          gfmTablePhase = 0;
        }
        if (info.matchedListMarker || info.isFootnoteDefStart) {
          flushProse();
        }
        if (canBeTableRow && i + 1 < lines.length && !info.isFootnoteDefStart) {
          const rowBq = info.blockquoteDepth;
          const rowBase = info.matchedListMarker
            ? info.listContentIndent
            : info.containerBaseIndent;
          const headerCandidate = stripReferenceUsageLinePrefix(line, info);
          const delimCandidate = stripContainerForTableCheck(lines[i + 1], rowBq, rowBase);
          if (delimCandidate !== null && isGfmTableStart(headerCandidate, delimCandidate)) {
            flushProse();
            out.push(rewriteGfmTableRow(line));
            gfmTablePhase = 1;
            tableBqDepth = rowBq;
            tableBaseIndent = rowBase;
            state.comment.codeSpanTicks = 0;
            canStartDef = false;
            continue;
          }
        }
        if (proseBuffer.length === 0) {
          proseBqDepth = info.blockquoteDepth;
        } else if (info.blockquoteDepth > proseBqDepth) {
          flushProse();
          proseBqDepth = info.blockquoteDepth;
        }
        proseBuffer.push(line);
        canStartDef = false;
        continue;
      }
      gfmTablePhase = 0;
      if (info.visibleText.trim() === '') {
        flushProse();
        out.push(line);
        canStartDef = true;
        continue;
      }

      if (!info.startedInsideComment) {
        if (proseBuffer.length === 0) proseBqDepth = info.blockquoteDepth;
        if (info.unclosedCommentIdx !== -1) {
          proseBuffer.push(line.slice(0, info.unclosedCommentIdx));
          flushProse();
          out[out.length - 1] += line.slice(info.unclosedCommentIdx);
        } else {
          proseBuffer.push(line);
          flushProse();
        }
        canStartDef = true;
        continue;
      }

      flushProse();
      const closeIdx = line.indexOf('-->');
      if (closeIdx === -1) {
        out.push(line);
        canStartDef = true;
        continue;
      }
      const commentHead = line.slice(0, closeIdx + 3);
      const rest = line.slice(closeIdx + 3);
      if (info.unclosedCommentIdx !== -1 && info.unclosedCommentIdx >= closeIdx + 3) {
        const relUnclosed = info.unclosedCommentIdx - (closeIdx + 3);
        out.push(
          commentHead +
            rewriteInlineLinksInText(rest.slice(0, relUnclosed), ctx) +
            rest.slice(relUnclosed),
        );
      } else {
        out.push(commentHead + rewriteInlineLinksInText(rest, ctx));
      }
      canStartDef = true;
      continue;
    }

    if (info.isBlank) {
      flushProse();
      gfmTablePhase = 0;
      out.push(line);
      canStartDef = true;
      continue;
    }

    if (info.isBlockBoundary) {
      flushProse();
      gfmTablePhase = 0;
      out.push(
        rewriteInlineLinksInText(line, ctx, {
          allowBlockquoteContinuation: info.blockquoteDepth > 0,
          blockquoteDepth: info.blockquoteDepth,
        }),
      );
      canStartDef = true;
      continue;
    }

    if (gfmTablePhase === 1) {
      out.push(line);
      gfmTablePhase = 2;
      state.comment.codeSpanTicks = 0;
      canStartDef = false;
      continue;
    }
    if (gfmTablePhase === 2) {
      const strippedRow =
        !info.matchedListMarker && !info.isFootnoteDefStart && info.blockquoteDepth === tableBqDepth
          ? stripContainerForTableCheck(line, tableBqDepth, tableBaseIndent)
          : null;
      if (strippedRow !== null) {
        out.push(rewriteGfmTableRow(line));
        state.comment.codeSpanTicks = 0;
        canStartDef = false;
        continue;
      }
      gfmTablePhase = 0;
    }

    if (info.matchedListMarker || info.isFootnoteDefStart) {
      flushProse();
    }

    if (i + 1 < lines.length && !info.isFootnoteDefStart) {
      const rowBq = info.blockquoteDepth;
      const rowBase = info.matchedListMarker ? info.listContentIndent : info.containerBaseIndent;
      const headerCandidate = stripReferenceUsageLinePrefix(line, info);
      const delimCandidate = stripContainerForTableCheck(lines[i + 1], rowBq, rowBase);
      if (delimCandidate !== null && isGfmTableStart(headerCandidate, delimCandidate)) {
        flushProse();
        out.push(rewriteGfmTableRow(line));
        gfmTablePhase = 1;
        tableBqDepth = rowBq;
        tableBaseIndent = rowBase;
        state.comment.codeSpanTicks = 0;
        canStartDef = false;
        continue;
      }
    }

    const lineListIndent = info.matchedListMarker
      ? info.listContentIndent
      : info.nestedBqPreIndent > 0
        ? info.nestedBqInnerIndent
        : info.containerBaseIndent;
    if (proseBuffer.length === 0) {
      proseBqDepth = info.blockquoteDepth;
      proseListIndent = lineListIndent;
    } else if (info.blockquoteDepth > proseBqDepth) {
      // Entering a deeper blockquote interrupts the enclosing paragraph.
      flushProse();
      proseBqDepth = info.blockquoteDepth;
      proseListIndent = lineListIndent;
    }
    proseBuffer.push(line);
    canStartDef = state.canStartBlock;
  }

  flushHtmlBlock();
  flushProse();
  return out.join('\n');
}

function trimBlankLines(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start += 1;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end).join('\n');
}

export const GITHUB_RELEASE_BODY_MAX_CHARS = 125_000;

function sliceSurrogateSafe(str, maxLen) {
  if (maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  let end = maxLen;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

function collectDefinitionsInMarkdown(lines) {
  const defs = new Map();
  const footnotes = new Map();
  const atomicRanges = [];
  const state = createMarkdownState();
  let canStartDef = true;
  for (let i = 0; i < lines.length; i += 1) {
    const info = classifyMarkdownLine(lines, i, state);
    const canCheckCommentDef =
      info.kind === 'comment' && info.isInlineComment && !info.startedInsideComment && canStartDef;
    if (info.kind !== 'prose' && !canCheckCommentDef) {
      canStartDef = info.kind === 'comment' && info.isInlineComment ? false : true;
      continue;
    }
    if (info.kind === 'prose' && info.isFootnoteDefStart) {
      const isTopLevel =
        info.blockquoteDepth === 0 && info.containerBaseIndent === 0 && !info.matchedListMarker;
      const fn = parseFootnoteDefinition(
        lines,
        i,
        isTopLevel
          ? {}
          : {
              blockquoteDepth: info.blockquoteDepth,
              containerBaseIndent: info.footnoteEnclosingIndent ?? 0,
              nestedBqPreIndent: info.nestedBqPreIndent,
              lineContent: info.lineContent,
              listFrames: info.footnoteListFrames,
              outerListFrames: info.footnoteOuterListFrames,
            },
      );
      if (fn) {
        if (fn.endIndex > fn.startIndex) {
          atomicRanges.push([fn.startIndex, fn.endIndex]);
        }
        if (!footnotes.has(fn.key)) {
          footnotes.set(fn.key, fn);
        }
        const fnSubState = createMarkdownState();
        let fnCanStartDef = true;
        for (let k = 0; k < fn.bodyLines.length; k += 1) {
          const subInfo = classifyMarkdownLine(fn.bodyLines, k, fnSubState);
          if (subInfo.kind !== 'prose') {
            fnCanStartDef = true;
            continue;
          }
          const subDef = parseReferenceDefinition(fn.bodyLines, k, fnCanStartDef, subInfo);
          if (subDef) {
            if (subDef.key && !defs.has(subDef.key)) {
              defs.set(subDef.key, {
                text: subDef.lines.join('\n'),
                startIndex: i,
                fromFootnoteKey: fn.key,
              });
            }
            k = subDef.endIndex;
            fnCanStartDef = true;
            fnSubState.canStartBlock = true;
            continue;
          }
          fnCanStartDef = fnSubState.canStartBlock;
        }
        if (isTopLevel) {
          i = fn.endIndex;
          state.listStack.length = 0;
          state.listDelims.length = 0;
          state.inIndentedCode = false;
          state.canStartBlock = true;
          state.comment.codeSpanTicks = 0;
          canStartDef = true;
          continue;
        }
      }
    }
    const def = parseReferenceDefinition(lines, i, canStartDef, info);
    if (def) {
      if (def.endIndex > i) {
        atomicRanges.push([i, def.endIndex]);
      }
      if (def.key && !defs.has(def.key)) {
        defs.set(def.key, { text: def.lines.join('\n'), startIndex: i, fromFootnoteKey: null });
      }
      state.comment.inComment = false;
      state.comment.codeSpanTicks = 0;
      state.comment.containerIndent = 0;
      state.comment.blockquoteDepth = 0;
      state.comment.preBqIndent = 0;
      state.comment.isType2Block = false;
      i = def.endIndex;
      canStartDef = true;
      state.canStartBlock = true;
      continue;
    }
    canStartDef = state.canStartBlock;
  }
  return { defs, footnotes, atomicRanges };
}

function scanSingleLineUnclosedHtml(str) {
  const commentEnd = ['-', '-', '>'].join('');
  const stack = [];
  let inComment = false;
  let cutBeforeUnclosedLt = -1;
  let i = 0;

  while (i < str.length) {
    if (inComment) {
      const closeIdx = str.indexOf(commentEnd, i);
      if (closeIdx === -1) break;
      inComment = false;
      i = closeIdx + 3;
      continue;
    }
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length && stack.length === 0) {
      i += 2;
      continue;
    }
    if (ch === '`' && stack.length === 0) {
      let ticks = 1;
      while (i + ticks < str.length && str[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(str, i + ticks, ticks);
      if (closeIdx !== -1) {
        i = closeIdx + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (str.startsWith('<!--', i)) {
      const closeIdx = str.indexOf(commentEnd, i + 4);
      if (closeIdx === -1) {
        inComment = true;
        break;
      }
      i = closeIdx + 3;
      continue;
    }
    if (ch === '<') {
      if (str.startsWith('<?', i)) {
        const closeIdx = str.indexOf('?>', i + 2);
        if (closeIdx === -1) {
          stack.push('?>');
          break;
        }
        i = closeIdx + 2;
        continue;
      }
      if (str.startsWith('<![CDATA[', i)) {
        const closeIdx = str.indexOf(']]>', i + 9);
        if (closeIdx === -1) {
          stack.push(']]>');
          break;
        }
        i = closeIdx + 3;
        continue;
      }
      const autolinkEnd = stack.length === 0 ? findAutolinkEnd(str, i) : -1;
      if (autolinkEnd !== -1) {
        i = autolinkEnd + 1;
        continue;
      }
      const tagEnd = findInlineHtmlTagEnd(str, i);
      if (tagEnd !== -1) {
        const inner = str.slice(i + 1, tagEnd);
        const openMatch = /^(pre|script|style|textarea|details|summary)(?:[ \t\r\n/]|$)/i.exec(
          inner,
        );
        const closeMatch = /^\/(pre|script|style|textarea|details|summary)(?:[ \t\r\n]|$)/i.exec(
          inner,
        );
        if (openMatch && !/\/\s*$/.test(inner)) {
          stack.push(`</${openMatch[1].toLowerCase()}>`);
        } else if (closeMatch) {
          const closeTag = `</${closeMatch[1].toLowerCase()}>`;
          const idx = stack.lastIndexOf(closeTag);
          if (idx !== -1) stack.splice(idx, 1);
        }
        i = tagEnd + 1;
        continue;
      }
      if (/^<\/?[A-Za-z!]/.test(str.slice(i))) {
        cutBeforeUnclosedLt = i;
        break;
      }
    }
    i += 1;
  }

  const closeTags = [];
  if (inComment) closeTags.push(commentEnd);
  for (let k = stack.length - 1; k >= 0; k -= 1) {
    closeTags.push(stack[k]);
  }
  return { cutBeforeUnclosedLt, closeTags };
}

function markMultilineLinksAtomic(lines, midAtomicLine) {
  const state = createMarkdownState();
  const commentEnd = ['-', '-', '>'].join('');
  let paraLines = [];
  let paraIndices = [];
  let paraBqDepth = 0;

  function flushPara() {
    if (paraLines.length < 2) {
      paraLines = [];
      paraIndices = [];
      paraBqDepth = 0;
      return;
    }
    const joined = paraLines.join('\n');
    const lineStarts = [];
    let offset = 0;
    for (let k = 0; k < paraLines.length; k += 1) {
      lineStarts.push(offset);
      offset += paraLines[k].length + 1;
    }
    const indexToParaPos = (charIdx) => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (lineStarts[mid] <= charIdx) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
    const allowBq = paraBqDepth > 0;
    let i = 0;
    while (i < joined.length) {
      const ch = joined[i];
      if (ch === '\\' && i + 1 < joined.length) {
        i += 2;
        continue;
      }
      if (ch === '`') {
        let ticks = 1;
        while (i + ticks < joined.length && joined[i + ticks] === '`') ticks += 1;
        const closeIdx = findClosingCodeSpan(joined, i + ticks, ticks);
        if (closeIdx !== -1) {
          const startPos = indexToParaPos(i);
          const endPos = indexToParaPos(closeIdx + ticks - 1);
          for (let p = startPos; p < endPos; p += 1) {
            midAtomicLine[paraIndices[p]] = 1;
          }
          i = closeIdx + ticks;
          continue;
        }
        i += ticks;
        continue;
      }
      if (joined.startsWith('<!--', i)) {
        const closeIdx = joined.indexOf(commentEnd, i + 4);
        if (closeIdx !== -1) {
          i = closeIdx + 3;
          continue;
        }
        i += 4;
        continue;
      }
      if (ch === '<') {
        const autoEnd = findAutolinkEnd(joined, i);
        if (autoEnd !== -1) {
          i = autoEnd + 1;
          continue;
        }
        const tagEnd = findInlineHtmlTagEnd(joined, i, { blockquoteDepth: paraBqDepth });
        if (tagEnd !== -1) {
          const startPos = indexToParaPos(i);
          const endPos = indexToParaPos(tagEnd);
          for (let p = startPos; p < endPos; p += 1) {
            midAtomicLine[paraIndices[p]] = 1;
          }
          i = tagEnd + 1;
          continue;
        }
      }
      if (ch === '[') {
        const closeBracket = findMatchingBracket(joined, i, {
          allowNested: true,
          allowBlockquoteContinuation: allowBq,
        });
        if (closeBracket !== -1) {
          let endIdx = -1;
          if (joined[closeBracket + 1] === '(') {
            const tail = parseInlineLinkTail(joined, closeBracket + 1, {
              allowBlockquoteContinuation: allowBq,
            });
            if (tail) endIdx = tail.closeIdx;
          } else if (joined[closeBracket + 1] === '[') {
            const refClose = findMatchingBracket(joined, closeBracket + 1, {
              allowNested: false,
              allowBlockquoteContinuation: allowBq,
            });
            if (refClose !== -1) endIdx = refClose;
          } else {
            endIdx = closeBracket;
          }
          if (endIdx !== -1) {
            const startPos = indexToParaPos(i);
            const endPos = indexToParaPos(endIdx);
            for (let p = startPos; p < endPos; p += 1) {
              midAtomicLine[paraIndices[p]] = 1;
            }
          }
        }
      }
      i += 1;
    }
    paraLines = [];
    paraIndices = [];
    paraBqDepth = 0;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const info = classifyMarkdownLine(lines, i, state);
    if (
      info.kind === 'fence' ||
      info.kind === 'indented-code' ||
      info.kind === 'html-block' ||
      info.isBlank ||
      info.isBlockBoundary
    ) {
      flushPara();
      continue;
    }
    if (info.matchedListMarker || info.isFootnoteDefStart) {
      flushPara();
    }
    if (paraLines.length === 0) {
      paraBqDepth = info.blockquoteDepth;
    } else if (info.blockquoteDepth > paraBqDepth) {
      flushPara();
      paraBqDepth = info.blockquoteDepth;
    }
    paraLines.push(lines[i]);
    paraIndices.push(i);
  }
  flushPara();
}

function findUnclosedInlineConstructStart(str, fullLine = str) {
  const commentEnd = ['-', '-', '>'].join('');
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < str.length && str[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(str, i + ticks, ticks);
      if (closeIdx !== -1) {
        i = closeIdx + ticks;
        continue;
      }
      // Only treat as an unclosed code span if the full original line actually closed it
      // beyond the slice point (avoiding false positives on standalone literal backticks).
      if (findClosingCodeSpan(fullLine, i + ticks, ticks) !== -1) {
        return i;
      }
      i += ticks;
      continue;
    }
    if (str.startsWith('<!--', i)) {
      const closeIdx = str.indexOf(commentEnd, i + 4);
      if (closeIdx !== -1) {
        i = closeIdx + 3;
        continue;
      }
      break;
    }
    if (ch === '[') {
      const closeBracket = findMatchingBracket(str, i, { allowNested: true });
      if (closeBracket === -1) return i;
      if (str[closeBracket + 1] === '(') {
        const tail = parseInlineLinkTail(str, closeBracket + 1);
        if (!tail) return i;
        i = tail.closeIdx + 1;
        continue;
      }
      if (str[closeBracket + 1] === '[') {
        const refClose = findMatchingBracket(str, closeBracket + 1, { allowNested: false });
        if (refClose === -1) return i;
        i = refClose + 1;
        continue;
      }
      i = closeBracket + 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Bound a release notes body to GitHub's 125,000-character Releases API cap,
 * cutting on a clean Markdown block boundary whenever possible, preserving any
 * link/footnote definitions referenced by the retained prefix, and appending
 * a link to the full source file at the tagged commit.
 */
export function boundReleaseNotesBody(
  body,
  {
    source = null,
    repo = null,
    ref = null,
    serverUrl = 'https://github.com',
    maxChars = GITHUB_RELEASE_BODY_MAX_CHARS,
  } = {},
) {
  if (body === null || body.length <= maxChars) {
    return { body, truncated: false };
  }

  let notice;
  if (repo && ref && source === 'generate-notes') {
    const baseUrl = String(serverUrl || 'https://github.com').replace(/\/+$/, '');
    const commitsUrl = `${baseUrl}/${repo}/commits/${encodeURIComponent(ref)}`;
    notice = `\n\n---\n\n_Release notes truncated to fit GitHub's 125,000-character limit. See the full [commit history](${commitsUrl})._`;
  } else if (repo && ref && source) {
    const baseUrl = String(serverUrl || 'https://github.com').replace(/\/+$/, '');
    const encodedPath = source.split('/').map(encodePathSegmentPreservingPercent).join('/');
    const fullNotesUrl = `${baseUrl}/${repo}/blob/${encodeURIComponent(ref)}/${encodedPath}`;
    notice = `\n\n---\n\n_Release notes truncated to fit GitHub's 125,000-character limit. See the full notes in [${source}](${fullNotesUrl})._`;
  } else {
    notice = `\n\n---\n\n_Release notes truncated to fit GitHub's 125,000-character limit._`;
  }

  if (maxChars <= notice.length) {
    return { body: sliceSurrogateSafe(notice.trimStart(), maxChars), truncated: true };
  }

  const budget = maxChars - notice.length;
  const lines = body.split('\n');
  const commentEnd = ['-', '-', '>'].join('');
  const allBodyDefs = collectDefinitionsInMarkdown(lines);
  // Treat multiline footnotes, multiline link definitions, and multiline inline
  // links/HTML tags as atomic blocks so truncation never cuts them in half.
  const midAtomicLine = new Uint8Array(lines.length);
  for (const [start, end] of allBodyDefs.atomicRanges) {
    for (let k = start; k < end && k < lines.length; k += 1) {
      midAtomicLine[k] = 1;
    }
  }
  markMultilineLinksAtomic(lines, midAtomicLine);

  function buildCandidatePrefix(prefixBudget) {
    if (prefixBudget <= 0) return '';
    const state = createMarkdownState();
    let detailsDepth = 0;
    const detailsOpenContainers = [];
    const detailsSkip = { untilLine: -1, untilCol: 0, codeSpanTicks: 0, inHtmlComment: false };
    const keptLines = [];
    let keptLen = 0;
    let lastCleanCount = 0;
    let lastSafeCount = 0;
    let lastClosingSuffix = '';

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const nextLen = keptLen + (keptLines.length > 0 ? 1 : 0) + line.length;
      if (nextLen > prefixBudget) break;
      const info = classifyMarkdownLine(lines, i, state);
      const prevDetailsDepth = detailsDepth;
      if (info.kind === 'html-block' && !info.isRawHtmlBlock) {
        detailsSkip.codeSpanTicks = 0;
        detailsDepth = updateDetailsDepth(line, detailsDepth, {
          isHtmlBlock: true,
          lines,
          lineIndex: i,
          skipState: detailsSkip,
        });
      } else if (
        info.kind === 'prose' ||
        (info.kind === 'comment' && info.isInlineComment && !info.startedInsideComment)
      ) {
        detailsSkip.inHtmlComment = false;
        detailsDepth = updateDetailsDepth(info.visibleText, detailsDepth, {
          isHtmlBlock: false,
          lines,
          lineIndex: i,
          skipState: detailsSkip,
        });
      } else if (
        info.kind === 'fence' ||
        info.kind === 'indented-code' ||
        (info.kind === 'html-block' && info.isRawHtmlBlock)
      ) {
        detailsSkip.untilLine = -1;
        detailsSkip.untilCol = 0;
        detailsSkip.codeSpanTicks = 0;
        detailsSkip.inHtmlComment = false;
      }

      if (detailsDepth > prevDetailsDepth) {
        const openPrefix =
          ' '.repeat(info.nestedBqPreIndent ?? 0) + '> '.repeat(info.blockquoteDepth ?? 0);
        for (let d = prevDetailsDepth; d < detailsDepth; d += 1) {
          detailsOpenContainers.push(openPrefix);
        }
      } else if (detailsDepth < prevDetailsDepth) {
        detailsOpenContainers.length = detailsDepth;
      }

      const closeParts = [];
      // Only close a top-level fenced block explicitly: a fence inside a list
      // item or blockquote closes automatically when `\n\n---` exits the
      // container, whereas emitting a column-0 fence would open a new block.
      if (
        state.fence.inFence &&
        state.fence.blockquoteDepth === 0 &&
        state.fence.containerIndent === 0
      ) {
        closeParts.push(state.fence.char.repeat(state.fence.len));
      } else if (state.comment.inComment) {
        const commentPrefix =
          ' '.repeat(state.comment.preBqIndent) +
          '> '.repeat(state.comment.blockquoteDepth) +
          ' '.repeat(state.comment.containerIndent);
        closeParts.push(`${commentPrefix}${commentEnd}`);
      } else if (detailsSkip.inHtmlComment) {
        const commentPrefix =
          ' '.repeat(info.nestedBqPreIndent ?? 0) + '> '.repeat(info.blockquoteDepth ?? 0);
        closeParts.push(`${commentPrefix}${commentEnd}`);
      } else if (state.htmlBlock && state.htmlBlock.endClose) {
        const htmlPrefix =
          ' '.repeat(state.htmlBlock.preBqIndent ?? 0) +
          '> '.repeat(state.htmlBlock.blockquoteDepth ?? 0) +
          ' '.repeat(state.htmlBlock.containerIndent ?? 0);
        closeParts.push(`${htmlPrefix}${state.htmlBlock.endClose}`);
      }
      for (let d = detailsOpenContainers.length - 1; d >= 0; d -= 1) {
        closeParts.push(`${detailsOpenContainers[d]}</details>`);
      }
      const closingSuffix = closeParts.length > 0 ? `\n${closeParts.join('\n')}` : '';

      if (nextLen + closingSuffix.length > prefixBudget) break;
      keptLines.push(line);
      keptLen = nextLen;
      const midMultilineBlock = detailsSkip.untilLine > i || midAtomicLine[i] === 1;
      if (!midMultilineBlock) {
        lastSafeCount = keptLines.length;
        lastClosingSuffix = closingSuffix;
        if (
          !state.fence.inFence &&
          !state.comment.inComment &&
          !detailsSkip.inHtmlComment &&
          !state.htmlBlock &&
          detailsDepth === 0
        ) {
          lastCleanCount = keptLines.length;
        }
      }
    }

    if (lastCleanCount > 0) {
      return keptLines.slice(0, lastCleanCount).join('\n').trimEnd();
    }
    if (lastSafeCount > 0) {
      return `${keptLines.slice(0, lastSafeCount).join('\n').trimEnd()}${lastClosingSuffix}`;
    }
    if (keptLines.length > 0) {
      // Every line that fit remained inside an incomplete multiline opening tag.
      return '';
    }

    // Single oversized first line: never slice through a multiline atomic block
    // (footnote/link def/multiline link), a footnote definition, or a fence opener;
    // close any open raw/collapsible HTML containers preserving blockquote markers.
    const firstBq = stripBlockquoteMarkers(lines[0]);
    if (
      midAtomicLine[0] === 1 ||
      FOOTNOTE_DEF_START_PATTERN.test(firstBq.rest) ||
      /^ {0,3}(?:`{3,}|~{3,})/.test(firstBq.rest)
    ) {
      return '';
    }
    const singleBqPrefix = firstBq.depth > 0 ? '> '.repeat(firstBq.depth) : '';
    let sliceLimit = Math.max(0, prefixBudget - 1);
    for (let pass = 0; pass < 4; pass += 1) {
      if (sliceLimit <= 0) return '';
      let rawSlice = sliceSurrogateSafe(lines[0], sliceLimit).trimEnd();
      let scan = scanSingleLineUnclosedHtml(rawSlice);
      if (scan.cutBeforeUnclosedLt !== -1) {
        rawSlice = rawSlice.slice(0, scan.cutBeforeUnclosedLt).trimEnd();
        if (rawSlice === '' || stripBlockquoteMarkers(rawSlice).rest.trim() === '') return '';
        scan = scanSingleLineUnclosedHtml(rawSlice);
      }
      const unclosedConstructIdx = findUnclosedInlineConstructStart(rawSlice, lines[0]);
      if (unclosedConstructIdx !== -1) {
        rawSlice = rawSlice.slice(0, unclosedConstructIdx).trimEnd();
        if (rawSlice === '' || stripBlockquoteMarkers(rawSlice).rest.trim() === '') return '';
        scan = scanSingleLineUnclosedHtml(rawSlice);
      }
      const extraClose =
        scan.closeTags.length > 0
          ? `\n${scan.closeTags.map((tag) => `${singleBqPrefix}${tag}`).join('\n')}`
          : '';
      if (rawSlice.length + 1 + extraClose.length <= prefixBudget) {
        return `${rawSlice}…${extraClose}`;
      }
      sliceLimit = Math.min(sliceLimit - 1, prefixBudget - extraClose.length - 1);
    }
    return '';
  }

  function buildPreservedDefinitionsSuffix(prefix) {
    if (prefix === '' || (allBodyDefs.defs.size === 0 && allBodyDefs.footnotes.size === 0)) {
      return '';
    }
    const prefixLines = prefix.split('\n');
    const usage = collectReferenceUsage(prefixLines);
    const prefixDefs = collectDefinitionsInMarkdown(prefixLines);

    const neededLabels = new Set(usage.referenced);
    const preservedBlocks = [];
    const preservedFootnoteKeys = new Set();
    const seenFootnotes = new Set(prefixDefs.footnotes.keys());
    const fnQueue = [...usage.footnotes];
    while (fnQueue.length > 0) {
      const fnKey = fnQueue.shift();
      if (seenFootnotes.has(fnKey)) continue;
      const fn = allBodyDefs.footnotes.get(fnKey);
      if (!fn) continue;
      seenFootnotes.add(fnKey);
      preservedFootnoteKeys.add(fnKey);
      preservedBlocks.push({ startIndex: fn.startIndex, order: 0, text: fn.lines.join('\n') });
      const fnUsage = collectReferenceUsage(fn.bodyLines);
      for (const lbl of fnUsage.referenced) neededLabels.add(lbl);
      for (const nestedFn of fnUsage.footnotes) {
        if (!seenFootnotes.has(nestedFn)) fnQueue.push(nestedFn);
      }
    }

    for (const lbl of neededLabels) {
      if (prefixDefs.defs.has(lbl)) continue;
      const defEntry = allBodyDefs.defs.get(lbl);
      if (!defEntry) continue;
      if (defEntry.fromFootnoteKey && preservedFootnoteKeys.has(defEntry.fromFootnoteKey)) {
        continue;
      }
      preservedBlocks.push({ startIndex: defEntry.startIndex, order: 1, text: defEntry.text });
    }

    preservedBlocks.sort((a, b) => a.startIndex - b.startIndex || a.order - b.order);
    return preservedBlocks.length > 0
      ? `\n\n${preservedBlocks.map((block) => block.text).join('\n\n')}`
      : '';
  }

  let bestPrefix = '';
  let bestPreserved = '';
  const initialCandidate = buildCandidatePrefix(budget);
  const initialPreserved = buildPreservedDefinitionsSuffix(initialCandidate);
  if (initialCandidate.length + initialPreserved.length <= budget) {
    bestPrefix = initialCandidate;
    bestPreserved = initialPreserved;
  } else {
    // Binary search for the largest prefix whose retained content plus any
    // required link/footnote definitions fits within `budget`.
    let lo = 1;
    let hi = Math.max(0, Math.min(budget - 1, initialCandidate.length - 1));
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = buildCandidatePrefix(mid);
      const preserved = buildPreservedDefinitionsSuffix(candidate);
      if (candidate.length + preserved.length <= budget) {
        bestPrefix = candidate;
        bestPreserved = preserved;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }

  if (bestPrefix === '') {
    return { body: sliceSurrogateSafe(notice.trimStart(), maxChars), truncated: true };
  }
  return { body: `${bestPrefix}${notice}${bestPreserved}`, truncated: true };
}

/**
 * Resolve release notes for `tag`:
 * 1. Matching section from `CHANGELOG.md`.
 * 2. `docs/release-notes.md`, when present, non-empty, and explicitly naming
 *    Nexus release `tag`.
 * 3. `generate-notes` fallback (handled by `gh release create --generate-notes`).
 *
 * When `repo` and `ref` are provided, repository-relative links are rewritten
 * to absolute GitHub URLs pinned to `ref`. Output is always bounded to
 * GitHub's 125,000-character Releases API limit.
 */
export function resolveReleaseNotes({
  root = process.cwd(),
  tag,
  repo = null,
  ref = null,
  serverUrl = 'https://github.com',
  maxBodyChars = GITHUB_RELEASE_BODY_MAX_CHARS,
}) {
  const repoRoot = resolve(root);
  const { version } = parseReleaseTag(tag);

  const changelogPath = join(repoRoot, 'CHANGELOG.md');
  if (existsSync(changelogPath)) {
    const changelog = readFileSync(changelogPath, 'utf8');
    const section = extractChangelogSection(changelog, version);
    if (section) {
      const rewritten = rewriteRelativeLinks(section, {
        root: repoRoot,
        baseDir: '',
        serverUrl,
        repo,
        ref,
        sourceFile: 'CHANGELOG.md',
      });
      const bounded = boundReleaseNotesBody(rewritten, {
        source: 'CHANGELOG.md',
        repo,
        ref,
        serverUrl,
        maxChars: maxBodyChars,
      });
      return {
        source: 'CHANGELOG.md',
        body: bounded.body,
        truncated: bounded.truncated,
      };
    }
  }

  const releaseNotesPath = join(repoRoot, 'docs', 'release-notes.md');
  if (existsSync(releaseNotesPath)) {
    const content = trimBlankLines(readFileSync(releaseNotesPath, 'utf8').replace(/^\uFEFF/, ''));
    if (content && releaseNotesMatchesNexusTag(content, tag)) {
      const rewritten = rewriteRelativeLinks(content, {
        root: repoRoot,
        baseDir: 'docs',
        serverUrl,
        repo,
        ref,
        sourceFile: 'docs/release-notes.md',
      });
      const bounded = boundReleaseNotesBody(rewritten, {
        source: 'docs/release-notes.md',
        repo,
        ref,
        serverUrl,
        maxChars: maxBodyChars,
      });
      return {
        source: 'docs/release-notes.md',
        body: bounded.body,
        truncated: bounded.truncated,
      };
    }
  }

  return { source: 'generate-notes', body: null, truncated: false };
}

const COMMAND_OPTIONS = {
  'verify-tag': new Set(['tag', 'root', 'github-output']),
  notes: new Set(['tag', 'root', 'output', 'github-output', 'repo', 'ref', 'server-url']),
  'is-latest': new Set(['tag', 'current-latest']),
  'highest-stable': new Set([]),
};

export function parseCliArgs(argv, allowedOptions) {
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
      if (!allowedOptions.has(key)) {
        throw new Error(`Unknown option: --${key}`);
      }
      if (value === '') {
        throw new Error(`Missing value for option: --${key}`);
      }
    } else {
      key = arg.slice(2);
      if (!allowedOptions.has(key)) {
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
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) {
    console.error(
      'usage: release.mjs <verify-tag|notes|is-latest|highest-stable> [--tag <vX.Y.Z>] [options]',
    );
    process.exit(2);
  }

  let options;
  try {
    options = parseCliArgs(rest, COMMAND_OPTIONS[command]);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(2);
  }

  if (command === 'highest-stable') {
    const input = readFileSync(0, 'utf8');
    const highest = highestStableTag(input.split(/\r?\n/));
    if (highest) console.log(highest);
    return;
  }

  if (!options.tag) {
    console.error('::error::--tag is required.');
    process.exit(2);
  }

  if (command === 'is-latest') {
    try {
      console.log(String(shouldMarkLatest(options.tag, options['current-latest'] ?? null)));
    } catch (error) {
      console.error(`::error::${error.message}`);
      process.exit(1);
    }
    return;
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

  if (Boolean(options.repo) !== Boolean(options.ref)) {
    console.error('::error::--repo and --ref must be provided together.');
    process.exit(2);
  }

  if (
    options.output &&
    options['github-output'] &&
    pathsAliasSameFile(options.output, options['github-output'])
  ) {
    console.error('::error::--output and --github-output must not refer to the same file.');
    process.exit(2);
  }

  let resolved;
  try {
    resolved = resolveReleaseNotes({
      root,
      tag: options.tag,
      repo: options.repo ?? null,
      ref: options.ref ?? null,
      serverUrl: options['server-url'] ?? 'https://github.com',
    });
  } catch (error) {
    console.log(`::error::${error.message}`);
    process.exit(1);
  }

  if (options.output) {
    if (resolved.body !== null) {
      const outputBody =
        resolved.body.length < GITHUB_RELEASE_BODY_MAX_CHARS ? `${resolved.body}\n` : resolved.body;
      writeFileSync(options.output, outputBody, 'utf8');
    } else {
      rmSync(options.output, { force: true });
    }
  }
  writeGithubOutput(options['github-output'], {
    source: resolved.source,
    'has-notes': resolved.body !== null,
    truncated: Boolean(resolved.truncated),
  });
  console.log(
    `Resolved release notes for ${options.tag} from ${resolved.source}${resolved.truncated ? ' (truncated to 125,000-character GitHub limit)' : ''}.`,
  );
}

function isMainEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  main(process.argv.slice(2));
}
