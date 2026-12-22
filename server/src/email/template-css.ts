/**
 * Inline styles of an email template, compiled from a closed set.
 *
 * A style is read as a list of `property: value` declarations whose values are
 * built only from numbers, colours, keywords, a few functions and, where they
 * mean something, quoted font names and a checked `url(...)`. Anything else is
 * refused: escapes, comments, at-rules, custom properties, and every property
 * and function not listed here. The result is written from what was read, with
 * each URL replaced by the absolute one that was checked.
 */

import {
  placeholderNames,
  resolveDestination,
  type LinkPolicy,
  type Refuse,
} from './link-policy.js';

/** Properties a template may set. None of them loads a resource except through `url(...)`. */
const PROPERTIES: ReadonlySet<string> = new Set([
  'background',
  'background-color',
  'background-image',
  'background-position',
  'background-repeat',
  'background-size',
  'border',
  'border-bottom',
  'border-bottom-color',
  'border-bottom-left-radius',
  'border-bottom-right-radius',
  'border-bottom-style',
  'border-bottom-width',
  'border-collapse',
  'border-color',
  'border-left',
  'border-left-color',
  'border-left-style',
  'border-left-width',
  'border-radius',
  'border-right',
  'border-right-color',
  'border-right-style',
  'border-right-width',
  'border-spacing',
  'border-style',
  'border-top',
  'border-top-color',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-top-style',
  'border-top-width',
  'border-width',
  'box-shadow',
  'box-sizing',
  'caption-side',
  'clear',
  'color',
  'direction',
  'display',
  'empty-cells',
  'float',
  'font',
  'font-family',
  'font-size',
  'font-style',
  'font-variant',
  'font-weight',
  'height',
  'letter-spacing',
  'line-height',
  'list-style',
  'list-style-position',
  'list-style-type',
  'margin',
  'margin-bottom',
  'margin-left',
  'margin-right',
  'margin-top',
  'max-height',
  'max-width',
  'min-height',
  'min-width',
  'opacity',
  'outline',
  'overflow',
  'overflow-wrap',
  'padding',
  'padding-bottom',
  'padding-left',
  'padding-right',
  'padding-top',
  'table-layout',
  'text-align',
  'text-decoration',
  'text-decoration-color',
  'text-decoration-line',
  'text-decoration-style',
  'text-indent',
  'text-overflow',
  'text-shadow',
  'text-transform',
  'unicode-bidi',
  'vertical-align',
  'visibility',
  'white-space',
  'width',
  'word-break',
  'word-spacing',
  'word-wrap',
  // What Outlook and the mobile clients need to lay a table-based message out.
  '-ms-interpolation-mode',
  '-ms-text-size-adjust',
  '-webkit-text-size-adjust',
  'mso-hide',
  'mso-line-height-rule',
  'mso-padding-alt',
  'mso-table-lspace',
  'mso-table-rspace',
  'mso-text-raise',
]);

/** Properties that may load an image from an allowed host. */
const URL_PROPERTIES: ReadonlySet<string> = new Set(['background', 'background-image']);

/** Properties that may name a font in quotes. */
const FONT_PROPERTIES: ReadonlySet<string> = new Set(['font', 'font-family']);

/** Functions that compute a colour, a length or a gradient from their own arguments. */
const FUNCTIONS: ReadonlySet<string> = new Set([
  'calc',
  'hsl',
  'hsla',
  'linear-gradient',
  'radial-gradient',
  'rgb',
  'rgba',
]);

const COMMENT_OPENING = '/*';
const URL_FUNCTION = 'url';
/** Longest name echoed back in a refusal. */
const MAX_ECHOED_NAME = 40;

// Sticky scanners: every use sets lastIndex first, so one shared instance is safe.
const SEPARATORS = /[\t\n\f\r ;]*/y;
const PROPERTY = /(-?[a-z][a-z-]*)[\t\n\f\r ]*:/iy;
const FUNCTION = /(-?[a-z][a-z-]*)\(/iy;
/** The rest of a `url(` token: a quoted string or a run without quotes, spaces or parentheses. */
const URL_ARGUMENT =
  /[\t\n\f\r ]*(?:"([^"\\\u0000-\u001f]*)"|'([^'\\\u0000-\u001f]*)'|([^\s"'()\\]+))[\t\n\f\r ]*\)/y;
const FONT_NAME = /"[^"\\\u0000-\u001f]*"|'[^'\\\u0000-\u001f]*'/y;
/** Whitespace, a hex colour, a number with its unit, a keyword, an operator, or `!important`. */
const VALUE_TOKEN =
  /[\t\n\f\r ]+|#[0-9a-f]{3,8}|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|[a-z]+)?|-{0,2}[a-z_][a-z0-9_-]*|[,/*+-]|![\t\n\f\r ]*important/iy;
/** What a URL parser leaves alone in a path or query but an unquoted CSS `url(...)` may not hold. */
const CSS_URL_DELIMITERS = /['()\\]/g;

/** Match a sticky `pattern` at exactly `index`. */
function matchAt(pattern: RegExp, source: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(source);
}

/** Write a checked URL as an unquoted CSS `url(...)`. */
function cssUrl(href: string): string {
  const escaped = href.replace(
    CSS_URL_DELIMITERS,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `url(${escaped})`;
}

/** Compile the value of a `style` attribute, already decoded, or refuse it. */
export function compileInlineStyle(style: string, policy: LinkPolicy, refuse: Refuse): string {
  if (placeholderNames(style).length > 0) refuse('placeholder in CSS');
  if (style.includes(COMMENT_OPENING)) refuse('CSS comment');

  const declarations: string[] = [];
  let index = 0;
  for (;;) {
    index += matchAt(SEPARATORS, style, index)?.[0].length ?? 0;
    if (index >= style.length) break;
    const named = matchAt(PROPERTY, style, index);
    if (!named) refuse('malformed CSS declaration');
    const property = (named[1] ?? '').toLowerCase();
    if (!PROPERTIES.has(property)) {
      refuse(`unsupported CSS property '${property.slice(0, MAX_ECHOED_NAME)}'`);
    }
    index += named[0].length;

    let value = '';
    let depth = 0;
    while (index < style.length && style[index] !== ';') {
      const opening = matchAt(FUNCTION, style, index);
      if (opening) {
        const name = (opening[1] ?? '').toLowerCase();
        index += opening[0].length;
        if (name === URL_FUNCTION) {
          if (depth > 0 || !URL_PROPERTIES.has(property)) refuse(`CSS url() in '${property}'`);
          const argument = matchAt(URL_ARGUMENT, style, index);
          if (!argument) refuse('malformed CSS url()');
          const target = argument[1] ?? argument[2] ?? argument[3] ?? '';
          value += cssUrl(resolveDestination(target, 'CSS url()', policy, refuse));
          index += argument[0].length;
          continue;
        }
        if (!FUNCTIONS.has(name)) {
          refuse(`unsupported CSS function '${name.slice(0, MAX_ECHOED_NAME)}()'`);
        }
        value += `${name}(`;
        depth += 1;
        continue;
      }
      if (style[index] === ')') {
        if (depth === 0) refuse('malformed CSS value');
        value += ')';
        depth -= 1;
        index += 1;
        continue;
      }
      const token =
        (FONT_PROPERTIES.has(property) ? matchAt(FONT_NAME, style, index) : null) ??
        matchAt(VALUE_TOKEN, style, index);
      if (!token) refuse(`unsupported CSS value in '${property}'`);
      value += token[0];
      index += token[0].length;
    }
    if (depth !== 0) refuse('malformed CSS value');
    value = value.trim();
    if (value !== '') declarations.push(`${property}:${value}`);
  }
  return declarations.join(';');
}
