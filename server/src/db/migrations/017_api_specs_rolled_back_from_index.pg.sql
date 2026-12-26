-- The referencing key of `api_specs.rolled_back_from_id … ON DELETE SET NULL`;
-- PostgreSQL does not index it by itself. See the SQLite migration (issue #913).
CREATE INDEX ix_api_specs_rolled_back_from ON api_specs (rolled_back_from_id);
