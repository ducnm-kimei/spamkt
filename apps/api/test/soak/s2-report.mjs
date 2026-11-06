// S2-19f (`make test-s2-report`): the S2-19 ledgers found in <dir> as markdown tables for the PR.
// Plain Node ESM, no dependency. Inputs (whichever exist): chat-matrix.json (CHAT_MATRIX_OUT:
// [{route, who, conv, expected, actual}]), realtime-matrix.json (REALTIME_MATRIX_OUT: [{event, who,
// conv, expected, actual}]), *soak*.json (SOAK_OUT: {messages, rows, pending, dead, kills, outages,
// forks?, ms}), latency.json (LATENCY_OUT: [{level, n, samples, p50, p95, max,
// permissionLoadsPerEvent}]). Only route and event names, counts and timings are printed: never a
// fixture key or id. Exit 0; 1 when one of the four groups has no data (every table still printed);
// 2 on a usage error.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (dir === undefined || !existsSync(dir)) {
  console.error('usage: node s2-report.mjs <dir with the S2-19 JSON ledgers>');
  process.exit(2);
}
const read = (name) =>
  existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : undefined;
const table = (head, rows) =>
  [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
const missing = [];
const section = (title, rows, render) => {
  console.log(`## ${title}\n`);
  if (rows === undefined || rows.length === 0) {
    missing.push(title);
    console.log('_no data_\n');
  } else console.log(`${render(rows)}\n`);
};
const distinct = (rows, key) => new Set(rows.map((r) => r[key])).size;
const groupBy = (rows, key) => {
  const groups = new Map();
  for (const r of rows) groups.set(r[key], [...(groups.get(r[key]) ?? []), r]);
  return groups;
};

// HTTP matrix: a status label ("403 PERMISSION_DENIED"), or a list / count compared on a 200.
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
section('HTTP matrix', read('chat-matrix.json'), (rows) =>
  table(
    ['route', 'cases', 'actors', '2xx', '403', '404', 'other', 'mismatched'],
    [
      ...[...groupBy(rows, 'route')].map(([route, rs]) => httpRow(route, rs)),
      httpRow('total', rows),
    ],
  ),
);

// Realtime: socket x conversation x event, expected / actually received (1) or not (0).
const realtimeRow = (name, rows) => [
  name,
  rows.length,
  distinct(rows, 'who'),
  distinct(rows, 'conv'),
  rows.filter((r) => Number(r.expected) > 0).length,
  rows.filter((r) => Number(r.actual) > 0).length,
  rows.filter((r) => Number(r.expected) !== Number(r.actual)).length,
];
section('Realtime recipients', read('realtime-matrix.json'), (rows) =>
  table(
    ['event', 'cells', 'actors', 'conversations', 'expected received', 'received', 'deviations'],
    [
      ...[...groupBy(rows, 'event')].map(([event, rs]) => realtimeRow(event, rs)),
      realtimeRow('total', rows),
    ],
  ),
);

const soaks = readdirSync(dir)
  .filter((f) => /soak.*\.json$/.test(f))
  .sort()
  .map((f) => ({ name: f.replace(/\.json$/, ''), ...read(f) }));
const n = (x) => (typeof x === 'number' ? x : '-');
section('No-loss soaks', soaks, (rows) =>
  table(
    ['soak', 'messages', 'rows', 'pending', 'dead', 'kills', 'outages', 'forks', 'time (s)'],
    rows.map((s) => [
      s.name,
      n(s.messages),
      n(s.rows),
      n(s.pending),
      n(s.dead),
      n(s.kills),
      n(s.outages),
      n(s.forks),
      typeof s.ms === 'number' ? (s.ms / 1000).toFixed(1) : '-',
    ]),
  ),
);

section(
  'Latency (gateway stream write to message.received on each socket)',
  read('latency.json'),
  (rows) =>
    table(
      ['sockets', 'messages', 'samples', 'p50 ms', 'p95 ms', 'max ms', 'permission loads / event'],
      rows.map((l) => [
        n(l.level),
        n(l.n),
        n(l.samples),
        n(l.p50),
        n(l.p95),
        n(l.max),
        n(l.permissionLoadsPerEvent),
      ]),
    ),
);

if (missing.length > 0) {
  console.error(`s2-report: no data for ${missing.join(', ')}`);
  process.exit(1);
}
