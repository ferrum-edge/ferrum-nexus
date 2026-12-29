-- One namespace's consumer mappings newest first, ties on `created_at` broken
-- by `id`: each page of `consumers.listReferences` is one range of this index.
CREATE INDEX ix_consumers_namespace_created ON consumers (namespace, created_at, id);
