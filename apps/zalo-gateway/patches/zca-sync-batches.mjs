// Build-time patch of zca-js 2.4.0 `syncMessages` (23/12/2026).
//
// Zalo dropped the socket (1006) when the SDK asked the phone for message batches back to back,
// and the SDK returns nothing until every batch is in, so one drop lost the whole sync. The patch
// adds three options and changes nothing when none is given:
//   - `pauseMs`: rest before each message request (5 s went through where no rest did not, 20 s since 30/12/2026);
//   - `onBatch(batch)`: receives the conversations of each request as soon as they are decrypted
//     (ids resolved), instead of one result at the end; `await`ed before the next request;
//   - `skipPartitions`: conversations already delivered, so a later call goes on where one stopped.
// Remove once zca-js offers this itself. Pin and upgrade rules: ADR 0001.
//
// Usage: node patches/zca-sync-batches.mjs <node_modules directory>   (run after every `npm ci`)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MARK = 'options.skipPartitions';
const MESSAGES = '        // ---- messages ----\n';
const REAL_IDS = '        // ---- real ids ----\n';
const END = '        return { conversations, errors };\n';

const once = (source, text) => {
  const at = source.indexOf(text);
  if (at < 0 || source.indexOf(text, at + 1) >= 0) {
    throw new Error(`zca-js syncMessages changed: "${text.trim()}" not found exactly once`);
  }
  return at;
};

const loop = ({
  priority,
  decode,
}) => `        const skip = new Set((_h = options.skipPartitions) !== null && _h !== void 0 ? _h : []);
        const entries = [...protoConversations.entries()].filter(([partition]) => !skip.has(partition));
        const total = protoConversations.size;
        const delivered = [];
        let messageCount = 0;
        for (let i = 0; i < entries.length; i += MAX_QUERIES_PER_REQUEST) {
            const slice = entries.slice(i, i + MAX_QUERIES_PER_REQUEST);
            const protoMessages = new Map();
            let batchErrors = [];
            if (options.messages !== false) {
                if (options.pauseMs > 0)
                    await new Promise((resolve) => setTimeout(resolve, options.pauseMs));
                const messageResult = await runSession({
                    type: "message",
                    priority: ${priority}.Low,
                    queries: slice.map(([partition, conversation]) => ({
                        partition,
                        from,
                        to: conversation.lastTs,
                        limit: UNLIMITED,
                    })),
                });
                batchErrors = messageResult.errors;
                if (!options.onBatch)
                    errors.push(...batchErrors);
                for (const chunk of messageResult.chunks) {
                    for (const partition of ${decode}(chunk).partitions) {
                        let messages = protoMessages.get(partition.id);
                        if (!messages)
                            protoMessages.set(partition.id, (messages = new Map()));
                        for (const message of partition.messages) {
                            const key = message.globalId != "0" ? message.globalId : \`c\${message.clientId}\`;
                            if (!messages.has(key))
                                messageCount++;
                            messages.set(key, message);
                        }
                    }
                }
            }
            const batch = await buildConversations(slice, protoMessages);
            if (options.onBatch) {
                await options.onBatch({
                    conversations: batch,
                    errors: batchErrors,
                    // Only what really arrived: a resumed sync asks again for the rest (failed by the
                    // phone, even without saying which).
                    partitions: slice
                        .map(([partition]) => partition)
                        .filter((partition) => protoMessages.has(partition) && !batchErrors.some((e) => e.partition === partition)),
                    done: total - entries.length + i + slice.length,
                    total,
                });
            }
            else
                delivered.push(...batch);
            (_c = options.onProgress) === null || _c === void 0 ? void 0 : _c.call(options, {
                type: "messages",
                conversations: total - entries.length + i + slice.length,
                totalConversations: total,
                messages: messageCount,
            });
        }
        delivered.sort((a, b) => b.lastTs - a.lastTs);
        return { conversations: delivered, errors };
`;

/** @returns {{ source: string, changed: boolean }}; throws when the SDK no longer looks as expected. */
export function patchSyncMessages(source) {
  if (source.includes(MARK)) return { source, changed: false };
  const messagesAt = once(source, MESSAGES);
  const idsAt = once(source, REAL_IDS);
  const endAt = once(source, END);
  const original = source.slice(messagesAt, idsAt);
  const priority = original.includes('session.SyncTaskPriority')
    ? 'session.SyncTaskPriority'
    : 'SyncTaskPriority';
  const decode = original.includes('proto.decodeMessageChunk')
    ? 'proto.decodeMessageChunk'
    : 'decodeMessageChunk';
  // The SDK's own id resolution and mapping, unchanged, as a function of one request's conversations.
  const build = source.slice(idsAt, endAt).replaceAll('protoConversations', 'chosen');
  const out =
    source.slice(0, messagesAt) +
    '        const buildConversations = async (slice, protoMessages) => {\n' +
    '        var _a, _b, _c, _d, _e, _f, _g;\n' +
    '        const chosen = new Map(slice);\n' +
    build +
    '        return conversations;\n' +
    '        };\n' +
    '        var _h;\n' +
    loop({ priority, decode }) +
    source.slice(endAt + END.length);
  return { source: out, changed: true };
}

const FILES = ['zca-js/dist/apis/syncMessages.js', 'zca-js/dist/cjs/apis/syncMessages.cjs'];

export function patchInstalled(nodeModules) {
  let patched = 0;
  for (const rel of FILES) {
    const path = join(nodeModules, rel);
    if (!existsSync(path)) throw new Error(`zca-js file missing: ${path}`);
    const { source, changed } = patchSyncMessages(readFileSync(path, 'utf8'));
    if (changed) writeFileSync(path, source);
    patched += changed ? 1 : 0;
  }
  return patched;
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file://').href) {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: node zca-sync-batches.mjs <node_modules directory>');
  const count = patchInstalled(dir);
  // A build-time script run by the Dockerfile, outside the service: no @spamkt/logger here.
  // eslint-disable-next-line no-console
  console.log(`zca-sync-batches patch: ${count} file(s) patched`);
}
