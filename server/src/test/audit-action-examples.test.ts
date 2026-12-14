/**
 * An action the admin audit page offers as an example is one the server
 * records (issue #853). The filter matches actions exactly, so an example
 * outside the {@link AuditAction} catalog finds nothing however many events
 * there are.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { AuditAction } from '../audit/service.js';

const AUDIT_PAGE = join(import.meta.dirname, '../../../web/src/routes/admin/AdminAuditPage.tsx');
const ACTION_EXAMPLE = /placeholder="Action, e\.g\. ([^"]+)"/;

describe('audit action examples', () => {
  it('suggests an action the catalog records in the audit filter', () => {
    const match = ACTION_EXAMPLE.exec(readFileSync(AUDIT_PAGE, 'utf8'));
    assert.ok(match, 'the audit page offers an action example');
    const actions: readonly string[] = Object.values(AuditAction);
    assert.ok(actions.includes(match[1]!), `${match[1]} is not an AuditAction`);
  });
});
