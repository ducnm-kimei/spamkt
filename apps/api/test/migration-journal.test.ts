// The migration journal and the SQL files, without a database. drizzle-kit applies a migration only
// when its `when` is greater than the last applied one, so two branches that each take the next number
// (S31-06 and S32-07 both took 0135) make one of them silently skip after a merge.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const MIGRATIONS = new URL('../db/migrations/', import.meta.url);

function entries(): { idx: number; when: number; tag: string }[] {
  const journal = readFileSync(new URL('meta/_journal.json', MIGRATIONS), 'utf8');
  return (JSON.parse(journal) as { entries: { idx: number; when: number; tag: string }[] }).entries;
}

const sqlTags = (): string[] =>
  readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.sql'))
    .map((name) => name.slice(0, -'.sql'.length))
    .sort();

it('journal idx values are unique and match their position and tag number', () => {
  const list = entries();
  expect(list.map((e) => e.idx)).toEqual(list.map((_, position) => position));
  expect(list.filter((e) => !e.tag.startsWith(`${String(e.idx).padStart(4, '0')}_`))).toEqual([]);
});

it('journal when values are unique and strictly increasing', () => {
  const list = entries();
  expect(list.filter((e, i) => i > 0 && e.when <= list[i - 1]!.when).map((e) => e.tag)).toEqual([]);
});

it('no two SQL files share a number', () => {
  const numbers = sqlTags().map((tag) => tag.slice(0, 4));
  expect(numbers.filter((n, i) => numbers.indexOf(n) !== i)).toEqual([]);
});

it('every SQL file has exactly one journal entry and every entry a file', () => {
  expect(
    entries()
      .map((e) => e.tag)
      .sort(),
  ).toEqual(sqlTags());
});
