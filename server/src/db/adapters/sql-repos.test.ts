/**
 * Statement-level checks for the shared PostgreSQL/MySQL repositories.
 *
 * No database is involved: the repos run over a recording executor, so these
 * pin *what is asked of the server*, which the behavioural smoke suite cannot
 * see. Results are covered there, on every adapter.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Row, SqlDialect, SqlExecutor, SqlTransactionRunner } from './sql-common.js';
import { createSqlRepos } from './sql-repos.js';

/** An executor that records every statement and returns no rows. */
function recordingExecutor(dialect: SqlDialect): { exec: SqlExecutor; statements: string[] } {
  const statements: string[] = [];
  const exec: SqlExecutor = {
    dialect,
    query: async (sql: string): Promise<Row[]> => {
      statements.push(sql);
      return [];
    },
    execute: async (sql: string): Promise<number> => {
      statements.push(sql);
      return 0;
    },
  };
  return { exec, statements };
}

for (const dialect of ['pg', 'mysql'] as const) {
  describe(`sql-repos notifications.createMany (${dialect})`, () => {
    /** A `notifications` table that answers a read back in reverse order. */
    function notificationsTable(): { exec: SqlExecutor; writes: number[]; reads: number[] } {
      const rows = new Map<string, Row>();
      const writes: number[] = [];
      const reads: number[] = [];
      const columns = 'id, user_id, type, title, body, link, read_at, created_at, updated_at'.split(
        ', ',
      );
      return {
        writes,
        reads,
        exec: {
          dialect,
          query: async (_sql, params = []): Promise<Row[]> => {
            reads.push(params.length);
            const found = params.map((id) => rows.get(String(id)));
            return found.filter((row): row is Row => row !== undefined).reverse();
          },
          execute: async (sql, params = []): Promise<number> => {
            assert.equal(sql.match(/\?/g)?.length, params.length);
            writes.push(params.length);
            for (let at = 0; at < params.length; at += columns.length) {
              const row = Object.fromEntries(columns.map((name, n) => [name, params[at + n]]));
              rows.set(String(row.id), row);
            }
            return params.length / columns.length;
          },
        },
      };
    }

    for (const [recipients, batches] of [
      [1, 1],
      [200, 2],
      [5_000, 50],
    ] as const) {
      it(`writes ${recipients} rows in ${batches} inserts and ${batches} reads`, async () => {
        const { exec, writes, reads } = notificationsTable();
        const repos = createSqlRepos(exec, (fn) => fn(exec));
        const inputs = Array.from({ length: recipients }, (_, index) => ({
          user_id: `user-${index}`,
          type: 'system' as const,
          title: `Notice ${index}`,
          body: 'body',
        }));
        const created = await repos.notifications.createMany(inputs);
        assert.equal(writes.length, batches);
        assert.equal(reads.length, batches);
        assert.ok(Math.max(...writes) <= 900, 'inside every engine’s bind limit');
        assert.deepEqual(
          created.map((row) => row.title),
          inputs.map((input) => input.title),
          'input order, whatever order the server answers in',
        );
      });
    }
  });

  describe(`sql-repos apiSpecs summary reads (${dialect})`, () => {
    it('never select the document', async () => {
      const { exec, statements } = recordingExecutor(dialect);
      const runner: SqlTransactionRunner = (fn) => fn(exec);
      const repos = createSqlRepos(exec, runner);

      assert.equal(await repos.apiSpecs.findCurrentSummaryByApi('api-1'), null);
      assert.deepEqual(
        await repos.apiSpecs.listSummaries({ api_id: 'api-1' }, { limit: 5, offset: 5 }),
        { items: [], total: 0 },
      );

      const selects = statements.filter((sql) => /^\s*SELECT/i.test(sql));
      assert.equal(selects.length, 3, 'the current row, the count and one page');
      for (const sql of selects) {
        assert.doesNotMatch(sql, /raw_spec/, sql);
        assert.doesNotMatch(sql, /SELECT\s+\*/i, sql);
      }
      // The page keeps the listing order the full read uses.
      assert.match(selects[2] ?? '', /ORDER BY is_current DESC, revision_seq DESC/);
    });

    it('the full reads still select it', async () => {
      const { exec, statements } = recordingExecutor(dialect);
      const runner: SqlTransactionRunner = (fn) => fn(exec);
      const repos = createSqlRepos(exec, runner);

      await repos.apiSpecs.findCurrentByApi('api-1');
      await repos.apiSpecs.list({ api_id: 'api-1' });

      // The check above is not vacuous: the document-carrying reads are `*`.
      const full = statements.filter((sql) => /^SELECT \* FROM api_specs/.test(sql));
      assert.equal(full.length, 2, statements.join('\n'));
    });
  });

  describe(`sql-repos catalog visibility (${dialect})`, () => {
    it('counts and pages under one predicate that binds no id list', async () => {
      const { exec, statements } = recordingExecutor(dialect);
      const runner: SqlTransactionRunner = (fn) => fn(exec);
      const repos = createSqlRepos(exec, runner);
      await repos.apis.list({
        visible_to: {
          user_id: 'user-1',
          open_status: 'published',
          open_visibilities: ['public'],
        },
      });

      const predicates = statements.map((sql) => /WHERE (\(.*\))/s.exec(sql)?.[1]);
      assert.equal(predicates.length, 2, 'the count and the page');
      assert.ok(predicates[0]);
      assert.equal(predicates[0], predicates[1]);
      // Owner, grants, authorizations, open status, open visibility.
      assert.equal(predicates[0].split('?').length - 1, 5, predicates[0]);
      assert.match(
        predicates[0],
        /FROM grants AS g WHERE g\.user_id = \? AND g\.status = 'active'/,
      );
    });
  });
}

for (const dialect of ['pg', 'mysql'] as const) {
  describe(`sql-repos emailOutbox.claimDue (${dialect})`, () => {
    const NOW = '2026-01-01T00:00:00.000Z';
    const LATER = '2026-01-01T00:01:00.000Z';

    /** One due row, which `rival` may change between the claim's read and its write. */
    function outboxTable(rival: (row: Row) => void): { exec: SqlExecutor; row: Row } {
      const row: Row = {
        id: 'mail-1',
        to_email: 'someone@example.test',
        subject: 'Due',
        body_html: '',
        body_text: '',
        status: 'pending',
        attempts: 1,
        priority: 0,
        next_attempt_at: NOW,
        generation: 'read',
      };
      let read = false;
      return {
        row,
        exec: {
          dialect,
          query: async (): Promise<Row[]> => {
            const seen = { ...row };
            if (!read) rival(row);
            read = true;
            return [seen];
          },
          // Applies the update only when every condition it states holds.
          execute: async (sql, params = []): Promise<number> => {
            assert.equal(sql.match(/\?/g)?.length, params.length);
            const [set = '', where = ''] = sql.split(/\bWHERE\b/);
            const bound = params.slice(set.match(/\?/g)?.length ?? 0);
            const holds = where.split(/\bAND\b/).every((condition) => {
              const text = condition.trim();
              if (text === "status = 'pending'") return row.status === 'pending';
              const value = bound.shift();
              if (text === 'id = ?') return row.id === value;
              if (text === 'generation = ?') return row.generation === value;
              assert.equal(text, '(next_attempt_at IS NULL OR next_attempt_at <= ?)');
              return row.next_attempt_at === null || String(row.next_attempt_at) <= String(value);
            });
            if (!holds) return 0;
            row.status = params[0];
            row.generation = params[3];
            return 1;
          },
        },
      };
    }

    it('claims a due row nobody has touched', async () => {
      const { exec, row } = outboxTable(() => undefined);
      const claimed = await createSqlRepos(exec, (fn) => fn(exec)).emailOutbox.claimDue(NOW, 1);
      assert.deepEqual(
        claimed.map((entry) => entry.id),
        ['mail-1'],
      );
      assert.equal(row.status, 'sending');
    });

    for (const [change, rival] of [
      // Claimed and rescheduled by another worker, and due again by now.
      ['claimed and released', { generation: 'rival' }],
      ['given a later retry', { next_attempt_at: LATER }],
    ] as const) {
      it(`leaves a row that was ${change} after it was read`, async () => {
        const { exec, row } = outboxTable((current) => Object.assign(current, rival));
        const repos = createSqlRepos(exec, (fn) => fn(exec));
        assert.deepEqual(await repos.emailOutbox.claimDue(NOW, 1), []);
        assert.equal(row.status, 'pending');
      });
    }
  });
}
