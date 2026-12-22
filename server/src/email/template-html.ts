/**
 * The HTML body of an email template, compiled from a closed set.
 *
 * The source is read by a WHATWG-conforming tokenizer, so tags, attributes and
 * character references are split and decoded exactly as an HTML renderer
 * splits and decodes them, and any parse error is refused instead of repaired.
 * Only the elements and attributes listed here are accepted. The result is then
 * **written from the tokens that were checked** — every value quoted and
 * escaped, every link absolute — so what is mailed is what was checked, and no
 * mail client is left anything to interpret differently.
 *
 * None of the listed elements switches the tokenizer to another content model
 * (`<style>`, `<title>`, `<textarea>`, `<svg>`, … are not listed), so tokens
 * alone describe the document and no tree is built. The work is linear in the
 * size of the source.
 */

import { Tokenizer } from 'parse5';

import {
  checkTextUrls,
  hasActionUrl,
  isActionUrlVariable,
  linkVariable,
  resolveDestination,
  type LinkPolicy,
  type Refuse,
} from './link-policy.js';
import { compileInlineStyle } from './template-css.js';

const attributes = (...names: string[]): ReadonlySet<string> => new Set(names);

/** Attributes any listed element may carry. */
const GLOBAL_ATTRIBUTES = attributes(
  'align',
  'aria-hidden',
  'aria-label',
  'class',
  'dir',
  'id',
  'lang',
  'role',
  'style',
  'title',
);

const NO_ATTRIBUTES = attributes();
const ROW_ATTRIBUTES = attributes('bgcolor', 'height', 'valign');
const COLUMN_ATTRIBUTES = attributes('span', 'valign', 'width');
const CELL_ATTRIBUTES = attributes(
  'abbr',
  'background',
  'bgcolor',
  'colspan',
  'headers',
  'height',
  'nowrap',
  'rowspan',
  'scope',
  'valign',
  'width',
);

/** Elements a template may use, with the attributes each takes besides the global ones. */
const ELEMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map<string, ReadonlySet<string>>([
  ...[
    'abbr',
    'address',
    'article',
    'aside',
    'b',
    'big',
    'blockquote',
    'caption',
    'center',
    'cite',
    'code',
    'dd',
    'del',
    'div',
    'dl',
    'dt',
    'em',
    'figcaption',
    'figure',
    'footer',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'head',
    'header',
    'html',
    'i',
    'ins',
    'kbd',
    'main',
    'mark',
    'nav',
    'p',
    'pre',
    'q',
    's',
    'samp',
    'section',
    'small',
    'span',
    'strike',
    'strong',
    'sub',
    'sup',
    'tt',
    'u',
    'var',
    'wbr',
  ].map((name): [string, ReadonlySet<string>] => [name, NO_ATTRIBUTES]),
  ['a', attributes('href', 'name', 'rel', 'target')],
  ['body', attributes('alink', 'background', 'bgcolor', 'link', 'text', 'vlink')],
  ['br', attributes('clear')],
  ['col', COLUMN_ATTRIBUTES],
  ['colgroup', COLUMN_ATTRIBUTES],
  ['font', attributes('color', 'face', 'size')],
  ['hr', attributes('color', 'noshade', 'size', 'width')],
  ['img', attributes('alt', 'border', 'height', 'hspace', 'src', 'vspace', 'width')],
  ['li', attributes('type', 'value')],
  ['ol', attributes('reversed', 'start', 'type')],
  [
    'table',
    attributes(
      'background',
      'bgcolor',
      'border',
      'cellpadding',
      'cellspacing',
      'frame',
      'height',
      'rules',
      'summary',
      'width',
    ),
  ],
  ['tbody', ROW_ATTRIBUTES],
  ['td', CELL_ATTRIBUTES],
  ['tfoot', ROW_ATTRIBUTES],
  ['th', CELL_ATTRIBUTES],
  ['thead', ROW_ATTRIBUTES],
  ['tr', ROW_ATTRIBUTES],
  ['ul', attributes('type')],
]);

/** The listed attributes whose value is a URL. Every other one is inert text. */
const LINK_ATTRIBUTES = attributes('background', 'href', 'src');

/** Longest name echoed back in a refusal. */
const MAX_ECHOED_NAME = 40;

const TEXT_SPECIALS = /[&<>]/g;
const ATTRIBUTE_SPECIALS = /[&<>"]/g;
const REFERENCES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

function escapeWith(specials: RegExp, value: string): string {
  return value.replace(specials, (character) => REFERENCES[character] ?? character);
}

function echo(name: string): string {
  return name.length > MAX_ECHOED_NAME ? `${name.slice(0, MAX_ECHOED_NAME)}…` : name;
}

/** The value to write for one accepted attribute, or a refusal. */
function compileAttribute(
  tag: string,
  key: string,
  value: string,
  policy: LinkPolicy,
  refuse: Refuse,
): string {
  if (key === 'style') return compileInlineStyle(value, policy, refuse);
  const variable = linkVariable(value, key, refuse);
  if (variable !== null) {
    // A single-use link is only ever the target of an anchor.
    if (isActionUrlVariable(variable) && (tag !== 'a' || key !== 'href')) {
      refuse(`action URL must be the entire anchor href, not ${key}`);
    }
    // Checked with its value before each send.
    return `{{${variable}}}`;
  }
  if (LINK_ATTRIBUTES.has(key)) {
    // `#section` stays inside the message, so it has no destination to check.
    if (key === 'href' && value.startsWith('#')) return value;
    return resolveDestination(value, key, policy, refuse);
  }
  checkTextUrls(value, policy, refuse);
  return value;
}

/**
 * Compile `source` to the HTML that will be mailed, with its `{{placeholders}}`
 * still in place, or refuse it.
 *
 * In the result a placeholder is either plain text between tags or, for a
 * `*_url` variable, a whole double-quoted attribute value, so HTML-escaping the
 * value substituted for it is always enough.
 */
export function compileTemplateHtml(source: string, policy: LinkPolicy, refuse: Refuse): string {
  const output: string[] = [];
  let text = '';

  /** Check and write the text collected since the last tag. */
  function flushText(): void {
    if (text === '') return;
    if (hasActionUrl(text)) refuse('action URL outside an anchor href or text body');
    checkTextUrls(text, policy, refuse);
    output.push(escapeWith(TEXT_SPECIALS, text));
    text = '';
  }

  const tokenizer = new Tokenizer(
    {},
    {
      onStartTag({ tagName, attrs }): void {
        flushText();
        const allowed = ELEMENTS.get(tagName);
        if (!allowed) refuse(`unsupported HTML tag '${echo(tagName)}'`);
        let tag = `<${tagName}`;
        for (const { name, value } of attrs) {
          if (!allowed.has(name) && !GLOBAL_ATTRIBUTES.has(name)) {
            refuse(`unsupported HTML attribute '${echo(name)}' on <${tagName}>`);
          }
          const compiled = compileAttribute(tagName, name, value, policy, refuse);
          tag += ` ${name}="${escapeWith(ATTRIBUTE_SPECIALS, compiled)}"`;
        }
        output.push(`${tag}>`);
      },
      onEndTag({ tagName }): void {
        flushText();
        if (!ELEMENTS.has(tagName)) refuse(`unsupported HTML tag '${echo(tagName)}'`);
        output.push(`</${tagName}>`);
      },
      onCharacter({ chars }): void {
        text += chars;
      },
      onWhitespaceCharacter({ chars }): void {
        text += chars;
      },
      onNullCharacter(): void {
        refuse('malformed HTML (null character)');
      },
      onComment(): void {
        refuse('HTML comment');
      },
      onDoctype(): void {
        refuse('HTML doctype');
      },
      onEof(): void {
        flushText();
      },
      onParseError({ code, startLine }): void {
        refuse(`malformed HTML (${code} on line ${startLine})`);
      },
    },
  );
  tokenizer.write(source, true);
  return output.join('');
}
