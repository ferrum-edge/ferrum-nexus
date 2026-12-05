#!/usr/bin/env node
// Release metadata validation and release-notes extraction for
// .github/workflows/release.yml.
//
// Subcommands:
//   verify-tag --tag <vX.Y.Z> [--root <dir>] [--github-output <path>]
//   notes      --tag <vX.Y.Z> [--root <dir>] [--output <path>] [--github-output <path>]
//              [--repo <owner/name> --ref <commit-or-tag>] [--server-url <url>]
import {
  appendFileSync,
  existsSync,
  globSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, posix, resolve } from 'node:path';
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

function normalizeWorkspacePath(relPath) {
  return relPath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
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
 * Parse `NEXUS_RELEASE_TAG` assignments from a Bash-sourced flat `.env` file.
 * Rejects CRLF (Bash treats `\r` as part of an unquoted value), rejects
 * arbitrary shell control flow (such as conditionals), rejects whitespace
 * immediately after `=`, and supports unquoted/single-quoted/double-quoted
 * values with optional trailing `# comment`.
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
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const envLine = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
    if (!envLine) {
      syntaxErrors.push(
        `Unsupported non-assignment statement in ${COMPATIBILITY_ENV_PATH} at line ${index + 1}.`,
      );
      continue;
    }

    const [, key, rhs] = envLine;
    const singleQuoted = /^'([^']*)'(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);
    const doubleQuoted = /^"([^"\\`$]*)"(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);
    const unquoted = /^([^\s#'"\\`$]+)(?:[ \t]+#.*|[ \t]*)$/.exec(rhs);

    if (!singleQuoted && !doubleQuoted && !unquoted) {
      syntaxErrors.push(
        `Invalid ${key} assignment in ${COMPATIBILITY_ENV_PATH} at line ${index + 1}.`,
      );
      continue;
    }

    if (key === 'NEXUS_RELEASE_TAG') {
      matches.push((singleQuoted ?? doubleQuoted ?? unquoted)[1]);
    }
  }

  return { matches, syntaxErrors };
}

/**
 * Resolve workspace directories from package.json `workspaces` (array or
 * `{ packages: [...] }`, including glob and `!` negation entries), matching
 * npm's normalization (`./` prefixes stripped) and skipping glob-matched
 * directories that lack a `package.json`.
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
    const pattern = normalizeWorkspacePath(negated ? rawPattern.slice(1) : rawPattern);
    if (!pattern) {
      errors.push(`Invalid workspace entry in package.json: ${rawPattern}.`);
      continue;
    }
    const isGlob = /[*?[\]{}]/.test(pattern);

    if (isGlob) {
      const matched = globSync(pattern, { cwd: repoRoot })
        .map(normalizeWorkspacePath)
        .filter((rel) => {
          const full = join(repoRoot, rel);
          return (
            existsSync(full) &&
            statSync(full).isDirectory() &&
            existsSync(join(full, 'package.json'))
          );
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

/**
 * Track multi-line CommonMark HTML comments (`<!-- ... -->`) outside fenced
 * code blocks. Returns true when `line` is inside or part of an HTML comment
 * block so block constructs inside comments do not act as headings or defs.
 */
function updateHtmlCommentState(line, state) {
  let pos = 0;
  let startedInside = state.inComment;
  while (pos < line.length) {
    if (!state.inComment) {
      const openIdx = line.indexOf('<!--', pos);
      if (openIdx === -1) break;
      state.inComment = true;
      pos = openIdx + 4;
    } else {
      const closeIdx = line.indexOf('-->', pos);
      if (closeIdx === -1) break;
      state.inComment = false;
      pos = closeIdx + 3;
    }
  }
  if (startedInside || state.inComment) return true;
  return /^ {0,3}<!--.*-->[ \t]*$/.test(line);
}

/**
 * Parse a CommonMark link reference definition starting at `lines[index]`.
 * Supports zero or more spaces after `:`, destination on the same or next line,
 * optional angle-bracket destination, and optional title on the same or next line.
 */
function parseReferenceDefinition(lines, index) {
  const first = /^ {0,3}\[([^\]]+)\]:[ \t]*(.*)$/.exec(lines[index]);
  if (!first) return null;
  const label = first[1];
  const rest = first[2].trim();
  let endIndex = index;

  if (rest !== '') {
    // Destination is on the same line; check if the following line is a standalone title.
    if (
      index + 1 < lines.length &&
      /^(?:<[^>\r\n]+>|[^\s<>]+)$/.test(rest) &&
      /^ {0,3}(?:"[^"]*"|'[^']*'|\([^)]*\))[ \t]*$/.test(lines[index + 1])
    ) {
      endIndex = index + 1;
    }
  } else {
    // Destination is on the next line (CommonMark §4.7 allows one newline after `:`).
    if (index + 1 >= lines.length) return null;
    const nextLine = lines[index + 1].trim();
    if (
      !nextLine ||
      !/^(?:<[^>\r\n]+>|[^\s<>]+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/.test(nextLine)
    ) {
      return null;
    }
    endIndex = index + 1;
    if (
      endIndex + 1 < lines.length &&
      /^(?:<[^>\r\n]+>|[^\s<>]+)$/.test(nextLine) &&
      /^ {0,3}(?:"[^"]*"|'[^']*'|\([^)]*\))[ \t]*$/.test(lines[endIndex + 1])
    ) {
      endIndex += 1;
    }
  }

  return {
    key: normalizeLabel(label),
    lines: lines.slice(index, endIndex + 1),
    endIndex,
  };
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
  const comment = { inComment: false };

  for (const line of lines) {
    const toggled = updateFenceState(line, fence);
    if (toggled || fence.inFence) {
      if (current.length > 0) {
        chunks.push(current.join('\n'));
        current = [];
      }
      continue;
    }
    if (updateHtmlCommentState(line, comment)) {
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
 * Supports CommonMark 0–3-space indented ATX headings, ignores headings inside
 * fenced code blocks and HTML comments, stops at the next level-1 or level-2
 * heading, preserves any link reference definitions referenced by the body
 * (including zero-space and multi-line CommonMark definitions anywhere in the
 * file), drops unreferenced definitions, and returns `null` if no non-empty
 * section matches `version`.
 */
export function extractChangelogSection(markdown, version) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');

  // Pass 1: collect all link reference definitions across the file (first wins per CommonMark).
  const allDefs = new Map();
  const defLineIndices = new Set();
  {
    const fence = { inFence: false, char: '', len: 0 };
    const comment = { inComment: false };
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const toggled = updateFenceState(line, fence);
      if (toggled || fence.inFence) continue;
      if (updateHtmlCommentState(line, comment)) continue;
      const def = parseReferenceDefinition(lines, i);
      if (!def) continue;
      for (let j = i; j <= def.endIndex; j += 1) {
        defLineIndices.add(j);
      }
      if (def.key && !allDefs.has(def.key)) {
        allDefs.set(def.key, def.lines.join('\n'));
      }
      i = def.endIndex;
    }
  }

  // Pass 2: capture the matching level-2 section.
  let capturing = false;
  const captured = [];
  {
    const fence = { inFence: false, char: '', len: 0 };
    const comment = { inComment: false };
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const toggled = updateFenceState(line, fence);
      if (toggled || fence.inFence) {
        if (capturing) captured.push({ index: i, line });
        continue;
      }
      if (updateHtmlCommentState(line, comment)) {
        if (capturing) captured.push({ index: i, line });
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
        captured.push({ index: i, line });
      }
    }
  }

  if (!capturing) return null;

  // Drop reference definition lines inside the section; referenced ones (from
  // anywhere in the file) are re-attached in document order below.
  const bodyLines = captured
    .filter(({ index }) => !defLineIndices.has(index))
    .map(({ line }) => line);

  let start = 0;
  let end = bodyLines.length;
  while (start < end && bodyLines[start].trim() === '') start += 1;
  while (end > start && bodyLines[end - 1].trim() === '') end -= 1;
  if (start >= end) return null;

  const trimmedBody = bodyLines.slice(start, end);
  const referencedLabels = collectReferencedLabels(trimmedBody);
  const neededDefs = [];
  for (const [key, defBlock] of allDefs.entries()) {
    if (referencedLabels.has(key)) {
      neededDefs.push(defBlock);
    }
  }

  if (neededDefs.length === 0) {
    return trimmedBody.join('\n');
  }
  return `${trimmedBody.join('\n')}\n\n${neededDefs.join('\n')}`;
}

function isStandaloneTag(text, tag) {
  const pattern = new RegExp(
    `(?<![0-9A-Za-z._+-])${escapeRegExp(tag)}(?![0-9A-Za-z_+-]|\\.[0-9A-Za-z])`,
  );
  return pattern.test(text);
}

/**
 * Return true if `docs/release-notes.md` explicitly describes Nexus release `tag`.
 * Checks the `Ferrum Nexus` row of the Supported combination table when present
 * (so a Ferrum Edge version mention never matches a stale Nexus document), and
 * otherwise requires a top-level heading naming both Ferrum Nexus and `tag`.
 */
export function releaseNotesMatchesNexusTag(markdown, tag) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const nexusRowPattern = /^\|\s*(?:\*\*)?Ferrum Nexus(?:\*\*)?\s*\|\s*([^|]+?)\s*\|/i;

  let sawNexusRow = false;
  for (const line of lines) {
    const rowMatch = nexusRowPattern.exec(line);
    if (!rowMatch) continue;
    sawNexusRow = true;
    const versionCell = rowMatch[1]
      .trim()
      .replace(/^`+|`+$/g, '')
      .trim();
    if (versionCell === tag) {
      return true;
    }
  }
  if (sawNexusRow) {
    return false;
  }

  for (const line of lines) {
    const headingMatch = /^ {0,3}#{1,2}[ \t]+(.+)$/.exec(line);
    if (!headingMatch) continue;
    if (/\bFerrum Nexus\b/i.test(headingMatch[1]) && isStandaloneTag(headingMatch[1], tag)) {
      return true;
    }
  }
  return false;
}

function rewriteRelativeTarget(rawTarget, { root, baseDir, serverUrl, repo, ref }) {
  const trimmed = rawTarget.trim();
  const unwrapped =
    trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
  if (
    !unwrapped ||
    unwrapped.startsWith('#') ||
    unwrapped.startsWith('//') ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(unwrapped)
  ) {
    return rawTarget;
  }

  const hashIdx = unwrapped.indexOf('#');
  const withoutHash = hashIdx === -1 ? unwrapped : unwrapped.slice(0, hashIdx);
  const hash = hashIdx === -1 ? '' : unwrapped.slice(hashIdx);
  const queryIdx = withoutHash.indexOf('?');
  const pathPart = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  const query = queryIdx === -1 ? '' : withoutHash.slice(queryIdx);

  if (!pathPart) return rawTarget;

  const normalized = pathPart.startsWith('/')
    ? posix.normalize(pathPart.slice(1))
    : posix.normalize(baseDir ? `${baseDir}/${pathPart}` : pathPart);

  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return rawTarget;
  }

  const fullPath = join(root, normalized);
  const kind = existsSync(fullPath) && statSync(fullPath).isDirectory() ? 'tree' : 'blob';
  const baseUrl = serverUrl.replace(/\/+$/, '');
  const encodedPath = normalized.split('/').map(encodeURIComponent).join('/');
  const rewritten = `${baseUrl}/${repo}/${kind}/${encodeURIComponent(ref)}/${encodedPath}${query}${hash}`;
  return trimmed.startsWith('<') && trimmed.endsWith('>') ? `<${rewritten}>` : rewritten;
}

function rewriteInlineLinksInLine(line, ctx) {
  let out = '';
  let i = 0;

  while (i < line.length) {
    // Skip inline code spans untouched.
    if (line[i] === '`') {
      let ticks = 1;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks += 1;
      const closer = '`'.repeat(ticks);
      const closeIdx = line.indexOf(closer, i + ticks);
      if (closeIdx !== -1) {
        out += line.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      out += closer;
      i += ticks;
      continue;
    }

    if (line[i] === ']' && line[i + 1] === '(') {
      let j = i + 2;
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
      const targetStart = j;
      if (line[j] === '<') {
        j += 1;
        while (j < line.length && line[j] !== '>') j += 1;
        if (j < line.length && line[j] === '>') j += 1;
      } else {
        let depth = 0;
        while (j < line.length) {
          const ch = line[j];
          if (ch === '\\' && j + 1 < line.length) {
            j += 2;
            continue;
          }
          if (ch === '(') depth += 1;
          else if (ch === ')') {
            if (depth === 0) break;
            depth -= 1;
          } else if (ch === ' ' || ch === '\t') {
            break;
          }
          j += 1;
        }
      }
      const targetEnd = j;
      // Ensure the link closes with `)` on this line.
      let k = targetEnd;
      let depth = 0;
      let foundClose = false;
      while (k < line.length) {
        const ch = line[k];
        if (ch === '\\' && k + 1 < line.length) {
          k += 2;
          continue;
        }
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          if (depth === 0) {
            foundClose = true;
            break;
          }
          depth -= 1;
        }
        k += 1;
      }
      if (foundClose && targetEnd > targetStart) {
        const rawTarget = line.slice(targetStart, targetEnd);
        const rewritten = rewriteRelativeTarget(rawTarget, ctx);
        out += line.slice(i, targetStart) + rewritten + line.slice(targetEnd, k + 1);
        i = k + 1;
        continue;
      }
    }

    out += line[i];
    i += 1;
  }

  return out;
}

/**
 * Rewrite repository-relative Markdown links (inline and reference definitions)
 * to absolute GitHub blob/tree URLs pinned to `ref` so links work on GitHub
 * Releases pages. Skips fenced code blocks, inline code spans, and HTML comments.
 */
export function rewriteRelativeLinks(
  markdown,
  { root = process.cwd(), baseDir = '', serverUrl = 'https://github.com', repo, ref },
) {
  if (!repo || !ref) return markdown;
  const ctx = { root: resolve(root), baseDir, serverUrl, repo, ref };
  const lines = markdown.split('\n');
  const out = [];
  const fence = { inFence: false, char: '', len: 0 };
  const comment = { inComment: false };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const toggled = updateFenceState(line, fence);
    if (toggled || fence.inFence) {
      out.push(line);
      continue;
    }
    if (updateHtmlCommentState(line, comment)) {
      out.push(line);
      continue;
    }

    // Rewrite link reference definitions (same-line or next-line destination).
    const defSameLine = /^( {0,3}\[[^\]]+\]:[ \t]*)(<[^>\r\n]+>|[^\s<>]+)(.*)$/.exec(line);
    if (defSameLine) {
      const [, prefix, target, suffix] = defSameLine;
      out.push(`${prefix}${rewriteRelativeTarget(target, ctx)}${suffix}`);
      continue;
    }
    const defNextLineHeader = /^( {0,3}\[[^\]]+\]:[ \t]*)$/.exec(line);
    if (defNextLineHeader && i + 1 < lines.length) {
      const nextDest = /^([ \t]*)(<[^>\r\n]+>|[^\s<>]+)(.*)$/.exec(lines[i + 1]);
      if (nextDest) {
        out.push(line);
        out.push(`${nextDest[1]}${rewriteRelativeTarget(nextDest[2], ctx)}${nextDest[3]}`);
        i += 1;
        continue;
      }
    }

    out.push(rewriteInlineLinksInLine(line, ctx));
  }

  return out.join('\n');
}

/**
 * Resolve release notes for `tag`:
 * 1. Matching section from `CHANGELOG.md`.
 * 2. `docs/release-notes.md`, when present, non-empty, and explicitly naming
 *    Nexus release `tag`.
 * 3. `generate-notes` fallback (handled by `gh release create --generate-notes`).
 *
 * When `repo` and `ref` are provided, repository-relative links are rewritten
 * to absolute GitHub URLs pinned to `ref`.
 */
export function resolveReleaseNotes({
  root = process.cwd(),
  tag,
  repo = null,
  ref = null,
  serverUrl = 'https://github.com',
}) {
  const repoRoot = resolve(root);
  const { version } = parseReleaseTag(tag);

  const changelogPath = join(repoRoot, 'CHANGELOG.md');
  if (existsSync(changelogPath)) {
    const changelog = readFileSync(changelogPath, 'utf8');
    const section = extractChangelogSection(changelog, version);
    if (section) {
      return {
        source: 'CHANGELOG.md',
        body: rewriteRelativeLinks(section, {
          root: repoRoot,
          baseDir: '',
          serverUrl,
          repo,
          ref,
        }),
      };
    }
  }

  const releaseNotesPath = join(repoRoot, 'docs', 'release-notes.md');
  if (existsSync(releaseNotesPath)) {
    const content = readFileSync(releaseNotesPath, 'utf8').replace(/\r\n?/g, '\n').trim();
    if (content && releaseNotesMatchesNexusTag(content, tag)) {
      return {
        source: 'docs/release-notes.md',
        body: rewriteRelativeLinks(content, {
          root: repoRoot,
          baseDir: 'docs',
          serverUrl,
          repo,
          ref,
        }),
      };
    }
  }

  return { source: 'generate-notes', body: null };
}

const COMMAND_OPTIONS = {
  'verify-tag': new Set(['tag', 'root', 'github-output']),
  notes: new Set(['tag', 'root', 'output', 'github-output', 'repo', 'ref', 'server-url']),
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
      'usage: release.mjs <verify-tag|notes> --tag <vX.Y.Z> [--root <dir>] [--output <path>] [--github-output <path>] [--repo <owner/name> --ref <ref>] [--server-url <url>]',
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

  if (Boolean(options.repo) !== Boolean(options.ref)) {
    console.error('::error::--repo and --ref must be provided together.');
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
