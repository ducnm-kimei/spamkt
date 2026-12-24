// S3-20g (make test, CLAUDE.md invariant 7): scans the log files that test/setup/log-tee.ts wrote
// (every logger of the @spamkt/api suites, at debug) for a full Vietnamese mobile number and for
// skin/health data, booking tokens in URLs, booking fixture markers, shift sweep canaries
// (leave/swap reason, staff and customer names) and campaign sweep canaries. Plain Node ESM, no
// dependency. Usage: node log-scan.mjs <dir>; reads every
// <dir>/*.ndjson line by line (streamed). Prints `<file>:<line> <rule>` per finding, never the
// matched value, then `log-scan: <files> files, <lines> lines, <n> findings`.
// Exit 0 clean, 1 findings, 2 when <dir> is missing or holds no .ndjson file (the tee did not run:
// a run that scanned nothing must not pass).
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/** The skin/health keys of the clinical answers (customerClinicalSchema, nested, and
 * clinicalProfileWriteSchema, without their id / version / instant / label keys). log-scan.test.ts
 * checks this list against @spamkt/shared. */
export const CLINICAL_KEYS = Object.freeze([
  'allergies',
  'body',
  'contraindications',
  'mergedProfiles',
  'metrics',
  'notes',
  'photos',
  'pigmentLevel',
  'profile',
  'skinCondition',
  'skinScore',
]);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** A mobile number: 0, 84 or +84, then 3/5/7/8/9 and 8 digits, not inside a longer digit run. Its
 * digits may be grouped by single separators (`0912 345 678`, `0912.345.678`, `+84 912-345-678`);
 * a masked digit (`x`, `*`) or a double separator breaks it. */
const PHONE = /(?<!\d)(?:\+?84[ .-]?|0)[35789](?:[ .-]?\d){8}(?!\d)/;
/** The markers the suites write into clinical text: LEAK-SKIN-, LEAK-NOTE- (clinical-leak-scan),
 * CLIN-<FIELD>- (clinical-read-http), CLINW-<A|0..> (clinical-write-http), CLINICAL-SECRET
 * (customer-timeline-http), CLINICAL-SENTINEL (audit tests). */
const CLINICAL_MARKER = /LEAK-(?:SKIN|NOTE)-|CLIN(?:W|ICAL)?-[A-Z0-9]/;
const CLINICAL_KEY = new RegExp(`"(?:${CLINICAL_KEYS.join('|')})"\\s*:`);
// Match a 32-byte base64url token in booking URLs, or the hardening fixture's bare canary.
// The context keeps unrelated opaque values (e.g. Redis key hashes) out of this rule.
const BOOKING_TOKEN =
  /(?:\/(?:public\/booking|dat-lich)\/[A-Za-z0-9_-]{43}|(?<![A-Za-z0-9_-])BOOKINGSWEEP-[A-Za-z0-9_-]{30})(?![A-Za-z0-9_-])/;
const BOOKING_NOTE = /private-note-booking-sweep/;
const SHIFT_NOTE = /private-note-shift-sweep/;
const SHIFT_NAME = /SHIFTSWEEP-NAME-[A-Z0-9]/;
const CAMPAIGN_CANARY = /CAMPAIGNSWEEP-[A-Z]+-[A-Z0-9]|private-note-campaign-sweep/;
const S7_CANARY = /S7SWEEP-[A-Z]+-[A-Z0-9]/;
const BIRTH_DATE = /["']?birth_?[Dd]ate["']?\s*[:=]\s*["']?\d{4}-\d{2}-\d{2}/;

/** The rules one line breaks, each once, in a fixed order. */
export function scanLine(line) {
  const rules = [];
  // A UUID's hex segment can hold a 10-digit run between letters: never a phone.
  if (PHONE.test(line.replace(UUID, '<uuid>'))) rules.push('phone');
  if (CLINICAL_MARKER.test(line)) rules.push('clinical-marker');
  if (CLINICAL_KEY.test(line)) rules.push('clinical-key');
  if (BOOKING_TOKEN.test(line)) rules.push('booking-token');
  if (BOOKING_NOTE.test(line)) rules.push('booking-note');
  if (SHIFT_NOTE.test(line)) rules.push('shift-note');
  if (SHIFT_NAME.test(line)) rules.push('shift-name');
  if (CAMPAIGN_CANARY.test(line)) rules.push('campaign-canary');
  if (S7_CANARY.test(line)) rules.push('s7-canary');
  if (BIRTH_DATE.test(line)) rules.push('birth-date');
  return rules;
}

/** Every finding of <dir>/*.ndjson (file names relative to dir, lines from 1). */
export async function scanDir(dir) {
  const names = readdirSync(dir)
    .filter((n) => n.endsWith('.ndjson') && statSync(join(dir, n)).isFile())
    .sort();
  const findings = [];
  let lines = 0;
  for (const file of names) {
    const input = createReadStream(join(dir, file), { encoding: 'utf8' });
    let n = 0;
    for await (const text of createInterface({ input, crlfDelay: Infinity })) {
      n += 1;
      if (text === '') continue;
      lines += 1;
      for (const rule of scanLine(text)) findings.push({ file, line: n, rule });
    }
  }
  return { files: names.length, lines, findings };
}

async function main() {
  const dir = process.argv[2];
  if (dir === undefined || !existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error('log-scan: usage: node log-scan.mjs <dir of .ndjson test logs> (not found)');
    return 2;
  }
  const { files, lines, findings } = await scanDir(dir);
  if (files === 0) {
    console.error('log-scan: no .ndjson file in the directory: the log tee did not run');
    return 2;
  }
  for (const f of findings) console.log(`${f.file}:${f.line} ${f.rule}`);
  console.log(`log-scan: ${files} files, ${lines} lines, ${findings.length} findings`);
  return findings.length === 0 ? 0 : 1;
}

// Run as a script only (log-scan.test.ts imports it).
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await main();
}
