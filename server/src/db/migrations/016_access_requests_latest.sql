-- One account's newest request for one API as a single index seek, ties on
-- `created_at` broken by `id`: `accessRequests.listLatestForUser`.
CREATE INDEX ix_access_requests_user_api_latest ON access_requests (user_id, api_id, created_at, id);
