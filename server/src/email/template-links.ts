/**
 * The email template policy: what a template may contain and where it may link.
 *
 * - {@link compileTemplate} turns a stored or submitted template into the
 *   content that is rendered: the HTML body rebuilt from a closed set of
 *   elements, attributes and styles (`template-html.ts`), the subject and text
 *   body checked and left as written. The settings service calls it to refuse a
 *   save; the email service calls it before every render and renders its result.
 * - {@link compileRawHtml} does the same for HTML substituted into a template.
 * - {@link checkUrlVariables} and {@link validateRenderedTextLinks} check what
 *   only a send knows: the values.
 */

import { validationFailed } from '../lib/errors.js';
import {
  checkTextUrls,
  isUrlVariable,
  linkPolicy,
  linkVariable,
  placeholderNames,
  resolveDestination,
  TEMPLATE_LINK_HOSTS_SETTING,
  type LinkPolicy,
  type LinkPolicyConfig,
  type Refuse,
} from './link-policy.js';
import { compileTemplateHtml } from './template-html.js';
import type { EmailTemplateContent, TemplateVars } from './templates.js';

export { TEMPLATE_LINK_HOSTS_SETTING };

const ACTION_URL = /\{\{\s*(?:reset_url|verification_url)\s*\}\}/g;
const CHARACTER_REFERENCE = /&#(x[0-9a-f]+|[0-9]+);?|&([a-z][a-z0-9]*);/gi;
const LINE_BREAKS = /[\r\n]/g;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
const SCRIPT_OR_DATA_SCHEME = /\b(?:j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t|d\s*a\s*t\s*a)\s*:/i;
const SCANNED_URL = /(?:https?\s*:\s*[/\\]{2}|[/\\]{2})[^\s<>"'()]+/gi;
const LINK_ATTRIBUTE =
  /\b(href|src|action|srcset|data|poster|formaction|background|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/gi;
const URL_STRIPPED_CHARACTERS = /[\u0000-\u0020\u007f]/g;
const WHITESPACE_RUN = /\s+/;
/** What ends a URL in plain text for every mail client. A no-break space, say, does not. */
const TEXT_DELIMITER = /[\t\n\r ]/;

// Decode structural entities and common typography. Unknown named entities are
// refused rather than relying on a mail client's possibly different decoder.
const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
  middot: '·',
  hellip: '…',
  copy: '©',
  reg: '®',
  ndash: '–',
  mdash: '—',
  colon: ':',
  sol: '/',
  bsol: '\\',
  equals: '=',
  Tab: '\t',
  NewLine: '\n',
};

/**
 * Decode the character references in a plain-text field or a compiled HTML
 * body, refusing anything a mail client might decode differently.
 */
function decodeEntities(value: string, refuse: Refuse): string {
  return value.replace(
    CHARACTER_REFERENCE,
    (_match: string, code: string | undefined, name: string | undefined) => {
      if (code) {
        const number = code.toLowerCase().startsWith('x')
          ? parseInt(code.slice(1), 16)
          : parseInt(code, 10);
        if (number === 0 || number > 0x10ffff || (number >= 0xd800 && number <= 0xdfff)) {
          refuse('invalid HTML entity');
        }
        return String.fromCodePoint(number);
      }
      if (!name || !Object.hasOwn(ENTITIES, name)) refuse('unsupported HTML entity');
      return ENTITIES[name] ?? refuse('unsupported HTML entity');
    },
  );
}

/** A refusal of one template field. Its details never carry a URL path or token. */
function refusalFor(subject: string, field: keyof EmailTemplateContent): Refuse {
  return (construct) => {
    throw validationFailed(
      `${subject} refuses ${construct}; check ${TEMPLATE_LINK_HOSTS_SETTING}`,
      { field, construct, setting: TEMPLATE_LINK_HOSTS_SETTING },
    );
  };
}

/** Check a subject or text body, which is mailed exactly as written. */
function checkTextField(source: string, action: boolean, policy: LinkPolicy, refuse: Refuse): void {
  function destination(value: string, construct: string): void {
    // The whole value of a lone placeholder is checked before each send.
    if (linkVariable(value, construct, refuse) !== null) return;
    resolveDestination(value.replace(URL_STRIPPED_CHARACTERS, ''), construct, policy, refuse);
  }

  const references = decodeEntities(source, refuse);
  const decoded = references.replace(LINE_BREAKS, ' ').replace(CONTROL_CHARACTERS, '');
  if (SCRIPT_OR_DATA_SCHEME.test(decoded)) refuse('javascript: or data: scheme');
  // A URL parser strips control characters, so they are deleted for the scan;
  // a mail client autolinking text splits at them instead, so the text is also
  // scanned with them as spaces — otherwise a TAB hides a second URL in the
  // first one's path.
  const split = references.replace(CONTROL_CHARACTERS, ' ');
  for (const scanned of [decoded, split]) {
    for (const match of scanned.matchAll(SCANNED_URL)) destination(match[0], 'absolute URL');
  }
  for (const match of decoded.matchAll(LINK_ATTRIBUTE)) {
    const key = (match[1] ?? '').toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (key === 'srcset' && placeholderNames(value).length === 0) {
      for (const candidate of value.split(',')) {
        destination(candidate.trim().split(WHITESPACE_RUN)[0] ?? '', key);
      }
    } else {
      destination(value, key);
    }
  }
  for (const match of references.matchAll(ACTION_URL)) {
    if (!action) refuse('action URL outside an anchor href or text body');
    const before = references[match.index - 1];
    const after = references[match.index + match[0].length];
    if ((before && !TEXT_DELIMITER.test(before)) || (after && !TEXT_DELIMITER.test(after))) {
      refuse('concatenated action URL in text');
    }
  }
}

/**
 * The content a template is rendered from, or a `VALIDATION_FAILED` naming the
 * field and what was refused in it.
 *
 * The HTML body is rebuilt from what was checked, so it can differ from the
 * source in spelling (quoting, entities, absolute links) but not in meaning.
 */
export function compileTemplate(
  content: EmailTemplateContent,
  config: LinkPolicyConfig,
): EmailTemplateContent {
  const policy = linkPolicy(config);
  checkTextField(content.subject, false, policy, refusalFor('Email template subject', 'subject'));
  const body_html = compileTemplateHtml(
    content.body_html,
    policy,
    refusalFor('Email template body_html', 'body_html'),
  );
  checkTextField(
    content.body_text,
    true,
    policy,
    refusalFor('Email template body_text', 'body_text'),
  );
  return { subject: content.subject, body_html, body_text: content.body_text };
}

/**
 * The HTML substituted for a raw variable, under the same rules as a template
 * body. It is compiled on its own, so it can neither rely on the markup around
 * it nor leave a tag open for the text that follows it.
 */
export function compileRawHtml(html: string, config: LinkPolicyConfig): string {
  return compileTemplateHtml(
    html,
    linkPolicy(config),
    refusalFor('Email template body_html', 'body_html'),
  );
}

/** The `*_url` variables a template uses, each once. */
export function templateUrlVariables(content: EmailTemplateContent): string[] {
  const names = [content.subject, content.body_html, content.body_text].flatMap(placeholderNames);
  return [...new Set(names)].filter(isUrlVariable);
}

/** Refuse a value the policy does not allow for a `*_url` variable that is about to be sent. */
export function checkUrlVariables(
  names: readonly string[],
  vars: TemplateVars,
  config: LinkPolicyConfig,
): void {
  const policy = linkPolicy(config);
  const refuse = refusalFor('Email body_html', 'body_html');
  for (const name of names) {
    const value = vars[name];
    if (value === undefined || value === null || value === '') continue;
    resolveDestination(String(value), name, policy, refuse);
  }
}

/**
 * Refuse an absolute `http(s)://` URL in a real rendering that points off the
 * portal origin and the link allowlist (#324).
 *
 * {@link compileTemplate} judges a template before its values are known.
 * Escaped text such as `Big Data: Ops` or `Bob//Team` is not a destination, but
 * mail clients autolink an explicit URL in text, so this pass reads the message
 * the recipient actually gets — covering a URL inside a value as well as one a
 * value completes next to template text.
 */
export function validateRenderedTextLinks(
  rendered: EmailTemplateContent,
  config: LinkPolicyConfig,
): void {
  const policy = linkPolicy(config);
  for (const field of ['subject', 'body_html', 'body_text'] as const) {
    const refuse = refusalFor(`Email ${field}`, field);
    // The subject and text body are shown verbatim; only HTML decodes references.
    const text = field === 'body_html' ? decodeEntities(rendered[field], refuse) : rendered[field];
    checkTextUrls(text, policy, refuse);
  }
}
