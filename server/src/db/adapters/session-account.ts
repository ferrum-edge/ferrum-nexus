/**
 * The joined read behind `sessions.findByTokenHashWithUser` on the SQL
 * adapters: one statement for a session and its account.
 *
 * `sessions` and `users` share column names (`id`, `created_at`, …), so the
 * account's columns are selected under a prefix and handed back to each
 * adapter's own `mapUser` as an ordinary `users` row.
 */

import type { UserRecord } from '../store.js';

const PREFIX = 'account_';

/** Every account column the record needs; exhaustive by type. */
const USER_COLUMNS: Readonly<Record<keyof UserRecord, true>> = {
  id: true,
  email: true,
  password_hash: true,
  display_name: true,
  role: true,
  org_id: true,
  company: true,
  phone: true,
  status: true,
  email_verified: true,
  last_login_at: true,
  created_at: true,
  updated_at: true,
};

const columns = Object.keys(USER_COLUMNS);

/** Binds the token hash. A session whose account is gone keeps its row. */
export const SESSION_WITH_USER_SQL =
  `SELECT s.*, ${columns.map((column) => `u.${column} AS ${PREFIX}${column}`).join(', ')} ` +
  'FROM sessions AS s LEFT JOIN users AS u ON u.id = s.user_id WHERE s.token_hash = ?';

/** The `users` half of a joined row, or `null` when the join found no account. */
export function joinedAccountRow(row: Record<string, unknown>): Record<string, unknown> | null {
  if (row[`${PREFIX}id`] === null || row[`${PREFIX}id`] === undefined) return null;
  return Object.fromEntries(columns.map((column) => [column, row[`${PREFIX}${column}`]]));
}
