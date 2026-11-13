// S3-20f (`make test-s3-report`): the S3-20 ledgers found in <dir> as markdown tables for the PR.
// Plain Node ESM, no dependency (pattern: s2-report.mjs). Inputs: chat-matrix.json
// (CHAT_MATRIX_OUT: [{route, who, conv, expected, actual}]), customer-matrix.json
// (CUSTOMER_MATRIX_OUT: [{route, who, cust, expected, actual}]), realtime-matrix.json
// (REALTIME_MATRIX_OUT: [{event, who, conv, expected, actual}]), push-matrix.json (PUSH_MATRIX_OUT:
// [{kind, who, conv, expected, actual}]), push-p95.json (PUSH_P95_OUT: {n, p50, p95, max}),
// push-storm.json (PUSH_STORM_OUT: {catchUp, live, config}), auto-assign-race.json
// (AUTO_ASSIGN_RACE_OUT: {senders, accepted, winners, managerAssign, ms, salesRace?: {senders,
// accepted, winners, ms}}). Only route, event and
// kind names, counts, codes and timings are printed: never a fixture key or id. Exit 0; 1 when one
// of the groups has no data (every table still printed); 2 on a usage error.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (
  process.argv.length !== 3 ||
  dir === undefined ||
  !existsSync(dir) ||
  !statSync(dir).isDirectory()
) {
  console.error('usage: node s3-report.mjs <dir with the S3-20 JSON ledgers>');
  process.exit(2);
}
const read = (name) => {
  const file = join(dir, name);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
};
const table = (head, rows) =>
  [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
const missing = [];
/** A section of a list ledger (rows) or of one object (wrapped in a list by the caller). */
const section = (title, rows, render) => {
  console.log(`## ${title}\n`);
  if (!Array.isArray(rows) || rows.length === 0) {
    missing.push(title);
    console.log('_no data_\n');
  } else console.log(`${render(rows)}\n`);
};
const one = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? [value] : undefined;
const distinct = (rows, key) => new Set(rows.map((r) => r[key])).size;
const groupBy = (rows, key) => {
  const groups = new Map();
  for (const r of rows) groups.set(r[key], [...(groups.get(r[key]) ?? []), r]);
  return groups;
};
const n = (x) => (typeof x === 'number' ? x : '-');
const list = (x) => (Array.isArray(x) ? x.map(n).join(', ') : '-');

// HTTP matrices: a status label ("403 PERMISSION_DENIED"), or a list / count compared on a 200.
const statusOf = (expected) => {
  const m = /^(\d{3})(\s|$)/.exec(String(expected));
  if (m === null) return '2xx';
  const s = Number(m[1]);
  return s >= 200 && s < 300 ? '2xx' : s === 403 || s === 404 ? String(s) : 'other';
};
const httpRow = (name, rows) => {
  const by = (s) => rows.filter((r) => statusOf(r.expected) === s).length;
  const mismatched = rows.filter((r) => String(r.expected) !== String(r.actual)).length;
  return [
    name,
    rows.length,
    distinct(rows, 'who'),
    by('2xx'),
    by('403'),
    by('404'),
    by('other'),
    mismatched,
  ];
};
const httpSection = (title, rows) =>
  section(title, rows, (rs) =>
    table(
      ['route', 'cases', 'actors', '2xx', '403', '404', 'other', 'mismatched'],
      [...[...groupBy(rs, 'route')].map(([route, g]) => httpRow(route, g)), httpRow('total', rs)],
    ),
  );
httpSection('Chat HTTP matrix', read('chat-matrix.json'));
httpSection('Customer HTTP matrix', read('customer-matrix.json'));

// Recipient matrices: actor x conversation x event (or kind), expected / received (1) or not (0).
const recipientRow = (name, rows) => [
  name,
  rows.length,
  distinct(rows, 'who'),
  distinct(rows, 'conv'),
  rows.filter((r) => Number(r.expected) > 0).length,
  rows.filter((r) => Number(r.actual) > 0).length,
  rows.filter((r) => Number(r.expected) !== Number(r.actual)).length,
];
const recipientSection = (title, rows, key) =>
  section(title, rows, (rs) =>
    table(
      [key, 'cells', 'actors', 'conversations', 'expected received', 'received', 'deviations'],
      [
        ...[...groupBy(rs, key)].map(([name, g]) => recipientRow(name, g)),
        recipientRow('total', rs),
      ],
    ),
  );
recipientSection('Realtime recipients', read('realtime-matrix.json'), 'event');
recipientSection('Push recipients', read('push-matrix.json'), 'kind');

section('Push storm (catch-up, then live at the cap)', one(read('push-storm.json')), ([s]) =>
  table(
    [
      'catch-up messages',
      'catch-up calls',
      'live messages',
      'live conversations',
      'calls per user',
      'sent',
      'skipped cooldown',
      'skipped cap',
      'cap / window s / cooldown s',
    ],
    [
      [
        n(s.catchUp?.messages),
        n(s.catchUp?.calls),
        n(s.live?.messages),
        n(s.live?.conversations),
        list(s.live?.perUser),
        n(s.live?.sent),
        n(s.live?.skippedCooldown),
        n(s.live?.skippedCap),
        `${n(s.config?.cap)} / ${n(s.config?.windowS)} / ${n(s.config?.cooldownS)}`,
      ],
    ],
  ),
);

// Two rows: the Sales-only race (salesRace; absent in an older ledger: '-') and the Manager
// assigning while the Sales wait on the lock (the top-level fields).
section('Auto-assign race over HTTP', one(read('auto-assign-race.json')), ([r]) => {
  const s = r.salesRace !== null && typeof r.salesRace === 'object' ? r.salesRace : {};
  const code = /^\d{3}$/.test(String(r.managerAssign)) ? String(r.managerAssign) : '-';
  return table(
    ['race', 'senders', '202', 'sale assignees', 'manager assign', 'time (ms)'],
    [
      ['Sales only', n(s.senders), n(s.accepted), n(s.winners), '-', n(s.ms)],
      ['Manager first, Sales waiting', n(r.senders), n(r.accepted), n(r.winners), code, n(r.ms)],
    ],
  );
});

section('Push p95 (receivedAt to transport)', one(read('push-p95.json')), ([p]) =>
  table(['n', 'p50 ms', 'p95 ms', 'max ms'], [[n(p.n), n(p.p50), n(p.p95), n(p.max)]]),
);

if (missing.length > 0) {
  console.error(`s3-report: no data for ${missing.join(', ')}`);
  process.exit(1);
}
