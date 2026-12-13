# Jev runtime — triển khai và thử E2E thật

Ngày 12/12/2026 · HEAD `708b4435645975406eff4003894030b7d62a0b6a` cùng working-tree diff.

**Trạng thái mới nhất: đã tạo đúng một PR demo #1857, review thật và đóng; chưa hoàn tất full production runtime/merge E2E.**
Chỉ commit/push ghi chú demo trong worktree cô lập. PR đã xác minh `CLOSED`, `mergedAt: null`.
Phần lịch sử dưới đây mô tả các lượt trước khi chủ dự án cấp quyền publish demo; kết quả mới nhất ở cuối báo cáo.

## Triển khai trong lượt này

- `jev-job.py`, `jev/executor.py`: entrypoint cố định; kiểm worktree cô lập, mode/quyền thực thi, job/run; nối writer thật `phase-wfcoc.sh`; pin context sau checkout; kiểm footprint và bằng chứng verify.
- `jev-cli.py`: register, authorize, tick, case, patch, stop, resume, wake; status tách writer/native-wake tường minh khỏi callback tự động chưa có.
- `phase.sh`: context hook sau checkout; đường cũ không có biến hook giữ nguyên.
- `oc-backend.sh`, `jev-wake.sh`, `jev/coordinator.py`, `jev-session.py`: SID tường minh, bridge retention có phạm vi, packet/call budget tích lũy, native turn chỉ đọc qua Supervisor. Model không tự áp directive hoặc ghi control state.
- `jev-demo.py`: canary thật có thời hạn, không publish; lưu run/receipt/context/restart evidence.
- Giữ và dùng các primitive untracked có sẵn `jobs.py`, `runtime.py`, `sessions.py`; bổ sung stop cho native jobs trong runtime.

## Nguyên nhân gốc và test đỏ

1. Runtime trỏ đến entrypoint production chưa tồn tại: test `test_default_worker_returns_typed_preflight_failure_instead_of_missing_program` đỏ vì không có `result.json`. CLI thiếu register: `test_cli_can_register_authorize_and_tick_off_without_side_effects` đỏ với `invalid choice: register`. Lần đỏ: `TMPDIR=/tmp/opencode make wfcoc-jev-test`, **117 test, 2 lỗi**. Sau sửa: cùng lệnh **117 pass**.
2. Đưa root chuỗi từ CLI vào reference vốn dùng Path làm register lỗi `unsupported operand type(s) for /: str and str`; Controller chuẩn hóa root sang Path, test CLI xanh.
3. Backend bỏ qua SID truyền vào: `test_backend_refuses_invalid_explicit_sid_before_starting_any_process` đỏ (exit 0 thay vì 2). Đã thêm kiểm SID và argv `--session SID`.
4. Bridge dùng `set -e`, trong khi backend cũ được viết cho caller không bật errexit; `oc_sweep` thăm legacy state chưa tồn tại làm thoát trước khi CLI khởi chạy. Test backend với errexit đỏ (exit 1), sửa caller kiểm explicit return của `oc_start`. Seam test chạy Supervisor + oc-backend + SessionRegistry thật, chỉ CLI model giả, chứng minh hai case dùng cùng SID, calls tích lũy, wake lặp không gọi model thêm.
5. Runtime đọc config riêng nên bỏ qua công tắc rollback `WFC_JEV_MODE=off`. Test `test_environment_off_switch_prevents_execution_of_active_persisted_config` đỏ (`progress` thay vì `off`, 121 test/1 lỗi). Runtime/executor/native wake nay dùng cùng `settings`; fixture cấu hình native cũng được bổ sung schema version hợp lệ.

## Kiểm chứng cuối trên working-tree hiện tại

- `TMPDIR=/tmp/opencode make wfcoc-test`: **141 Python test pass**, dispatch **11/11**, wrapper **9/9**, exit 0.
- `PYTHONWARNINGS=ignore::ResourceWarning TMPDIR=/tmp/opencode make hooks-test`: **29 + 6 + 119 + 141 = 295 Python test pass**, toàn bộ shell suite pass, exit 0.
- `git diff --check`: exit 0. Các bài test helper dùng host Python theo Make target có sẵn; không chạy app Node/Postgres trên host.
- Không chạy cổng task/sprint live, vì writer chưa thành công và chưa có review/merge; không đánh dấu các cổng đó xanh.

## Lệnh live và bằng chứng

```sh
python3 scripts/wfcoc/jev-demo.py --live --root "/Volumes/World War/Workspace/spamkt"
python3 scripts/wfcoc/jev-demo.py --live --root "/Volumes/World War/Workspace/spamkt" \
  --wake-case /tmp/opencode/spamkt-cook2-jev-demo-cfd58f0df1
python3 scripts/wfcoc/jev-demo.py --live --root "/Volumes/World War/Workspace/spamkt" \
  --wake-case /tmp/opencode/spamkt-cook2-jev-demo-cfd58f0df1 --native-canary
```

Worktree: `/tmp/opencode/spamkt-cook2-jev-demo-cfd58f0df1`.

| Lượt | Bằng chứng tương đối trong worktree | Kết quả |
|---|---|---|
| Writer thật | `.cook2/JEV-DEMO-cfd58f0df1/jev/demo-report.json` | `needs_task_decision`; chưa có note demo |
| Writer run | `.cook2/JEV-DEMO-cfd58f0df1/jev/jobs/802fc3f3bf154019af2b9d4be5c8d826/` | Supervisor `timed_out`, 300 giây, exit -15 |
| Context | Cùng run, `context.json` | 694 byte; hash `292cc5af0e3ead829bd90d12df3b1cfc14d4411a117be797f58b854d8f1cb4d5`, branch demo trên HEAD nêu trên |
| Jev assessment | `.cook2/JEV-DEMO-cfd58f0df1/jev/requests/e5a02a540b27486ca0e7f77b74745d1d.json` | `unavailable`, usage null; môi trường lượt này không có cả hai biến key; đây không phải request Jev thành công |
| Native bridge đầu | `.cook2/JEV-DEMO-cfd58f0df1/jev/coordinator-jobs/38f2eaa03aa9718cf1d009fa930f8d1b/` | Failed exit 1 trước khi mở log CLI; lỗi errexit nêu trên đã sửa và kiểm seam |
| Native canary sau sửa | `.cook2/JEV-NATIVE-85cf6cee33/jev/native-report.json` | CLI thật, `timed_out` 180 giây; chưa nhận SID/step; không chạy lượt resume thứ hai |
| Native run sau sửa | `.cook2/JEV-NATIVE-85cf6cee33/jev/coordinator-jobs/c6335559499fef5928d585afdb7087c0/` | JSONL/stderr CLI rỗng khi hết hạn; không có bằng chứng inference/usage |

Route writer được gọi: `opencode-go/deepseek-v4.1-flash`. Backend `opencode --version`: **1.19.6**; `opencode.sh --check` xác nhận binary, bubblewrap và login Go. Docker server báo **29.4.0**. Các kiểm này không chứng minh provider đã trả lời.

Một case lỗi writer được giao, restart tick giữ nguyên case/run, không gọi writer lần hai. Không review/gate/ship nào đã chạy live. Không báo usage chưa biết là zero hoặc suy ra hết quota; không mở reserve từ timeout.

## Ranh giới thật và giả

- Live writer: Controller, Supervisor, executor, checkout, context hook, helper và sandbox/CLI thật. Chưa có bằng chứng model hoàn thành inference.
- Live native canary: case được tạo tổng hợp và đánh dấu rõ; Supervisor/backend/CLI thật, không có native response thành công.
- Bộ seam: file/git/worktree/tiến trình/registry thật; API/CLI model giả. Two-phase normal flow và targeted failed-job retry của runtime cũ vẫn dùng external worker fixture, không được tính là full production E2E.

## Chưa hoàn tất / điều kiện còn thiếu

- Cần cấu hình lại key Jev qua nguồn private hiện có cho process gọi canary; không đưa key vào repo/chat.
- Cần xác định vì sao OpenCode live không phát JSONL trong thời hạn; chưa biết đó là initialization, mạng, provider hay tài khoản. Không có bằng chứng quota exhaustion.
- Executor spec/review/risk/security, leader brainstorm/plan/check/spawn và callback runner/lane chưa nối production.
- `ship`/`finish` hiện là blocked boundary. Ngoài thiếu tích hợp, commit/push/PR/merge vẫn cần quyền riêng của chủ dự án; quyền demo không cấp quyền đó.
- Plan patch hiện dùng kiểm graph/CAS sẵn có, chưa có atomic versioned prompt/content-check publication đầy đủ.
- Chưa có native resume live thành công, tự dispose session, E0/E1 hai task/hai phase, hoặc gate sprint live.

Do đó không đánh dấu P3/P4/P5 hoàn tất và không chuyển sprint/lane hiện hữu sang Jev.

## Bổ sung điều tra nguyên nhân timeout (12/12/2026, 12:49 UTC)

Phần này thay thế các nhận định trước đó rằng chưa có bằng chứng quota hoặc chưa nhận được SID ở mọi nguồn log. JSONL theo job vẫn rỗng, nhưng log nội bộ OpenCode có SID và lỗi provider:

- Writer: `$HOME/.local/share/opencode-workflow-stable/log/opencode.log:113124` ghi SID `ses_d95ff04b9ffecXdz54MACBg5EV` đúng worktree demo; dòng `113152`, lúc **11:26:22 UTC**, ghi `OpenCode Go usage limit reached (weekly, resets in 1d 12h)` cho `opencode-go/deepseek-v4.1-flash`.
- Native wake: `$HOME/.local/share/opencode/log/opencode.log:212568`, lúc **11:37:00 UTC**, cùng lỗi quota tuần; SID `ses_d95f542ebffebqZpIODyIBG22F` khớp lượt native demo.
- Chạy lại một canary có giới hạn 20 giây với `--print-logs --log-level DEBUG` trong thư mục diagnostic cho thấy CLI tạo session, vào model stream rồi nhận cùng lỗi quota lúc **12:49:13.817 UTC**, trước khi có text/step JSONL. Không cần chạy lại demo 300 giây để tái hiện.
- Wrapper writer `scripts/workflow-stable/opencode.sh:329-339` đợi process kết thúc rồi mới phân loại lỗi và xuất summary. CLI lần này còn sống sau lỗi stream, nên wrapper chưa đến bước phân loại/fallback; Supervisor cuối cùng ghi timeout 300 giây. Native bridge cũng đợi process kết thúc, nên hết 180 giây.
- Vì vậy triệu chứng “treo, log rỗng” là **quota tuần đã hết + CLI không kết thúc sau stream error + wrapper chưa thu được lỗi nội bộ**, không phải bằng chứng deadlock controller hay timeout do model đang viết code.
- Metadata/receipt chẩn đoán trước tại `/tmp/opencode/jev-diagnostic-jnyf0vt2/report.json` xác nhận nguồn key private tồn tại, mode `0600`; khi truyền `TYPESAFE_API_KEY_FILE`, Jev trả lời thành công (`jev-1.14.0`, 348 input/40 output token). Do đó Jev unavailable trong demo là thiếu wiring nguồn key vào process, không phải key không tồn tại.

Chưa sửa đường xử lý quota trong lượt điều tra này. Cần test đỏ cho terminal quota error trong khi CLI còn sống, thu lỗi có phạm vi theo run/SID và kết thúc sớm để router xét các route hợp lệ theo policy; không mở reserve chỉ dựa timeout. Không thay đổi gói cước hoặc bật Use balance tự động.

## Thử các model còn lại theo yêu cầu chủ dự án

Chủ dự án cho phép tạm thử model khác vì OpenCode Go hết quota. Không sửa policy mặc định hoặc bật reserve.

| Route thực tế | Canary có thời hạn | Kết quả |
|---|---|---|
| Claude CLI `sonnet` → `claude-sonnet-5-5` | 45 giây, một turn, không tool, tối đa $0.30 | `CANARY_OK`, completed; chi phí báo $0.0096789 |
| Claude CLI `opus` → `claude-opus-5-5` | 45 giây, một turn, không tool, tối đa $0.50 | `CANARY_OK`, completed; chi phí báo $0.0199338 |
| OpenCode `openai/gpt-6.1-sol` | 25 giây, prompt không dùng tool | `CANARY_OK`, step-finish stop; SID `ses_d95a29d67ffeOGm3RWrplfVQY1`, input 10707/output 7; không coi cost=0 của CLI là bằng chứng miễn phí |

Chỉ target demo được cấu hình lại bằng `jev-cli.py configure --mode active --scopes phase,code_model --profiles claude_sonnet55`. Gọi `resolve` với nguồn key private cho phép Jev chọn Sonnet và cache assessment `20a32629d73536e0ad2fdcd0ae58f6afbf9b4ccbd987c960e7c4bf5f0cf0bcf6`, request `f5a4df805c694e288b0a58d646d4e428`. Không gọi lại Go để tiêu thời gian chờ quota.

Retry đúng case writer cũ qua CAS revision 5, giữ nguyên plan/worktree/footprint. Run mới **`8d128ee20277453498fc8319d2aae7e2`** chạy route `claude/claude/sonnet`, tạo đúng `docs/qa/jev-demo-cfd58f0df1.md`. Helper chạy gen/fmt/lint thật qua Docker project riêng. `jobs/<run>/result.json` xác nhận:

- `outcome: success`, `verified_light: true`.
- `changed_files` chỉ có file demo đã duyệt.
- HEAD `708b4435645975406eff4003894030b7d62a0b6a`, context 694 byte đúng hash đã pin.
- Model usage từ helper: input 4/cache_read 53582/output 363, 2 turns, $0.1403082.

Tick tiếp theo thực sự đến `ship` và tạo case **`bbca429315e940a6975f9dd9809f85a3`** với receipt `blocked`: publication authorization required; không commit/push/PR/merge. Do đó writer + kiểm chứng thật đã đạt, nhưng full E2E review/merge/task gate vẫn chưa đạt. OpenAI SOL mới được kiểm canary, chưa được bật thành profile production; xingchi reserve không được sử dụng.

## Demo publish được chủ dự án cấp quyền — 12/12/2026, 15:10–15:13 UTC

### Kết quả GitHub đã kiểm độc lập

- PR duy nhất: **https://github.com/ducnm-kimei/spamkt/pull/1857**.
- Nhánh `cook2/JEV-DEMO-cfd58f0df1a`, HEAD **`d70a2d400944bfc92a509d520aa9246b512c7575`**.
- Base `feat/jev-controller-runtime`, SHA `708b4435645975406eff4003894030b7d62a0b6a`.
- Commit duy nhất `docs: add isolated Jev live PR demo`; diff chỉ `docs/qa/jev-demo-cfd58f0df1.md`, thêm 3 dòng, không có mã overlay.
- `gh pr view 1857 --json state,mergedAt,closedAt,headRefOid,baseRefName,files,statusCheckRollup`: **CLOSED**, đóng lúc **2026-12-12T15:11:03Z**, **mergedAt null**, đúng SHA/base/file nêu trên.
- `gh pr list --head cook2/JEV-DEMO-cfd58f0df1a --state all --json number,state,url`: đúng **một** PR, #1857 CLOSED.
- `gh pr checks 1857`: exit **1**, `no checks reported`; `statusCheckRollup: []`. Không coi đây là CI pass.
- `gh pr diff 1857` và `git show --stat --oneline d70a2d4`: kiểm độc lập diff ghi chú; `git ls-remote --heads origin feat/jev-controller-runtime cook2/JEV-DEMO-cfd58f0df1a` xác nhận base giữ nguyên và nhánh demo đúng SHA.

### Mã tích hợp tối thiểu trong working tree, không commit lên PR demo

- `scripts/wfcoc/jev/publication.py`: harness publish có giới hạn, không thay cổng merge. Quyền file private bên ngoài worktree ràng buộc target, manifest hash, branch, base và content hash từng file. Chỉ nhận một ghi chú `docs/qa/jev-demo-*.md` ≤ 4 KiB. Index phải rỗng; stage đúng file, kiểm commit/diff/content; lấy risk script từ base đã pin; chỉ R0; không force push.
- Grant bị đánh dấu consumed bằng tạo file độc quyền **trước** side effect; kiểm PR mọi trạng thái trước create. Kết quả create mơ hồ phải reconcile, không tự tạo lần nữa.
- `jev/executor.py`, `jev/runtime.py`, `jev-job.py`: truyền nguồn quyền qua tham số trusted, model/manifest không cung cấp argv/env. Ship thật qua Supervisor/Runtime trả receipt có PR/SHA/risk/files. Spec/review/security gọi dispatcher theo policy, kiểm JSON đúng SHA/scope/acceptance; pinned security vẫn Opus.
- `scripts/wfcoc/jev-demo-publish.py`: retry đúng case ship; giữ overlay ngoài commit; thu status/diff/staged/log/tracking/base diff/all included commits trước commit; tạo đúng một PR và đóng trong `finally` kể cả review lỗi. Lưu worktree và bằng chứng.
- Không dùng `ship.sh` cho demo vì helper stage cả `scripts/` và `docs/`, sẽ đưa overlay chưa commit vào PR; đây là harness demo tường minh, không tuyên bố full autonomous ship/merge.

### Test đỏ → xanh và lỗi hợp đồng review thật

1. `TMPDIR=/tmp/opencode make wfcoc-jev-test`: **123 test, 2 lỗi** trước triển khai: `Executor.__init__() got an unexpected keyword argument 'publication_file'`, `No module named 'jev.publication'`. Test xác minh grant private/ngoài worktree/ràng buộc identity và từ chối receipt sai SHA/scope/acceptance/findings/verdict.
2. Lượt live đầu: Sonnet trả `clean`, nhưng tự thêm giải thích vào chuỗi `checked_acceptance`, nên spec receipt **bị từ chối**, không giả PASS. Root cause là prompt nói “array” mà không quy định literal strings. Đã thêm JSON contract mẫu giữ nguyên chuỗi acceptance; không nới validator để nhận nội dung sai schema.
3. Để retry chỉ đọc trên chính PR đã đóng, viết test trước: **124 test, 1 lỗi**, `cannot import name 'review_target'`. Sau triển khai, chỉ cho review PR OPEN/CLOSED nhưng chưa merge, đúng SHA/files; không reopen PR và không publish lại.
4. Kiểm chứng mới nhất trên source working tree tại HEAD `708b4435`:
   - `TMPDIR=/tmp/opencode make wfcoc-test && git diff --check`: **144 Python test pass**, dispatch **11/11**, wrapper **9/9**, exit 0.
   - `PYTHONWARNINGS=ignore::ResourceWarning TMPDIR=/tmp/opencode make hooks-test`: **29 + 6 + 119 + 144 = 298 Python test pass**, mọi shell suite pass, exit 0.
   - Đây là Make helper test dùng host Python theo target hiện hữu; app Node/Postgres không chạy trên host. CLI GitHub/Jev/model trong demo là thật; fake CLI/API chỉ có trong bộ unit/seam.

### Lệnh live và receipt thật

```sh
TYPESAFE_API_KEY_FILE="$HOME/.config/spamkt/jev.env" python3 scripts/wfcoc/jev-demo-publish.py \
  --root "/Volumes/World War/Workspace/spamkt" \
  --demo-root /tmp/opencode/spamkt-cook2-jev-demo-cfd58f0df1 --one-demo-pr-close
TYPESAFE_API_KEY_FILE="$HOME/.config/spamkt/jev.env" python3 scripts/wfcoc/jev-demo-publish.py \
  --root "/Volumes/World War/Workspace/spamkt" \
  --demo-root /tmp/opencode/spamkt-cook2-jev-demo-cfd58f0df1 --review-closed-pr
```

Bằng chứng dưới `.cook2/JEV-DEMO-cfd58f0df1/jev/` trong worktree demo:

| Bước | Run / artifact | Kết quả thật |
|---|---|---|
| Ship qua Runtime | `jobs/512e722cfa6f43488f793a7cd0ae000a/result.json` | success, PR #1857, đúng SHA, R0, đúng một file |
| Spec đầu | `jobs/0c20ad511ee64c9aa2e34e6a84a31de7/review.log` | Sonnet 5.5, clean nhưng sai schema acceptance; receipt failed, $0.1233099 |
| Security bổ sung trước close | `extra-security-review/`, receipt `3e4c202640f142a2860d1c567602873b.json` | Opus 5.5, clean/exact SHA/files; $0.2531566; role `review_pinned`, không hạ model |
| Spec retry sau close | `jobs/6102a4fc0ca14eaeab2cb41b49c93c16/result.json` | success, Sonnet, clean, exact SHA/files/literal acceptance |
| Review độc lập sau close | `jobs/9ecb09c62e8a4be0982a62ac1972af46/result.json` | success, Sonnet, clean, exact SHA/files |
| Tổng hợp | `publication-report.json` | ticks đầu và post-close, jobs, Opus receipt, facts/checks GitHub, closed PR |

Reviewer là các invocation CLI độc lập qua router/dispatcher hiện có, không spawn subagent. R0 graph tự skip risk/security theo controller; kiểm security Opus bổ sung là thật nhưng không giả thành job security đã chạy trong graph. Review đầu và Opus chạy khi PR còn mở; hai receipt spec/review hợp lệ cuối cùng chạy read-only sau khi PR đã đóng trên cùng SHA.

### Ranh giới còn lại

Runtime đã thật sự đi qua writer → light verify → ship → spec → review và đến **finish**. Case cuối **`150ebd6aa81d4a88b8bc3f9d9d100dbc`**: `finish` blocked vì không có quyền merge. **Không chạy merge helper; không chạy task/sprint gate**, vì không có merge theo quyền đã cấp. Không đánh dấu task/sprint done hoặc full production E2E xanh. Các milestone callback/lane/leader/native resume ở phần trước vẫn chưa được chứng minh bởi demo này.

## Sửa và kiểm thử callback hoàn tất

- Test tái hiện đã thấy đỏ: `test_runner_callback_exact_identity_modes_stop_restart_no_duplicate`, `owned != done`; `TMPDIR=/tmp/opencode make wfcoc-jev-test` có 145 tests, 1 failure.
- Nguyên nhân: nhánh `Runner.step(probe=True)` trả `owned` cố định kể cả controller đã lưu `done`. Sửa trong `scripts/wfcoc/jev/callbacks.py` để probe trả `done` khi đúng scope active, không paused và state đã hoàn tất; các điều kiện off/shadow/identity/stop vẫn giữ nguyên.
- Sau sửa: `TMPDIR=/tmp/opencode make wfcoc-jev-test`: **145/145 pass**, 17.968 giây.
- Regression mới: `TMPDIR=/tmp/opencode make hooks-test && git diff --check`: exit 0; **29 + 6 + 119 + 165 = 319 Python tests pass**, các shell suite pass, bao gồm dispatch 11/11 và wrapper 9/9. Có ResourceWarning từ các test helper cũ chưa đóng file, không có test failure.
- Đây là kiểm thử store/process/callback thật với external worker fixture, không phải lượt merge E2E live mới. Không tạo/reopen/merge PR hoặc gọi model trong lượt sửa callback này.
