import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isExactHttpOrigin, isValidCorsOrigin, isWildcardCorsOrigin } from './cors-origins.js';
import { wsOriginsFor } from './service.js';

describe('CORS and WebSocket origin validators', () => {
  const VALID_EXACT = [
    'http://example.com',
    'https://app.example.com',
    'http://localhost:3000',
    'https://127.0.0.1:8443',
    'https://[::1]:8443',
    'https://[2001:db8::1]',
    'HTTPS://APP.EXAMPLE.COM:8080',
    'https://bücher.de',
    'https://ex%41mple.com',
  ];

  const OVER_512_BYTES_EXACT = `https://${'中'.repeat(200)}.cn`; // 211 UTF-16 chars, 611 UTF-8 bytes
  const OVER_512_BYTES_WILDCARD = `*.${'中'.repeat(200)}.cn`; // 205 UTF-16 chars, 605 UTF-8 bytes

  const INVALID_EXACT = [
    '',
    ' ',
    '*',
    '*.example.com',
    OVER_512_BYTES_EXACT,
    'https://*.example.com',
    'https://app.*.example.com',
    'https://app.example.com/',
    'https://app.example.com/v1',
    'https://app.example.com/a/..',
    'https://app.example.com/%2e%2e',
    'https://app.example.com\\foo',
    'https://app.example.com?x=1',
    'https://app.example.com?',
    'https://app.example.com#frag',
    'https://app.example.com#',
    'https://user@app.example.com',
    'https://user:pass@app.example.com',
    'https://@app.example.com',
    'https://app.example.com:',
    'https://app.example.com:99999',
    'https://app.example.com:abc',
    'https://app.example.com:-1',
    'https://:8080',
    'https://',
    'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'ws://app.example.com',
    'wss://app.example.com',
    'ftp://app.example.com',
    'javascript:alert(1)',
    'null',
    'app.example.com',
    'https://app.example.com extra',
    'https://app.example.com\n',
  ];

  const VALID_WILDCARDS = ['*.example.com', '*.sub.example.com', '*.example.com.', '*.bücher.de'];

  const INVALID_WILDCARDS = [
    '*',
    '*.',
    OVER_512_BYTES_WILDCARD,
    '*example.com',
    '*.*.example.com',
    '*.ex%41mple.com',
    '*.example.com:8080',
    '*.example.com/path',
    '*.example.com?x=1',
    '*.example.com#frag',
    '*.user@example.com',
    '*.127.0.0.1',
    '*.127.1',
    '*.-example.com',
    '*.example-.com',
    '*.example..com',
    'https://*.example.com',
  ];

  it('accepts exact literal HTTP(S) origins and rejects malformed forms', () => {
    for (const origin of VALID_EXACT) {
      assert.equal(isExactHttpOrigin(origin), true, `expected valid exact origin: ${origin}`);
      assert.equal(isValidCorsOrigin(origin), true, `expected valid CORS origin: ${origin}`);
    }
    for (const origin of INVALID_EXACT) {
      assert.equal(isExactHttpOrigin(origin), false, `expected invalid exact origin: ${origin}`);
    }
  });

  it('validates wildcard subdomain CORS entries to match Edge', () => {
    for (const origin of VALID_WILDCARDS) {
      assert.equal(isWildcardCorsOrigin(origin), true, `expected valid wildcard: ${origin}`);
      assert.equal(isValidCorsOrigin(origin), true, `expected valid CORS wildcard: ${origin}`);
      assert.equal(isExactHttpOrigin(origin), false, `wildcard is not exact: ${origin}`);
    }
    for (const origin of INVALID_WILDCARDS) {
      assert.equal(isWildcardCorsOrigin(origin), false, `expected invalid wildcard: ${origin}`);
    }
    assert.equal(isValidCorsOrigin('*'), true);
  });

  it('rejects malformed origins in isValidCorsOrigin', () => {
    for (const origin of INVALID_EXACT.filter(
      (candidate) => candidate !== '*' && candidate !== '*.example.com',
    )) {
      assert.equal(isValidCorsOrigin(origin), false, `expected invalid CORS origin: ${origin}`);
    }
  });
});

describe('wsOriginsFor', () => {
  it('mirrors only exact literal HTTP(S) origins when enforcement is enabled or omitted', () => {
    assert.deepEqual(
      wsOriginsFor({
        allowed_origins: [
          'https://app.example.com',
          'http://localhost:3000',
          'https://[::1]:8443',
          '*.example.com',
          'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          'https://app.example.com/v1',
          'https://app.example.com/',
          'https://app.example.com?x=1',
          'https://app.example.com#frag',
          'https://user@app.example.com',
          'https://*.example.com',
          'https://app.example.com:99999',
          'ws://app.example.com',
          `https://${'中'.repeat(200)}.cn`,
        ],
        allow_credentials: false,
      }),
      ['https://app.example.com', 'http://localhost:3000', 'https://[::1]:8443'],
    );
  });

  it('returns an empty list for null, enforce_websocket_origins: false, or wildcard *', () => {
    assert.deepEqual(wsOriginsFor(null), []);
    assert.deepEqual(
      wsOriginsFor({
        allowed_origins: ['https://app.example.com'],
        allow_credentials: false,
        enforce_websocket_origins: false,
      }),
      [],
    );
    assert.deepEqual(
      wsOriginsFor({
        allowed_origins: ['*', 'https://app.example.com'],
        allow_credentials: false,
      }),
      [],
    );
    assert.deepEqual(
      wsOriginsFor({
        allowed_origins: ['https://app.example.com'],
        allow_credentials: false,
        enforce_websocket_origins: true,
      }),
      ['https://app.example.com'],
    );
  });
});
