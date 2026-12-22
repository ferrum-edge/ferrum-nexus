/**
 * Reads an OpenAPI document written as YAML into plain data, in time that grows
 * with its length and nothing else.
 *
 * The server reads a provider's upload, a stored revision and a gateway's
 * original specification with this, and the web app the documents it shows, so
 * a document means the same everywhere.
 *
 * The `yaml` package lexes, parses and composes the text. This module does the
 * steps the package does by going over the document again for each key, alias or
 * message (refusing a repeated key, resolving an alias, locating an error), in
 * one pass over the composed document, and bounds the nesting and the runs of
 * blank and comment lines the package's parser goes back over.
 *
 * This workspace has no dependencies, so the caller passes the package in.
 */

import { MAX_SPEC_ALIASES, MAX_SPEC_ANCHOR_USES, MAX_SPEC_DEPTH } from './constants.js';

/**
 * How the `yaml` package composes a document for {@link readYamlSpec}.
 *
 * Explicit options win over a `%YAML 1.1` directive, which would otherwise
 * switch the document to the YAML 1.1 schema: merge keys (`<<: *a`) copy an
 * anchor's entries without counting against the alias limits, and `!!omap`,
 * `!!set`, `!!binary` and `!!timestamp` decode to a `Map`, `Set`,
 * `Uint8Array` or `Date` whose contents a walk over plain objects cannot see.
 * `resolveKnownTags: false` keeps those tags from resolving under the core
 * schema too, where they are otherwise honoured when written explicitly. An
 * unknown tag is only a warning, and its node is read as the plain mapping,
 * sequence or string it is written as.
 *
 * `uniqueKeys` compares each key with every earlier key of its mapping, and
 * `prettyErrors` copies the source line for every error and warning.
 * {@link readYamlSpec} refuses repeated keys, and locates the one error it
 * reports, itself.
 */
export const YAML_SPEC_OPTIONS = {
  schema: 'core',
  merge: false,
  resolveKnownTags: false,
  uniqueKeys: false,
  prettyErrors: false,
} as const;

/** The parts of the `yaml` package {@link readYamlSpec} uses. */
export interface YamlPackage {
  Lexer: new () => { lex(source: string): Iterable<string> };
  Parser: new () => {
    /** The nodes being built, outermost first. */
    readonly stack: readonly unknown[];
    next(source: string): Iterable<unknown>;
    end(): Iterable<unknown>;
  };
  Composer: new (options: typeof YAML_SPEC_OPTIONS) => {
    compose(tokens: Iterable<unknown>, forceDoc: boolean, endOffset: number): Iterable<unknown>;
  };
  isAlias(node: unknown): boolean;
  isMap(node: unknown): boolean;
  isScalar(node: unknown): boolean;
  isSeq(node: unknown): boolean;
}

/**
 * Why {@link readYamlSpec} refused a document. `syntax` is anything that is not
 * well-formed YAML, a repeated key included.
 */
export type YamlSpecErrorCode =
  'syntax' | 'non_scalar_key' | 'nesting_too_deep' | 'too_many_aliases';

/** A document {@link readYamlSpec} refused; `message` can be shown to its author. */
export class YamlSpecError extends Error {
  readonly code: YamlSpecErrorCode;
  /** The limit the document passed, when it passed one. */
  readonly limit: number | null;

  constructor(code: YamlSpecErrorCode, message: string, limit: number | null = null) {
    super(message);
    this.name = 'YamlSpecError';
    this.code = code;
    this.limit = limit;
  }
}

/** A composed node; see the `yaml` package's `Alias`, `Scalar`, `YAMLMap` and `YAMLSeq`. */
interface YamlNode {
  anchor?: string;
  range?: readonly number[] | null;
}

interface YamlAlias extends YamlNode {
  source: string;
}

interface YamlScalar extends YamlNode {
  value: unknown;
}

interface YamlMap extends YamlNode {
  items: readonly { key: YamlNode | null; value: YamlNode | null }[];
}

interface YamlSeq extends YamlNode {
  items: readonly (YamlNode | null)[];
}

interface YamlDocument {
  contents: YamlNode | null;
  errors: readonly { message: string; pos: readonly number[] }[];
  range: readonly number[];
}

/** An anchored node as its aliases see it. */
interface Anchored {
  value: unknown;
  scalar: boolean;
  /** Places that use it so far, its own included. */
  count: number;
  /** The highest number of uses of anything inside it, counting its nested aliases. */
  uses: number;
}

/** The lexer's announcement that the next token is a scalar's text. */
const SCALAR_MARKER = '\u001f';

/** Most of the source line an error message quotes, and how much of it comes before the error. */
const EXCERPT_LENGTH = 80;
const EXCERPT_BEFORE = 40;

/**
 * Most times, over a whole document, the parser may go back over a blank or
 * comment line: it does so once per nesting level that ends after the line, and
 * over a run of blank lines once per comment that follows them. Fifty
 * thousand commented-out lines at the deepest nesting stay within it.
 */
const MAX_LINE_REVISITS = 20_000_000;

/**
 * Read one YAML document as plain objects, arrays and scalars.
 *
 * An alias is the same object or string at every place that names it, so a
 * caller that writes the document out again must bound what that adds up to,
 * and one that walks it must expect an alias inside the node it names. A
 * mapping key is the string its scalar reads as, and no two keys of a mapping
 * may read the same.
 *
 * @throws YamlSpecError when the document is not well-formed or passes a limit
 */
export function readYamlSpec(yaml: YamlPackage, text: string): unknown {
  let document: YamlDocument | null = null;
  const composer = new yaml.Composer(YAML_SPEC_OPTIONS);
  for (const composed of composer.compose(parserTokens(yaml, text), true, text.length)) {
    const next = composed as YamlDocument;
    if (document !== null) {
      throw syntaxError('The source contains more than one document', text, next.range[0]);
    }
    const error = next.errors[0];
    if (error !== undefined) throw syntaxError(error.message, text, error.pos[0]);
    document = next;
  }
  return document === null ? null : toPlainData(yaml, text, document.contents);
}

/**
 * The parser's tokens for `text`, refusing nesting past {@link MAX_SPEC_DEPTH}
 * and layout past {@link MAX_LINE_REVISITS} before the parser works through it.
 */
function* parserTokens(yaml: YamlPackage, text: string): Generator<unknown, void> {
  const parser = new yaml.Parser();
  let revisits = 0;
  /** Lines ended since the last key, value or indicator. */
  let lines = 0;
  /** Blank lines directly before this token, and the most in a row since the last key or value. */
  let blankRun = 0;
  let longestBlankRun = 0;
  let scalarText = false;
  // The first line break only ends the line it is on.
  const ifEveryLevelEnds = (): number => Math.max(0, lines - 1) * parser.stack.length;

  for (const lexeme of new yaml.Lexer().lex(text)) {
    // A scalar's text is a key or value whatever character it starts with.
    const token: string = scalarText ? '' : lexeme;
    const first = token.charAt(0);
    scalarText = token === SCALAR_MARKER;
    if (first === '\n' || first === '\r') {
      lines += 1;
      blankRun += 1;
      longestBlankRun = Math.max(longestBlankRun, blankRun);
    } else if (first === '#') {
      revisits += longestBlankRun;
      blankRun = 0;
    } else if (first !== ' ' && first !== '\t') {
      revisits += ifEveryLevelEnds();
      // An anchor, a tag or an indicator joins the item the lines come before;
      // anything else completes it.
      const property = first === '&' || first === '!';
      if (!property) lines = 0;
      if (!property && token !== '-' && token !== '?') longestBlankRun = 0;
      blankRun = 0;
    }
    if (revisits > MAX_LINE_REVISITS) throw tooManyLines();
    yield* parser.next(lexeme);
    // Above the collections is the document, and below them at most one scalar.
    if (parser.stack.length > MAX_SPEC_DEPTH + 2) {
      throw new YamlSpecError(
        'nesting_too_deep',
        `The document exceeds the ${MAX_SPEC_DEPTH} level nesting limit`,
        MAX_SPEC_DEPTH,
      );
    }
  }
  if (revisits + ifEveryLevelEnds() > MAX_LINE_REVISITS) throw tooManyLines();
  yield* parser.end();
}

function tooManyLines(): YamlSpecError {
  return new YamlSpecError('syntax', 'The document has too many blank or comment lines in a row');
}

/** The composed document as plain data, in one walk in document order. */
function toPlainData(yaml: YamlPackage, text: string, contents: YamlNode | null): unknown {
  // An alias names the latest anchor of that name before it, so an anchor
  // always replaces an earlier one, and is recorded before what is inside it.
  const anchors = new Map<string, Anchored>();
  let aliases = 0;
  /** `Anchored.uses` of the node read last. */
  let uses = 1;

  const anchor = (node: YamlNode, value: unknown, scalar: boolean): Anchored | null => {
    if (!node.anchor) return null;
    const anchored = { value, scalar, count: 1, uses: 1 };
    anchors.set(node.anchor, anchored);
    return anchored;
  };

  const follow = (alias: YamlAlias): Anchored => {
    const anchored = anchors.get(alias.source);
    if (anchored === undefined) {
      throw syntaxError(
        `Unresolved alias (the anchor must be set before the alias): ${alias.source}`,
        text,
        alias.range?.[0],
      );
    }
    aliases += 1;
    if (aliases > MAX_SPEC_ALIASES) {
      throw new YamlSpecError(
        'too_many_aliases',
        `The document's alias count is over the limit of ${MAX_SPEC_ALIASES}`,
        MAX_SPEC_ALIASES,
      );
    }
    anchored.count += 1;
    uses = anchored.count * anchored.uses;
    if (uses > MAX_SPEC_ANCHOR_USES) {
      throw new YamlSpecError(
        'too_many_aliases',
        `The alias count of an anchor is over the limit: it, or something inside it, ` +
          `is used at more than ${MAX_SPEC_ANCHOR_USES} places`,
        MAX_SPEC_ANCHOR_USES,
      );
    }
    return anchored;
  };

  const memberName = (key: YamlNode | null): string => {
    let value: unknown = null;
    if (key !== null && yaml.isAlias(key)) {
      const anchored = follow(key as YamlAlias);
      if (!anchored.scalar) throw nonScalarKey();
      value = anchored.value;
    } else if (key !== null) {
      if (!yaml.isScalar(key)) throw nonScalarKey();
      value = read(key);
    }
    return value === null || value === undefined ? '' : String(value);
  };

  // Recursive: `parserTokens` bounds the depth.
  const read = (node: YamlNode | null): unknown => {
    uses = 1;
    if (node === null) return null;
    if (yaml.isAlias(node)) return follow(node as YamlAlias).value;

    if (yaml.isMap(node)) {
      const map: Record<string, unknown> = {};
      const anchored = anchor(node, map, false);
      let most = 0;
      for (const { key, value } of (node as YamlMap).items) {
        const name = memberName(key);
        most = Math.max(most, uses);
        if (Object.hasOwn(map, name)) {
          throw syntaxError('Map keys must be unique', text, key?.range?.[0]);
        }
        const member = read(value);
        most = Math.max(most, uses);
        if (name === '__proto__') {
          // Assigning it would set the object's prototype.
          Object.defineProperty(map, name, {
            value: member,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        } else {
          map[name] = member;
        }
      }
      if (anchored !== null) anchored.uses = most;
      uses = most;
      return map;
    }

    if (yaml.isSeq(node)) {
      const list: unknown[] = [];
      const anchored = anchor(node, list, false);
      let most = 0;
      for (const item of (node as YamlSeq).items) {
        list.push(read(item));
        most = Math.max(most, uses);
      }
      if (anchored !== null) anchored.uses = most;
      uses = most;
      return list;
    }

    const { value } = node as YamlScalar;
    anchor(node, value, true);
    return value;
  };

  return read(contents);
}

function nonScalarKey(): YamlSpecError {
  return new YamlSpecError(
    'non_scalar_key',
    'Every mapping key in the OpenAPI document must be a string',
  );
}

/** A `syntax` error with the line and column of `offset`, and a pointer into that line. */
function syntaxError(message: string, text: string, offset: number | undefined): YamlSpecError {
  if (offset === undefined || offset < 0) return new YamlSpecError('syntax', message);
  const at = Math.min(offset, text.length);
  let line = 1;
  let lineStart = 0;
  for (let end = text.indexOf('\n'); end !== -1 && end < at; end = text.indexOf('\n', lineStart)) {
    line += 1;
    lineStart = end + 1;
  }
  const lineEnd = text.indexOf('\n', at);
  const from = Math.max(lineStart, at - EXCERPT_BEFORE);
  const to = Math.min(lineEnd === -1 ? text.length : lineEnd, from + EXCERPT_LENGTH);
  const excerpt = text.slice(from, to).trimEnd();
  return new YamlSpecError(
    'syntax',
    `${message} at line ${line}, column ${at - lineStart + 1}:\n\n` +
      `${excerpt}\n${' '.repeat(at - from)}^\n`,
  );
}
