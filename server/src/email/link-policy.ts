/**
 * Where an email may link: the portal's own origin and the hosts an operator
 * listed in `NEXUS_EMAIL_TEMPLATE_ALLOWED_LINK_HOSTS`.
 *
 * Shared by the template compiler (`template-html.ts`, `template-css.ts`) and
 * the text checks in `template-links.ts`, so a link means the same thing in an
 * attribute, in CSS and in text.
 */

import type { NexusConfig } from '../config/index.js';
import { PLACEHOLDER } from './templates.js';

export const TEMPLATE_LINK_HOSTS_SETTING = 'NEXUS_EMAIL_TEMPLATE_ALLOWED_LINK_HOSTS';

/** The configuration the link policy reads. */
export type LinkPolicyConfig = Pick<NexusConfig, 'publicUrl' | 'emailTemplateAllowedLinkHosts'>;

/** Refuses the template, naming what it refused. Never given a URL path, query or token. */
export type Refuse = (construct: string) => never;

/** The portal's origin and the extra hosts, resolved once per check. */
export interface LinkPolicy {
  portal: URL;
  allowedHosts: readonly string[];
}

/** Destination variables: the only placeholders a link may be. */
const URL_VARIABLE = /_url$/;
/** Destination variables whose value is a single-use sign-in link. */
const ACTION_URL_VARIABLES: ReadonlySet<string> = new Set(['reset_url', 'verification_url']);
const ACTION_URL = /\{\{\s*(?:reset_url|verification_url)\s*\}\}/;

const TABS_AND_LINE_BREAKS = /[\t\n\r]/g;
const LEADING_CONTROLS_AND_SPACES = /^[\u0000-\u0020]+/;
const BACKSLASHES = /\\/g;
const BRACES = /[{}]/g;
const UNSLASHED_WEB_SCHEME = /^https?:(?!\/\/)/i;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
const TEXT_URL = /https?:[/\\]{2}[^\s<>"'()]+/gi;

/** Resolve the policy a configuration describes. */
export function linkPolicy(config: LinkPolicyConfig): LinkPolicy {
  return {
    portal: new URL(config.publicUrl),
    allowedHosts: config.emailTemplateAllowedLinkHosts,
  };
}

/**
 * True when `name` is a destination variable (`portal_url`, `reset_url`, …).
 *
 * Every other variable is plain text — a display name, an API name, a note —
 * and is only ever interpolated as text (#324).
 */
export function isUrlVariable(name: string): boolean {
  return URL_VARIABLE.test(name);
}

/** True when `name` carries a single-use sign-in link. */
export function isActionUrlVariable(name: string): boolean {
  return ACTION_URL_VARIABLES.has(name);
}

/** True when `value` holds a placeholder for a single-use sign-in link. */
export function hasActionUrl(value: string): boolean {
  return ACTION_URL.test(value);
}

/** The names of every placeholder in `value`, in order, repeats included. */
export function placeholderNames(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER)].map((match) => match[1] ?? '');
}

/**
 * The destination variable a link consists of, or `null` for a link with no
 * placeholder. A placeholder must be the whole link and name a `*_url`
 * variable: joined to other text it could complete another destination, and a
 * plain-text value was never checked as one (#324).
 */
export function linkVariable(value: string, construct: string, refuse: Refuse): string | null {
  const variables = [...value.matchAll(PLACEHOLDER)];
  if (variables.length === 0) return null;
  const only = variables[0];
  if (variables.length !== 1 || only === undefined || only[0] !== value.trim()) {
    refuse(`concatenated placeholder in ${construct}`);
  }
  const name = only[1] ?? '';
  if (!isUrlVariable(name)) refuse(`non-URL placeholder in ${construct}`);
  return name;
}

/** Refuse a resolved URL off the portal origin and the allowlist, or with credentials. */
function assertAllowed(url: URL, construct: string, policy: LinkPolicy, refuse: Refuse): void {
  if (url.username || url.password) refuse(`URL credentials in ${construct}`);
  if (
    url.origin !== policy.portal.origin &&
    !policy.allowedHosts.includes(url.host.toLowerCase())
  ) {
    refuse(`host '${url.host}' in ${construct}`);
  }
}

/**
 * The absolute URL a link leads to, refusing any destination the policy does
 * not allow.
 *
 * A message has no base URL, so a relative link is resolved against the portal
 * and the caller emits the absolute result. `https:host/path` is refused rather
 * than resolved: whether it names a host or a path depends on the reader.
 */
export function resolveDestination(
  value: string,
  construct: string,
  policy: LinkPolicy,
  refuse: Refuse,
): string {
  // The value as a URL parser reads it.
  const read = value
    .replace(TABS_AND_LINE_BREAKS, '')
    .replace(LEADING_CONTROLS_AND_SPACES, '')
    .replace(BACKSLASHES, '/');
  if (UNSLASHED_WEB_SCHEME.test(read)) refuse(`URL scheme without '//' in ${construct}`);
  let url: URL;
  try {
    url = new URL(value, policy.portal);
  } catch {
    refuse(`invalid URL in ${construct}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    refuse(`unsupported scheme in ${construct}`);
  }
  assertAllowed(url, construct, policy, refuse);
  // Parsing drops tabs and line breaks, which could leave a `{{placeholder}}`
  // the source did not have. The result is a literal URL, never a template.
  return url.href.replace(BRACES, (brace) => (brace === '{' ? '%7B' : '%7D'));
}

/**
 * Refuse an explicit `http(s)://` URL in text that leads off the portal and the
 * allowlist: mail clients turn one into a link (#324).
 *
 * Only explicit URLs count. `Big Data: Ops` and `Bob//Team` are ordinary text.
 */
export function checkTextUrls(value: string, policy: LinkPolicy, refuse: Refuse): void {
  // A mail client splits text at a control character (TAB, VT, FF, …) rather
  // than joining around it, so each side is judged as its own URL.
  for (const match of value.replace(CONTROL_CHARACTERS, ' ').matchAll(TEXT_URL)) {
    let url: URL;
    try {
      url = new URL(match[0].replace(BACKSLASHES, '/'));
    } catch {
      refuse('invalid URL in text');
    }
    assertAllowed(url, 'text', policy, refuse);
  }
}
