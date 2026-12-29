# S35: kết quả cổng sprint và bàn giao sang server khác (tạm thời, 29/12/2026 ~23:55)

**Sprint S35 chưa đóng.** Cổng sprint đỏ ở realtime soak. Task sửa S35-03 đang `todo`, mới ở bước điều tra.

## Đã có trên `dev`
- S35-01 `done` (#2877, #2879–#2882, #2884).
- S35-02 `done` (#2887, #2889).
- #2890: `umask 022` trong `scripts/cook-local-ci.sh`. #2891: khai báo task S35-03.

## Các lần chạy cổng sprint (đều trên `a3ff1e0c`)
| Lần | Kết quả |
|---|---|
| 1, 2 | Postgres CI `unhealthy` trước migration: runner khởi động với `umask 077`, user postgres không đọc được thư mục init. Đã sửa (#2890). |
| 3 | gen-check, lint, migrate, shard 1 đạt. Shard 2 đỏ: `test/campaign/campaign-dispatch.test.ts:401` quá 30 giây. |
| 4 | Shard 2 đạt (421 file, 1 bỏ qua): lỗi trên là chập chờn. **Shard 3 đỏ** (421 file đạt, 1 file đỏ). |

Lỗi shard 3, `apps/api/test/soak/realtime-latency.serial.test.ts`:

```
AssertionError: p95 at 20 sockets: expected 24238.2 to be less than 2000
AssertionError: message.received per socket: expected 100 to be 200
```

**Chưa chạy lần nào:** test-tail (test-sql, test-migrate-gate), web-check, build-images, smoke-zalo, e2e-zalo, e2e-khach.

Máy đã chạy: 4 CPU (i5-4570), RAM 15 GB, lúc 23:41 swap dùng 18 GB, tải 3–4.

## S35-03 tại thời điểm bàn giao
- Trên `025f1f74`, chạy riêng file soak **xanh 3/3** (9,1 s / 40,3 s / 103,6 s).
- Lần tái hiện `--shard=3/3` chưa xong, chưa có kết luận.
- Nguyên nhân **chưa xác định**. Giả thuyết chính (chưa đo): điều kiện lọc tài khoản hệ thống bị chặn (`e2fc4802`) làm truy vấn quyền xem theo từng người nhận đắt hơn. Chi tiết ở phụ lục.
- Chưa có commit code. Prompt phase 1 chỉ nằm trên máy cũ; làm lại từ phụ lục B.

## Chạy tiếp trên server khác
1. Lấy `dev` mới nhất. Trạng thái luồng (`.cook2/`, `.cook/`) không đi theo git; bảng `docs/plan/tasks/S35.md` là nguồn.
2. Dừng S35 trên máy cũ trước (`make cook2-stop T=S35-03`, `make cook2-stop T=S35 FORCE=1`) để không có hai leader cùng mở PR.
3. `make wfcoc T=S35` (hoặc `make wf T=S35`). Leader mở S35-03, sau đó chạy lại cổng sprint.
4. Giữ nguyên ngưỡng p95 và tải của test.

## Lưu ý khi deploy S35-02
- Campaign đang chạy có thể tự tạm dừng ngay nếu tin lỗi cộng không rõ kết quả đã vượt ngưỡng; số "đã gửi" lịch sử sẽ giảm.
- Sau deploy, thử gửi ảnh bằng tài khoản Zalo thử nghiệm để lấy mã lỗi. Việc phát sinh: #2888.

---

## Phụ lục A: brainstorm S35-03 (nguyên văn, chưa kiểm chứng)

## S35-03 brainstorm: realtime soak red at the S35 sprint gate

Read-only. **I reproduced nothing.** Everything below comes from code, git history and existing CI logs. HEAD is 025f1f74; the gate ran on a3ff1e0c.

### 1. Verdict

- **Leading hypothesis (not proven):** e2fc4802 (25/12, platform block of Zalo system accounts) made the **per-recipient** visibility query much heavier. The fan-out runs that query once per online user per event, one after the other, serially per tenant. When service time exceeds the arrival rate, a backlog builds and latency grows without limit.
- Both failures fit one throughput regression. They do not need two causes.
- Run experiment E1 or E2 (§5) before changing any code.

### 2. Evidence from CI history

Logs are in `spamkt/.cook/local-ci/*.log` (vitest per-test duration):

| Run | 1 socket | 20 sockets | 100 sockets |
|---|---|---|---|
| 10/12 – 16/12 (before S18-21a) | ~8 s | 41–53 s, sometimes red | 166–217 s |
| 16/12 – 22/12 (370d7eb7 … 2ee9faa3, green) | 7–13 s | ~40.2 s (= pacing) | 51–83 s |
| **29/12 a3ff1e0c** | 8.5 s | **66.9 s, p95 24.2 s** | **304.8 s, 100/200** |

- 20 sockets: 200 messages x 200 ms pacing = 40 s (`apps/api/test/soak/realtime-latency.serial.test.ts:66-68,198-205`). Green runs kept up.
- Rough cost now, all overhead included: 20 sockets ≈ 400 events in ~65 s ≈ 160 ms/event ≈ 8 ms per recipient. 100 sockets ≈ 1.5 s/event ≈ 15 ms per recipient, if half the events went out in 300 s. Before: ≤ 54 s for 400 x 100, so ≤ 1.35 ms per recipient.
- I found **no run of this test between 22/12 (2ee9faa3) and 29/12**, so the history alone allows any commit in that range.
- There is precedent: S18-21a (1d3ab4e4) fixed this same test by removing a per-recipient transaction.

### 3. Path and static facts

1. Harness: inject → Redis stream → `CoreStreamConsumer` in the test process (`apps/api/test/support/core-ingest.ts:81-115`).
2. Relay: real worker context with `registrations: []` and **no worker subscriptions** (test :151-157; default `[]` at `apps/api/src/platform/queue/worker.module.ts:401`). The claim is oldest-first, up to 100 rows (`apps/api/src/platform/db/outbox-relay.ts:118-120`).
3. Subscriber: `void this.#deliver` per pmessage, no bound and no drop (`apps/api/src/platform/outbox/subscriber.ts:46-49`).
4. Fan-out: **one promise chain per tenant** (`apps/api/src/modules/realtime/chat-fanout.ts:107-113`). Each message gives two events (`message.received`, `conversation.updated`).
5. `liveRecipients` (`apps/api/src/modules/realtime/recipients.ts:53-96`):
   - permissions in 8 lanes (:64-75);
   - then one `withTenant`, where `visible()` runs **sequentially for every user** (:86-93);
   - each `visible()` is one `findConversationInScope` SQL round trip (:101-118).
6. Since e2fc4802, `conversationScopeWhere` also ANDs `conversationNotBlockedSql()` (`apps/api/src/modules/chat/conversation-scope.ts:110-117`). That predicate is (`apps/api/src/modules/channel/blocked-contacts.ts:25-59`):
   - an `IN` subquery over `customer_global_ids` joined to `customers`, with three nested `NOT EXISTS` (`customer_global_ids`, `customer_identities`, `customer_merges`);
   - plus a `NOT EXISTS` on `channel_contacts`.
   - It **does not depend on the user**, yet runs once per recipient.
7. In 2ee9faa3..a3ff1e0c, `git diff --stat` shows no change to `modules/realtime`, `modules/rbac` or `auth`. The only per-recipient SQL change I found is item 6.
8. Other changes in the range that add **per-message** (not per-socket) ingest cost:
   - `isBlockedThread` (`apps/api/src/modules/chat/inbound/message-ingest.ts:115-121`);
   - new triggers and columns from migrations 0123–0129 and 0147.
   - The 1-socket level did not slow (8.5 s), so ingest is unlikely to be the main bottleneck.
9. A fan-out failure **loses the event for good**: the id is added to `seen` before delivery (chat-fanout.ts:86-87), and the subscriber only reports `HANDLER_FAILED` (subscriber.ts:81-85). Pool limits: `max` 10, `connectionTimeoutMillis` 5 s, `statement_timeout` 15 s (`platform/config/database.ts:58`, `platform/db/index.ts:73-82`).

### 4. Hypotheses

- **H1 (leading): the block predicate raises per-recipient cost.** Probably planning time (the statement is re-planned on every call; more RLS relations). It fits the timing, the dependence on socket count and the pacing edge. Unmeasured.
- **H2: bad plan on the shared shard DB.** Shard 3 runs ~420 files into one database before the soak (`scripts/cook-local-ci.sh:250-262,459-462`). Possible stale statistics or seq scans make the new subqueries data-dependent. That would explain 100 sockets costing more per recipient than 20. An inbox perf plan in the same log shows `Seq Scan channel_contacts` and `customer_merges`, but those tables were small, so this proves nothing.
- **H3: the 100/200 is a plateau (lost events), not slowness.** An exact half is suspicious, and it equals `RELAY_BATCH_MAX`. But it counts messages, and I found no 100-item cap that would produce it. **Not explained.** E4 decides.
- **H4: host contention.**
  - The host is a 4-core i5-4570 with many other stacks running; at 23:41 (not at failure time) swap held 18 GB and load was 3–4.
  - `scripts/cpuset-guard.sh:30-31` assumes 12 CPUs, so its pins probably do not apply here (inference).
  - Against H4 as the main cause: in the same gate, other p95 prints (inbox, availability, inventory) are close to S28 values. Push p95 is somewhat higher (1950 vs 1478–1698 ms).
  - The earlier `campaign-dispatch.test.ts:401` timeout suggests load can still add noise.

Not supported by the code: relay or subscriber drops, a permission cache change, sweep or revocation changes, worker scheduling (no handlers or subscriptions in this test).

### 5. Reproduction and instrumentation (coordinator, via make)

Keep messages, sockets and thresholds as they are. All edits below are temporary and **never committed**.

**E0, baseline.**
- `make test-paths P="apps/api/test/soak/realtime-latency.serial.test.ts"`
- `make test-paths P="--shard=3/3"` (the same vitest split the gate uses, so the DB is loaded).
- Alone red = a code cost problem. Alone green but shard red = H2 matters.
- Record `uptime` and `free -h` with each run.

**E1, one-line A/B (tests H1).** Remove `AND ${conversationNotBlockedSql()}` from `conversationScopeWhere` only, rerun E0, then restore it. This is a security filter, so diagnosis only. If 20 sockets returns to ~40 s and 100 to ~55 s, H1 is confirmed.

**E2, commit control (tests H4).** Run the same file at `e2fc4802^` and at `e2fc4802`, in separate worktrees with their own `COMPOSE_PROJECT_NAME` and a fresh test DB, back to back.

**E3, phase timers** in `liveRecipients`, aggregated per level and printed after the test:
- ms for `rbacVersion`;
- ms for the permission lanes;
- ms for `liveSessionIds`;
- total ms and count of `visible()`;
- time each event waited in the tenant chain (in `createFanout`).

Counts and timings only, no ids or content.

**E4, plateau check (H3).** At 100 sockets, print every 10 s:
- the owner's `received.size`;
- the number of `messages` rows for the account;
- the number of `message.received` rows in `outbox_events`, total and still unpublished.

Also dump the `rt.logs()` lines with `REALTIME_*` or `HANDLER_FAILED` codes. A counter that stops moving means lost events; a steady slope means backlog only.

**E5, query plan.** Inside `withTenant` (role `spa_app`), right after the soak in the loaded DB, run `EXPLAIN (ANALYZE, BUFFERS, SETTINGS)` on the `findConversationInScope` SQL (`.toSQL()`) for three accesses: owner, branch manager, assigned-only. Compare `Planning Time` with `Execution Time`, with and without the block predicate. Also read `n_live_tup` and `last_autoanalyze` from `pg_stat_user_tables` for `conversations`, `customers`, `customer_global_ids`, `customer_merges`, `channel_contacts`.

### 6. Approaches (only after E1/E2/E5)

**A. Evaluate the block rule once per event (recommended).**
- In the recipient path, check the conversation's blocked state once per (transaction, conversation). `isBlockedConversation` already exists (blocked-contacts.ts:79-83).
- Then run each user's scope query without that predicate.
- Keep the predicate on by default in `conversationScopeWhere` and `sendScopeWhere`. The opt-out is a narrowly named helper used only by `conversationVisible`.
- It helps every scope kind, including `assigned` users (likely the common Sale case). It also helps push, which uses the same function (`apps/api/src/modules/push/push-delivery.ts:272-274`).
- Memo key: `WeakMap<Tx, …>`, so nothing is cached across events and permission changes still apply at once.
- Risk: it touches a security filter, so it needs the negative tests in §7. `lostConversation` must keep "blocked means not visible".

**B. Memoize the whole visibility answer by scope signature within the transaction.**
- Key: conversation + `view` + `queue` + `branchFilter`, plus `userId` only when a scope has `assigned` or `own`. `userId` is used only for those (`apps/api/src/modules/rbac/scope-sql.ts:69-85`).
- 99 same-branch managers then cost one query, a large gain for this test.
- **Weakness:** `assigned` users still pay the heavier query each, so on its own it can turn the test green while the regression stays for Sales. A key mistake would leak conversations.
- Keep it as a follow-up only if A leaves too little headroom.

**C. Cheaper SQL for the single-row case** (correlated `EXISTS`, or an index).
- Choose this if E5 shows execution time or a seq scan dominating, rather than planning.
- Keep the hashed form for lists and reports (blocked-contacts.ts:43-47,66-75).

Recommendation: **A** if E1 confirms H1. Use C instead, or with A, if E5 points to the plan. One cause per PR. If E1 does not restore the timings, stop and go back to E3/E4; do not ship A on inference.

### 7. Red-first regression

1. **Deterministic cost test** (red today), next to `apps/api/test/realtime/chat-fanout.test.ts`:
   - 5 managers of one branch and one ingested message.
   - Spy on the pg client `query` and count statements that mention `customer_global_ids` during **one** fan-out.
   - Expect 1 per event; today it is 5. No timing assertion.
2. **Safety tests** (green before and after, and they must fail if the filter is dropped):
   - a blocked 1-1 thread gives no `message.received`, `conversation.updated` or push recipient for owner, manager or assignee;
   - a normal thread still reaches the in-scope users;
   - a manager of another branch and an unassigned technician get nothing;
   - two `assigned` users get different answers.
3. The soak itself, unchanged, is the acceptance check, run alone and as `--shard=3/3`.
4. Also run `apps/api/test/channel/blocked-contacts.test.ts`, `apps/api/test/realtime/` and `apps/api/test/push/`, then `make lint` and the task gate.

Review: `tenant-reviewer` (scope filter) and `security-reviewer`.

### 8. Open questions

- Technical: why exactly 100/200 (E4)?
- Technical: does the cost sit in planning or execution (E5)?
- Technical: do the cpuset pins apply on this host? Check only; gates are out of scope.
- Out of scope, worth a later task: realtime events are dropped with no retry or `resync` when fan-out throws (§3.9).
- No new business decision is needed. The test's own note on the 50 msg/s burst saturation (test :62-65) is an existing owner question and is not reopened here.

---

## Phụ lục B: kế hoạch S35-03 (nguyên văn)

### S35-03 plan: realtime soak red at the S35 sprint gate

#### Status and blockers
- **No business question blocks phase 1.**
- **The root cause is not confirmed.** At HEAD 025f1f74 the unchanged soak passed alone (3/3, 164.75 s; levels 9.1 s, 40.3 s, 103.6 s). The `--shard=3/3` run was still going when this plan was written. Brainstorm H1 (block predicate cost) is a hypothesis only.
- Therefore only `prompt-S35-03-p1.md` exists. The fix phase is planned after the checkpoint below. The coordinator does not start it without reviewed evidence.

#### Goal
Find the measured cause of p95 24 s at 20 sockets and 100/200 at 100 sockets, then fix that one cause. Done = the soak green alone and in shard 3, and the S35-03 task gate green.

#### Scope
One task, one PR, branch `cook2/S35-03`, one commit per phase.
- P1 (R1, test only): visibility-cost probe + equivalence matrix + counts-only soak progress.
- P2 (R3 if it touches the scope filter): one minimal fix, **to be replanned**.

Out of scope: p95/traffic/socket/timeout changes, skips, gate or cpuset changes, production flags or hooks, retry/resync of lost fan-out events (brainstorm §3.9; separate task), blocked S35-02 work.

#### Settled, do not reopen
- No security filter is removed or disabled, even for diagnosis (brainstorm E1 is **not** run).
- No broad opt-out API; no cache across events.
- The block rule stays on by default in `conversationScopeWhere` and `sendScopeWhere`.

#### Verified facts used
- `liveRecipients` runs `visible()` sequentially per user and audience in one transaction (`realtime/recipients.ts:86-93`).
- Each call is `findConversationInScope` (`chat/conversation-scope.ts:120-137`), which ANDs `conversationNotBlockedSql()` (`:116`).
- That predicate computes the whole blocked-customer set, then tests one row with `IN` (`channel/blocked-contacts.ts:25-59`).
- Fan-out is one promise chain per tenant (`realtime/chat-fanout.ts:105-113`). Push uses the same visibility function (`push/push-delivery.ts:273,400`).

#### Coordinator runbook (P1)
```sh
export COMPOSE_PROJECT_NAME=spamkt-cook2-s35-03
export COMPOSE_FILE=compose.yaml:compose.push.yaml
make fmt
make lint
mkdir -p .test-tmp
make test-paths P="apps/api/test/realtime/conversation-visibility-cost.serial.test.ts apps/api/test/channel/blocked-contacts.test.ts" 2>&1 | tee .test-tmp/s35-03-probe.log
uptime; free -h
make test-paths P="apps/api/test/soak/realtime-latency.serial.test.ts" 2>&1 | tee .test-tmp/s35-03-alone.log
uptime; free -h
make test-paths P="--shard=3/3" 2>&1 | tee .test-tmp/s35-03-shard.log
grep -h "\[S35-03\|realtime-latency" .test-tmp/s35-03-*.log
```
- Run one at a time, under the heavy lock.
- With `tee`, check the pipeline status (`set -o pipefail`).
- A new test file can move files between shards. Confirm the soak appears in the shard log; if not, run `--shard=1/3` / `2/3` and use the one that holds it.
- Accept P1 when: the probe file and `blocked-contacts` pass, both soak runs print `progress`, `plan`/`tables` lines (pass or fail), and lint is clean. A passing probe is **not** red proof.
- Also record from the current (pre-P1) shard run: pass/fail and the three durations.

#### Checkpoint: decide from the loaded (shard) run
`S` = mean visibility statement ms in `progress`. `E` = planning + execution of `current` from the soak `plan` lines. Ratios are guidance for judgement, not gates.

| Observation | Meaning | Next |
|---|---|---|
| `current` much costlier than `candidate` (about 2x in planning+execution, with fewer buffers or loops) for all three accesses, and `E` x recipients explains most of the per-event time | SQL shape of the single-row check | Replan P2 = **C** |
| `share` is a large part of `current` (about 40% or more), but `candidate` is not clearly cheaper (for example planning dominates both) | Block check cost, independent of the user | Replan P2 = **A** |
| `E` small but `S` many times larger; high `loopP99Ms` / `load1` | Process or host contention, not this SQL | No production fix from P2; replan or report to the owner |
| `receivedMax` and `permissionLoads` stop rising, `unpublished`=0, count < N | Lost events (H3), check `degraded` codes | Replan on the failing fan-out step |
| Counts rise steadily until the deadline | Backlog only | Use the rows above |
| Seq scans and stale or zero `last_autoanalyze`, `current` and `candidate` both slow | Planner statistics on the shared DB (H2) | Replan; an index or statement shape proven on that DB |
| Shard green as well | Not reproduced | Ship no fix on inference. Keep the probe, rerun the sprint gate, report the earlier failure as unexplained with the CI timings |

#### P2 candidates (not approved for implementation yet)
**C, preferred if measured (narrowest).** Use the correlated `NOT EXISTS` form for the single-row path only (`findConversationInScope`); lists and reports keep the hashed/InitPlan form. The filter stays inside the same statement, so no new opt-out and no memo. It is logically equivalent: a NULL `customer_id` matches no row in both forms. P1's matrix checks this on real RLS.

**A.** Evaluate the block rule once per (transaction, conversation id), only inside `conversationVisible`, then run the scope query without it for those calls. It splits a security filter in two, so it needs a narrowly named helper, a `WeakMap<Tx,…>` memo (nothing across events) and negative tests.

Not proposed: memoising whole visibility answers by scope signature (leak risk, leaves `assigned` users slow).

#### What the P2 prompt must require
- Exact truth table unchanged: blocked uid (friend row), pure blocked provisional customer, real person holding a blocked id (named, phone, other id, merged), groups, RLS, 403 to "not visible", missing and cross-tenant conversation, `all`/`branch`/`assigned`/queue (`own` has no representation on conversations, `conversation-scope.ts:66`), branch filter, assignee revocation, `lostConversation` audiences (`recipients.ts:126-145`).
- **Red first:** a test that fails on current code for the measured cause (for A: exactly one block-rule statement per event for 5 managers, counted with `countStatements`; for C: a deterministic plan/buffer comparison on a fixture whose difference P1 showed). Save the failing output before editing, then the green output. No wall-clock threshold.
- Green commands:
```sh
make test-paths P="apps/api/test/realtime/ apps/api/test/channel/blocked-contacts.test.ts apps/api/test/chat/conversation-scope.test.ts apps/api/test/chat/multi-branch-chat-scope.test.ts apps/api/test/chat/multi-branch-matrix.test.ts apps/api/test/push/"
make test-paths P="apps/api/test/soak/realtime-latency.serial.test.ts"
make test-paths P="--shard=3/3"
make lint
```
- Then the task gate. Reviews: `tenant-reviewer` and `security-reviewer`.

#### Dependents to re-grep before P2
`git grep -nE "conversationScopeWhere|findConversationInScope|conversationNotBlockedSql|conversationVisible" apps/api/src apps/api/test`

Sensitive consumers: `realtime/recipients.ts`, `push/push-delivery.ts`; boundary tests `test/push/push-boundary.test.ts:164-183` and `test/customer/timeline-boundary.test.ts:165-191` pin import and usage names.
