/**
 * An approval that could not get the grantee's consumer lease wrote nothing
 * (ferrum-nexus#823).
 *
 * The serializer gives up on a key another instance held for its whole wait
 * before running anything under it, so the ACL group never reached the
 * gateway. The approval used to read that `409` as "the group may have
 * landed", wait out the same lease a second time for its compensation, and
 * audit a group it never wrote as `acl_group_orphaned`. It now fails after one
 * wait, compensates nothing and returns the request to `pending`.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  consumerUsernameForUser,
  type CreateAccessRequestResponse,
  type IssueCredentialResponse,
  type PublishApiResponse,
} from '@ferrum-nexus/shared';

import { AuditAction } from '../audit/service.js';
import { isoInSeconds, nowIso } from '../lib/ids.js';
import { createKeyedSerializer, LEASE_CONFLICT_MESSAGE } from '../lib/keyed-serializer.js';
import { buildTestApp, SAMPLE_SPEC_YAML, type TestApp, type TestSession } from './helpers.js';

/** Short enough to keep the test fast; long enough that one wait is measurable. */
const WAIT_MS = 150;

describe('an approval blocked by another instance’s consumer lease (#823)', () => {
  let harness: TestApp;
  let provider: TestSession;
  let client: TestSession;
  let restore: (() => void) | null = null;

  beforeEach(async () => {
    harness = await buildTestApp();
    await harness.registerUser({ email: 'lease-wait-super@example.test' });
    provider = await harness.registerUser({
      email: 'lease-wait-provider@example.test',
      role: 'provider',
    });
    client = await harness.registerUser({
      email: 'lease-wait-client@example.test',
      role: 'client',
    });
  });

  afterEach(async () => {
    restore?.();
    restore = null;
    await harness.close();
  });

  it('fails after one wait, compensates nothing and audits no orphaned group', async () => {
    const published = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: {
        name: 'Ledger',
        slug: 'lease-wait-ledger',
        spec: SAMPLE_SPEC_YAML,
        auth_plugin: 'key_auth',
        requestable: true,
        visibility: 'public',
      },
    });
    assert.equal(published.statusCode, 201, published.body);
    const apiId = published.json<PublishApiResponse>().api.id;

    // The client's consumer exists before the approval, as it does for anyone
    // who already holds a credential.
    const issued = await harness.authed(client, {
      method: 'POST',
      url: '/api/credentials',
      payload: { credential_type: 'keyauth' },
    });
    assert.equal(issued.statusCode, 201, issued.body);
    void issued.json<IssueCredentialResponse>();
    const consumer = await harness.store.consumers.findByUserAndNamespace(
      client.user.id,
      harness.config.edge.namespace,
      null,
    );
    assert.ok(consumer, 'the client has a gateway consumer');
    const consumerId = consumer.ferrum_consumer_id;
    const groupsBefore =
      harness.edge.consumerByUsername(consumerUsernameForUser(client.user.id))?.acl_groups ?? [];

    const requested = await harness.authed(client, {
      method: 'POST',
      url: '/api/access-requests',
      payload: { api_id: apiId, justification: 'Reconciling invoices' },
    });
    assert.equal(requested.statusCode, 201, requested.body);
    const requestId = requested.json<CreateAccessRequestResponse>().access_request.id;

    // Another instance holds the consumer's lease for the whole approval, and
    // this instance's gateway serializer waits `WAIT_MS` for it (30 s in
    // production). Count every wait on the consumer's key.
    assert.equal(
      await harness.store.leases.acquire(consumerId, 'other-instance', isoInSeconds(600), nowIso()),
      true,
    );
    const shortWait = createKeyedSerializer({ leases: harness.store.leases, waitMs: WAIT_MS });
    const original = harness.edgeClient.serializePerKey;
    let consumerWaits = 0;
    harness.edgeClient.serializePerKey = (key, fn) => {
      if (key === consumerId) consumerWaits += 1;
      return shortWait(key, fn);
    };
    restore = () => {
      harness.edgeClient.serializePerKey = original;
    };

    const approved = await harness.authed(provider, {
      method: 'POST',
      url: `/api/access-requests/${requestId}/approve`,
      payload: {},
    });
    assert.equal(approved.statusCode, 409, approved.body);
    assert.match(approved.body, new RegExp(LEASE_CONFLICT_MESSAGE));
    assert.equal(consumerWaits, 1, 'no compensation waited on the same lease again');

    const rollbacks = await harness.store.auditLogs.list(
      { action: AuditAction.ACCESS_APPROVE_ROLLBACK, target_id: requestId },
      { limit: 10, offset: 0 },
    );
    assert.equal(rollbacks.items.length, 1);
    const details = rollbacks.items[0]!.details as Record<string, unknown>;
    assert.equal(details.acl_group_possibly_applied, false);
    assert.equal(details.acl_group_orphaned, undefined, 'no group was written to orphan');
    assert.equal(details.request_released, true);

    const request = await harness.store.accessRequests.findById(requestId);
    assert.equal(request?.status, 'pending', 'the provider can approve it again');
    assert.equal(
      await harness.store.accessGatewayJobs.findBySubject(requestId),
      null,
      'no recovery job is left to clean up a group that was never sent',
    );
    assert.deepEqual(
      harness.edge.consumerByUsername(consumerUsernameForUser(client.user.id))?.acl_groups ?? [],
      groupsBefore,
      'and the consumer is unchanged',
    );
  });
});
