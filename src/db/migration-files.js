import fs from 'node:fs';

/**
 * Migration files are named <number>_<name>.sql. The number is the version kept in schema_migrations. Numbers have three or
 * four digits: 001..999 came first, and later ones go on from 1000, so the order is by number, not by text ("1000" sorts
 * before "999" as text). The version stays the number exactly as written, so the 3-digit versions already applied keep
 * matching.
 */
export const MIGRATION_FILE = /^(\d{3,4})_[\w-]+\.sql$/;

/** The migration files in `dir`, as { file, version }, in the order they run. */
export function migrationFiles(dir) {
  return fs
    .readdirSync(dir)
    .map((file) => ({ file, match: MIGRATION_FILE.exec(file) }))
    .filter(({ match }) => match)
    .map(({ file, match }) => ({ file, version: match[1] }))
    .sort((a, b) => Number(a.version) - Number(b.version) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}
