import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mysqlTestUrl } from './mysql-test-url.js';

describe('mysqlTestUrl', () => {
  it('opts a loopback URL without TLS in to public-key retrieval', () => {
    for (const host of ['127.0.0.1', 'localhost', 'LocalHost', '[::1]']) {
      const url = new URL(mysqlTestUrl(`mysql://root:pw@${host}:3306/mysql?flags=-FOUND_ROWS`)!);
      assert.equal(url.searchParams.get('allowPublicKeyRetrieval'), 'true');
      assert.equal(url.searchParams.get('flags'), '-FOUND_ROWS');
      assert.equal(url.password, 'pw');
    }
  });

  it('leaves a remote URL alone', () => {
    const raw = 'mysql://root:pw@db.internal:3306/mysql';
    assert.equal(mysqlTestUrl(raw), raw);
  });

  it('leaves a URL that already chooses how to authenticate alone', () => {
    for (const query of ['ssl={}', 'serverPublicKey=key', 'allowPublicKeyRetrieval=false']) {
      const raw = `mysql://root:pw@127.0.0.1:3306/mysql?${query}`;
      assert.equal(mysqlTestUrl(raw), raw);
    }
  });

  it('passes an unset, blank or malformed URL through', () => {
    assert.equal(mysqlTestUrl(undefined), undefined);
    assert.equal(mysqlTestUrl(''), '');
    assert.equal(mysqlTestUrl('  '), '  ');
    assert.equal(mysqlTestUrl('not a url'), 'not a url');
  });
});
