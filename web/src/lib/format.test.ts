import { describe, expect, it } from 'vitest';
import { characterLength, humanize, initials, truncate } from './format';

describe('humanize', () => {
  it('turns snake_case and dotted identifiers into sentence case', () => {
    expect(humanize('auth.login')).toBe('Auth login');
    expect(humanize('message.thread_create')).toBe('Message thread create');
    expect(humanize('access_request')).toBe('Access request');
    expect(humanize('  user  ')).toBe('User');
    expect(humanize('')).toBe('');
  });

  it('spells acronyms in capitals wherever they fall', () => {
    expect(humanize('api')).toBe('API');
    expect(humanize('api.publish')).toBe('API publish');
    expect(humanize('god.delete_api')).toBe('God delete API');
    expect(humanize('api.auth_plugin_changed')).toBe('API auth plugin changed');
    expect(humanize('admin.smtp_test')).toBe('Admin SMTP test');
    expect(humanize('captcha_secret')).toBe('CAPTCHA secret');
    expect(humanize('acl_group')).toBe('ACL group');
    expect(humanize('jwt_auth')).toBe('JWT auth');
    expect(humanize('target_id')).toBe('Target ID');
    expect(humanize('invoke_url')).toBe('Invoke URL');
    expect(humanize('cors_origins')).toBe('CORS origins');
    expect(humanize('client_ip')).toBe('Client IP');
    expect(humanize('tls_verify')).toBe('TLS verify');
    expect(humanize('sso.login')).toBe('SSO login');
    expect(humanize('allowed_ids')).toBe('Allowed IDs');
  });

  it('leaves words that merely contain an acronym alone', () => {
    expect(humanize('rapid_ship')).toBe('Rapid ship');
    expect(humanize('identity.update')).toBe('Identity update');
    expect(humanize('description')).toBe('Description');
  });
});

describe('initials', () => {
  it('gives every avatar tile the same letters for the same name', () => {
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('Ada King Lovelace')).toBe('AL');
    expect(initials('alice')).toBe('AL');
    expect(initials('  ')).toBe('?');
  });
});

describe('truncate', () => {
  it('keeps a value within the limit and cuts a longer one with an ellipsis', () => {
    expect(truncate('abc', 3)).toBe('abc');
    expect(truncate('abcd', 3)).toBe('ab…');
    expect(truncate('abcd', 3)).toHaveLength(3);
  });

  it('counts code points, so it never splits a surrogate pair', () => {
    // '😀' is one code point in two UTF-16 code units.
    expect(truncate('ab😀c', 4)).toBe('ab😀c');
    expect(truncate('a😀bc', 3)).toBe('a😀…');
    expect(truncate('ab😀cd', 3)).toBe('ab…');
    expect(truncate('😀'.repeat(5), 3)).toBe('😀😀…');
    expect(characterLength(truncate('😀'.repeat(300), 200))).toBe(200);
  });
});

describe('characterLength', () => {
  it('counts code points as the server does', () => {
    expect(characterLength('')).toBe(0);
    expect(characterLength('abc')).toBe(3);
    expect(characterLength(`${'a'.repeat(199)}😀`)).toBe(200);
  });
});
