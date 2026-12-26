-- For the word searches' indexes (core/tenancy/tenant-search.ts): a GIN index
-- that starts with the tenant. A trusted extension: the database's owner may add it.
CREATE EXTENSION IF NOT EXISTS btree_gin;
