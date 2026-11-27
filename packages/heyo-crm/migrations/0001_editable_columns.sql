-- 0001_editable_columns
-- The columns of a model's table that can be changed in the table itself,
-- without opening the record: a status picked from the row, a note written
-- from it. Field names, like `default_columns`; presentation only — the
-- write is the record's own `PATCH`, with its version, its schema revision
-- and every access rule, whichever screen sends it.
--
-- The built-in Clients model starts with its status, which is the field a
-- salesperson changes most and the one the table already shows.

ALTER TABLE "models" ADD COLUMN "editable_columns" TEXT NOT NULL DEFAULT '[]';

UPDATE "models" SET "editable_columns" = '["status"]' WHERE "id" = 'mdl_clients';
