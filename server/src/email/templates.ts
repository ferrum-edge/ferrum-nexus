/**
 * Built-in transactional email templates plus the `{{placeholder}}` renderer.
 *
 * Every {@link EmailTemplateKey} has a default here. Admins may override any of
 * them from `PUT /api/admin/email-templates/:key`; the email service resolves
 * **DB override first, built-in default second** and never mixes the two.
 *
 * Rendering rules:
 *
 * - Placeholders are `{{snake_case}}`; an unknown or absent placeholder renders
 *   as the empty string so a half-filled template still sends.
 * - Values interpolated into `body_html` are **HTML-escaped**, so a display
 *   name of `<script>` can never become markup. The subject and `body_text` are
 *   plain text and are interpolated verbatim.
 * - A caller that deliberately supplies HTML (the mass-email composer) names
 *   those variables in `rawHtmlVars`; only those skip escaping.
 */

import { escapeHtml, type EmailTemplateKey } from '@ferrum-nexus/shared';

export { escapeHtml };

/** The three renderable parts of a template, as stored in `email_templates`. */
export interface EmailTemplateContent {
  subject: string;
  body_html: string;
  body_text: string;
}

/** A rendered message, ready for the outbox. */
export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/** Values substituted into a template. `null`/`undefined` render as empty. */
export type TemplateVars = Record<string, string | number | boolean | null | undefined>;

/** Options accepted by {@link renderTemplate}. */
export interface RenderOptions {
  /** Variables whose value is already HTML and must not be escaped. */
  rawHtmlVars?: readonly string[];
}

/** Placeholders every template may use, whatever its key. */
export const COMMON_TEMPLATE_VARIABLES = [
  'portal_name',
  'portal_url',
  'recipient_name',
  'recipient_email',
  'year',
] as const satisfies readonly string[];

/** A `{{name}}` placeholder, for the renderer and every check that reads a template. */
export const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** Retired secret placeholders are refused on save and always render empty. */
const REMOVED_TEMPLATE_VARIABLES: readonly string[] = ['reset_token', 'verification_token'];

/** Find a retired placeholder using the same syntax as the renderer. */
export function removedTemplateVariable(template: string): string | undefined {
  for (const match of template.matchAll(PLACEHOLDER)) {
    const name = match[1];
    if (name && REMOVED_TEMPLATE_VARIABLES.includes(name)) return name;
  }
  return undefined;
}

/**
 * Substitute `{{name}}` placeholders in `template`.
 *
 * `escape` decides whether values are HTML-escaped; `rawNames` exempts
 * individual variables from escaping (used for admin-authored HTML).
 */
export function interpolate(
  template: string,
  vars: TemplateVars,
  escape: boolean,
  rawNames: readonly string[] = [],
): string {
  return template.replace(PLACEHOLDER, (_match, name: string) => {
    if (REMOVED_TEMPLATE_VARIABLES.includes(name)) return '';
    const value = vars[name];
    if (value === undefined || value === null) return '';
    const text = String(value);
    if (!escape || rawNames.includes(name)) return text;
    return escapeHtml(text);
  });
}

/** Render a template's three parts with one set of variables. */
export function renderTemplate(
  content: EmailTemplateContent,
  vars: TemplateVars,
  options: RenderOptions = {},
): RenderedEmail {
  const raw = options.rawHtmlVars ?? [];
  return {
    // Subject and text body are plain text: escaping them would leak `&amp;`
    // into what the recipient reads.
    subject: interpolate(content.subject, vars, false),
    html: interpolate(content.body_html, vars, true, raw),
    text: interpolate(content.body_text, vars, false),
  };
}

/* ── Built-in defaults ──────────────────────────────────────────────────── */

/** Shared HTML shell so every default template looks like one product. */
function htmlDocument(body: string): string {
  return [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;',
    'font-size:15px;line-height:1.6;color:#1f2937">',
    body,
    '<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0" />',
    '<p style="font-size:12px;color:#6b7280">',
    '{{portal_name}} &middot; {{portal_url}}',
    '</p>',
    '</div>',
  ].join('');
}

/**
 * The template used for a key when no admin override exists.
 *
 * Keep the placeholder sets in sync with {@link TEMPLATE_VARIABLES} — the admin
 * UI shows that list next to the editor.
 */
export const DEFAULT_EMAIL_TEMPLATES: Readonly<Record<EmailTemplateKey, EmailTemplateContent>> = {
  verification: {
    subject: 'Verify your {{portal_name}} email address',
    body_html: htmlDocument(
      '<p>Hello {{recipient_name}},</p>' +
        '<p>Confirm your email address to finish setting up your {{portal_name}} account.</p>' +
        '<p><a href="{{verification_url}}">Verify my email address</a></p>' +
        '<p>If the link does not work, copy its address into your browser.</p>' +
        '<p>This link expires in 24 hours. If you did not create an account, ignore this email.</p>',
    ),
    body_text:
      'Hello {{recipient_name}},\n\n' +
      'Confirm your email address to finish setting up your {{portal_name}} account:\n\n' +
      '{{verification_url}}\n\n' +
      'This link expires in 24 hours. If you did not create an account, ignore this email.\n',
  },

  password_reset: {
    subject: 'Reset your {{portal_name}} password',
    body_html: htmlDocument(
      '<p>Hello {{recipient_name}},</p>' +
        '<p>Someone asked to reset the password for your {{portal_name}} account. ' +
        'Choose a new one with the link below.</p>' +
        '<p><a href="{{reset_url}}">Set a new password</a></p>' +
        '<p>If the link does not work, copy its address into your browser.</p>' +
        '<p>This link expires in one hour and can only be used once. Using it signs ' +
        'you out everywhere. If you did not ask for this, ignore this email — your ' +
        'password has not changed.</p>',
    ),
    body_text:
      'Hello {{recipient_name}},\n\n' +
      'Someone asked to reset the password for your {{portal_name}} account.\n' +
      'Choose a new one here:\n\n' +
      '{{reset_url}}\n\n' +
      'This link expires in one hour and can only be used once. Using it signs you\n' +
      'out everywhere. If you did not ask for this, ignore this email — your\n' +
      'password has not changed.\n',
  },

  access_approved: {
    subject: 'Access approved: {{api_name}}',
    body_html: htmlDocument(
      '<p>Hello {{recipient_name}},</p>' +
        '<p>Your request for access to <strong>{{api_name}}</strong> was approved by ' +
        '{{decided_by_name}}.</p>' +
        '<p>{{decision_note}}</p>' +
        '<p><a href="{{api_url}}">Open the API in the catalog</a></p>',
    ),
    body_text:
      'Hello {{recipient_name}},\n\n' +
      'Your request for access to {{api_name}} was approved by {{decided_by_name}}.\n\n' +
      '{{decision_note}}\n\n' +
      '{{api_url}}\n',
  },

  access_denied: {
    subject: 'Access request declined: {{api_name}}',
    body_html: htmlDocument(
      '<p>Hello {{recipient_name}},</p>' +
        '<p>Your request for access to <strong>{{api_name}}</strong> was declined by ' +
        '{{decided_by_name}}.</p>' +
        '<p>{{decision_note}}</p>' +
        '<p>You can reply to the provider from the portal if you need more context.</p>',
    ),
    body_text:
      'Hello {{recipient_name}},\n\n' +
      'Your request for access to {{api_name}} was declined by {{decided_by_name}}.\n\n' +
      '{{decision_note}}\n',
  },

  access_revoked: {
    subject: 'Access revoked: {{api_name}}',
    body_html: htmlDocument(
      '<p>Hello {{recipient_name}},</p>' +
        '<p>Your access to <strong>{{api_name}}</strong> has been revoked by ' +
        '{{revoked_by_name}}. Calls made with your gateway credentials will now be ' +
        'rejected for this API.</p>' +
        '<p>{{reason}}</p>',
    ),
    body_text:
      'Hello {{recipient_name}},\n\n' +
      'Your access to {{api_name}} has been revoked by {{revoked_by_name}}.\n' +
      'Calls made with your gateway credentials will now be rejected for this API.\n\n' +
      '{{reason}}\n',
  },

  // Deliberately announces *activity*, not one message's text. At most one of
  // these is sent per recipient per thread per coalescing window (see
  // `COALESCE_WINDOW_MS` in `messaging/service.ts`), so quoting a body would
  // promise a transcript the mail cannot keep: every later message in the same
  // window sends nothing. The link is the transcript.
  message_received: {
    subject: 'New activity from {{sender_name}}: {{thread_subject}}',
    body_html: htmlDocument(
      '<p>Hello {{recipient_name}},</p>' +
        '<p>{{sender_name}} posted in <strong>{{thread_subject}}</strong>.</p>' +
        '<p><a href="{{thread_url}}">Read and reply in {{portal_name}}</a></p>' +
        '<p>This is one notice for the conversation — open the thread to see ' +
        'everything that has been posted since you last looked.</p>',
    ),
    body_text:
      'Hello {{recipient_name}},\n\n' +
      '{{sender_name}} posted in {{thread_subject}}.\n\n' +
      'Read and reply: {{thread_url}}\n\n' +
      'This is one notice for the conversation — open the thread to see ' +
      'everything that has been posted since you last looked.\n',
  },

  mass: {
    // The admin authors the body; the template only frames it.
    subject: '{{subject}}',
    body_html: htmlDocument('{{body_html}}'),
    body_text: '{{body_text}}\n\n-- \n{{portal_name}} · {{portal_url}}\n',
  },

  credential_rotated: {
    subject: 'A gateway credential was rotated',
    body_html: htmlDocument(
      '<p>Hello {{recipient_name}},</p>' +
        '<p>The credential <strong>{{credential_label}}</strong> ' +
        '(&hellip;{{credential_last4}}) was rotated. The previous secret was revoked as ' +
        'part of the rotation and will stop working as soon as the gateway applies the ' +
        'change. Deploy the new value before callers retry.</p>' +
        '<p><a href="{{credentials_url}}">Review your credentials</a></p>' +
        '<p>If this was not you, contact an administrator immediately.</p>',
    ),
    body_text:
      'Hello {{recipient_name}},\n\n' +
      'The credential {{credential_label}} (...{{credential_last4}}) was rotated.\n' +
      'The previous secret was revoked as part of the rotation and will stop working as ' +
      'soon as the gateway applies the change. Deploy the new value before callers retry.\n\n' +
      '{{credentials_url}}\n\n' +
      'If this was not you, contact an administrator immediately.\n',
  },

  // At most one per API per recipient per `SPEC_CHANGE_EMAIL_WINDOW_MS`: a burst
  // of revisions sends the first, and the link is to the history of all of
  // them. `summary` and `changes` quote provider-written names, so they are
  // plain text here like every other value — escaped in the HTML body.
  spec_updated: {
    subject: '{{api_name}} spec {{headline}}',
    body_html: htmlDocument(
      '<p>Hello {{recipient_name}},</p>' +
        '<p>The specification of <strong>{{api_name}}</strong>, an API you have access to, ' +
        'was {{headline}}.</p>' +
        '<p>{{summary}}</p>' +
        '<p style="white-space:pre-line">{{changes}}</p>' +
        '<p><a href="{{changes_url}}">See what changed</a></p>' +
        '<p>This compares the structure of the two documents, so a change it does not list ' +
        'can still affect you. You asked for these on your profile page, where you can turn ' +
        'them off; you get at most one per API per clock hour.</p>',
    ),
    body_text:
      'Hello {{recipient_name}},\n\n' +
      'The specification of {{api_name}}, an API you have access to, was {{headline}}.\n\n' +
      '{{summary}}\n\n' +
      '{{changes}}\n\n' +
      'See what changed: {{changes_url}}\n\n' +
      'This compares the structure of the two documents, so a change it does not list can ' +
      'still affect you. You asked for these on your profile page, where you can turn them ' +
      'off; you get at most one per API per clock hour.\n',
  },
};

/**
 * Placeholders each template may use, surfaced to the admin template editor as
 * `available_variables`. Always includes {@link COMMON_TEMPLATE_VARIABLES}.
 */
export const TEMPLATE_VARIABLES: Readonly<Record<EmailTemplateKey, readonly string[]>> = {
  verification: [...COMMON_TEMPLATE_VARIABLES, 'verification_url'],
  password_reset: [...COMMON_TEMPLATE_VARIABLES, 'reset_url'],
  access_approved: [
    ...COMMON_TEMPLATE_VARIABLES,
    'api_name',
    'api_slug',
    'api_url',
    'decided_by_name',
    'decision_note',
  ],
  access_denied: [
    ...COMMON_TEMPLATE_VARIABLES,
    'api_name',
    'api_slug',
    'decided_by_name',
    'decision_note',
  ],
  access_revoked: [
    ...COMMON_TEMPLATE_VARIABLES,
    'api_name',
    'api_slug',
    'revoked_by_name',
    'reason',
  ],
  message_received: [
    ...COMMON_TEMPLATE_VARIABLES,
    'sender_name',
    'thread_subject',
    'message_preview',
    'thread_url',
  ],
  mass: [...COMMON_TEMPLATE_VARIABLES, 'subject', 'body_html', 'body_text'],
  credential_rotated: [
    ...COMMON_TEMPLATE_VARIABLES,
    'credential_label',
    'credential_last4',
    'credentials_url',
  ],
  spec_updated: [
    ...COMMON_TEMPLATE_VARIABLES,
    'api_name',
    'api_slug',
    'version',
    'headline',
    'summary',
    'changes',
    'changes_url',
  ],
};

/** Variables of the `mass` template that carry admin-authored HTML. */
export const MASS_RAW_HTML_VARS = ['body_html'] as const;
