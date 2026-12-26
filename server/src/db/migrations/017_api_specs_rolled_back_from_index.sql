-- The referencing key of `api_specs.rolled_back_from_id … ON DELETE SET NULL`.
-- Deleting a revision (`pruneHistory`, on every publish past the retention
-- limit) has to find the revisions that restored it, which without this index
-- scans every revision of every API (issue #913).
CREATE INDEX ix_api_specs_rolled_back_from ON api_specs (rolled_back_from_id);
