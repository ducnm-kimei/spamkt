# wfcoc: điều phối rẻ, model theo vai

> **Jev đang triển khai, mặc định off:** đã có receipt/state/context và task-model assessment trong dispatcher/phase wrapper. Hướng dẫn: `scripts/wfcoc/jev/README.md`; lệnh `make wfcoc-jev-test|wfcoc-jev-config|wfcoc-jev-status`. Chưa bật callback tự động hoặc thay cơ chế handoff/resume task. Policy/bảng dưới là baseline khi Jev off.

Trạng thái: chủ dự án chốt 12/12/2026 · biến thể của `workflow-stable` · thứ tự ưu tiên như `CLAUDE.md` (bất biến > skill dự án > ADR > tài liệu này). Quy trình từng bước: `.claude/skills/wfcoc/SKILL.md` + `.claude/skills/workflow-stable/SKILL.md` (phần dùng chung).

## 1. Ý tưởng

`workflow-stable` cho Claude làm mọi vai (đắt), `workflow-stable-ocfull` cho OpenCode làm mọi vai (rẻ nhưng reviewer cùng họ model người viết). `wfcoc` tách hai việc:

1. **Điều phối rẻ:** phiên leader chạy OpenCode/DeepSeek Flash — chỉ đọc sự kiện, mở/đóng task, gọi helper, merge qua cổng.
2. **Model theo vai, tất định:** `scripts/wfcoc/router.py` đọc `policy.json` và chọn backend + model cho từng vai, có **dự phòng chéo provider** khi một bên hết hạn mức. Phiên điều phối không tự chọn model.

Vì phiên OpenCode không gọi trực tiếp được agent Claude, các vai Claude được chạy như **tiến trình riêng** (`claude -p`) do helper khởi động — không phải bằng công cụ Agent. Đây là thay đổi kiến trúc chính so với `workflow-stable`.

## 2. Policy model (nguồn: `scripts/wfcoc/policy.json`)

| Vai | Mặc định | Dự phòng | Không hạ cấp |
| --- | --- | --- | --- |
| Điều phối (leader) | `opencode-go/deepseek-v4.1-flash` | `openai/gpt-6-luna` (OpenCode, `quota_alt`), rồi Claude Sonnet | Flash/GLM chung quota |
| Brainstorm low | `claude/haiku` (19/12/2026) | `claude/sonnet`, `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` | |
| Brainstorm medium/high | `claude/sonnet` (high hạ từ Opus 19/12/2026) | `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` | Opus **không** có trong candidate brainstorm |
| Planning (mọi bậc) | `claude/sonnet` | `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` | |
| Code UI | `opencode-go/deepseek-v4.1-flash` | `openai/gpt-6-luna`, rồi Claude Sonnet | |
| Code logic low/medium | `opencode-go/deepseek-v4.1-flash` | `openai/gpt-6-luna`, rồi Claude Sonnet | |
| Code logic high | `claude/sonnet` | `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` | |
| Code vòng sửa ≥ 2 | `claude/opus` | — | ✔ |
| Review R0–R2 | `claude/sonnet` | `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` | |
| Review R3 | `claude/sonnet` | `claude/opus`, rồi `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` | |
| Reviewer ghim tenant/zalo/security | `claude/opus` | — | ✔ |

Quy tắc phụ:

- **Vùng file** (`router.py area`): có bất kỳ đường dẫn logic → `logic`; chỉ UI → `ui`; không rõ → `logic` (không hạ model do đoán sai). Khớp theo biên thư mục (`apps/web` không khớp `apps/webhook`).
- **Rủi ro code:** chủ dự án chốt 12/12/2026: **không** nâng Opus theo R3; Opus chỉ từ vòng sửa thứ 2 (`code_escalate_opus_from_fix_round: 2`). `--risk` vẫn được truyền (review dùng; phase nhạy cảm ghi nhận) nhưng không đổi model code. Đây là khác biệt có chủ đích so với `models.json` (`opus_when_risk_at_least`).
- **Ngân sách Claude** theo độ phức tạp (low $4/30' effort low; medium $10/45' medium; high $25/45' high). Vòng sửa: ngân sách × 0.5, effort tối đa `medium`. OpenCode không đặt USD (tính theo gói OpenCode Go).
- **Effort plan theo rủi ro (P0, 19/12/2026):** plan độ phức tạp low/medium với risk R0–R2 (`plan_low_effort_max_risk`) dùng `--effort low` (ngân sách/thời gian giữ nguyên); R3 hoặc thiếu `--risk` giữ `medium`; high giữ `high`. Leader luôn truyền `--risk` khi gọi plan.
- **Override** (chủ dự án): `WFC_PROVIDER`, `WFC_MODEL`, `WFC_EFFORT`, `WFC_BUDGET_USD`, `WFC_TIMEOUT` — ghim một lượt, bỏ dự phòng. `fable` bị từ chối.
- `never_downgrade` (Opus escalation, reviewer ghim): hết hạn mức thì **dừng, hỏi chủ dự án**, không tự chọn model yếu hơn.

Sửa policy: PR riêng vào `scripts/wfcoc/policy.json` (file cổng; phiên chạy không sửa).

## 3. Thành phần

| File | Việc |
| --- | --- |
| `scripts/wfcoc/policy.json` | chính sách model + vùng file + ngân sách |
| `scripts/wfcoc/router.py` | `resolve`/`order`/`area`; nguồn duy nhất của quyết định model, exit 2 khi input sai |
| `scripts/wfcoc/dispatch.sh` | chạy một vai (`claude -p` hoặc `opencode.sh exec`), dự phòng chéo provider, `--artifacts` chép kết quả vào `.cook2` |
| `scripts/wfcoc/phase-wfcoc.sh` | chọn model code rồi gọi `workflow-stable/phase.sh`; giữ nguyên nhánh/verify/vòng tự sửa; đổi base `dev`/`main` trần thành `origin/dev`/`origin/main` (tránh local ref cũ ở worktree khác) |
| `scripts/wfcoc/orchestrator-addendum.md` | phần ghép sau `opencode-orchestrator.md`: helper nào thay cho `ws-planner`/`ws-reviewer`/`phase.sh` |
| `scripts/wfcoc/test_router.py`, `test_dispatch.sh`, `test_phase_wfcoc.sh` | test host, không Docker, không model thật |
| `Makefile`: `wfcoc`, `wfcoc-bg`, `wfcoc-status`, `wfcoc-test` | lệnh chủ dự án |
| `scripts/cook2-runner.sh` | marker `.cook2/<target>/flow=wfcoc`, chọn prompt OpenCode + addendum, kiểm opencode |

## 4. Luồng một sprint

1. `make wfcoc T=S6` → runner tạo worktree riêng, thấy `WFC_FLOW=1`, ghi `flow=wfcoc`, dùng backend OpenCode với prompt `opencode-orchestrator.md` + `wfcoc/orchestrator-addendum.md`, model điều phối DeepSeek Flash.
2. Leader xử lý sự kiện `leader-tick` như `workflow-stable`; khi mở một task:
   - **Brainstorm/plan:** leader viết prompt rồi gọi `dispatch.sh brainstorm|plan --complexity … --risk … --prompt-file … --artifacts .cook2/<sprint>/<task>`. Router chọn Sonnet/Opus/GLM; model ghi file ra `.wfcoc/out-*` (Claude cũng vậy cho đồng nhất), dispatch chép vào `.cook2`. Leader đọc file thật. Prompt brainstorm ghi `brainstorm.md` ≤ 15 KB kèm dẫn chứng `file:dòng`; prompt plan chỉ đọc `docs/plan/workflow/planner-digest.md` + brainstorm + task brief + skill vùng chạm, không bắt đọc toàn bộ `CLAUDE.md`/`definition-of-done.md`/`agent-workflow.md`, chỉ xác minh fact còn thiếu bằng đọc đúng dòng (mục tiêu ≤ 30–40 lượt tool), `prompt-<phase>.md` ≤ 9 KB (P0 19/12/2026).
   - **Chi phí (bài học S25, 19/12/2026):** prompt plan yêu cầu số phase tối thiểu đủ đơn vị commit/review (task lớn thường 3–5 phase khi luồng cho phép, ngoài §J vẫn giữ trần file/dòng mỗi phase, tránh 8–9 phase) và prompt phase liệt kê test chạy được trên host cho vùng fixture/seed/route map để bắt đỏ sớm; trước khi mở dồn nhiều lane code nặng kiểm hold `opencode-go` (`scripts/workflow-stable/opencode.sh --check`, đọc dòng `held`) để tránh fallback Claude ngoài ý muốn — không đổi model/reviewer/cổng.
   - **Code:** leader gọi `phase-wfcoc.sh <task> <code> <branch>`. Router chọn DeepSeek/Sonnet/Opus theo độ phức tạp + vùng + vòng sửa và chạy `phase.sh` với env tương ứng.
   - **Review:** leader gọi `dispatch.sh review --risk R… --prompt-file …`; R0–R3 Sonnet (R3: Opus, rồi SOL, rồi GLM). Reviewer ghim chạy `dispatch.sh review_pinned`, luôn Opus, ngữ cảnh riêng. Mỗi vòng tối đa 2 lượt: một reviewer chính theo vùng (zalo/tenant/generic — không gọi generic song song với reviewer ghim vùng, trừ target §J) + `security-reviewer` khi cổng `--auto R3` cần; vòng sửa chỉ review delta `git diff <reviewed_sha>..HEAD` và bỏ reviewer vùng không liên quan (15/12/2026, tối ưu token). Ở target §J (mục 8), reviewer ghim vùng (tenant/zalo) chỉ nhận diff các file `task-pr.sh sensitive origin/dev` + 5–10 dòng tóm tắt phần còn lại; ngoài §J vẫn nhận toàn bộ diff PR như cũ. `security-reviewer` của cổng R3 luôn nhận toàn bộ diff `origin/dev...<SHA>`. Cả hai đọc `docs/plan/workflow/reviewer-digest.md` thay vì đọc lại toàn bộ `CLAUDE.md`/skill; ở §J, `sensitive` rỗng và mức < R3 thì bỏ reviewer ghim vùng (19/12/2026).
   - **Jev key:** `dispatch.sh` và `phase-wfcoc.sh` truyền `TYPESAFE_API_KEY_FILE` (ưu tiên `<repo>/.env.jev` đã gitignore, rồi `~/.config/spamkt/jev.env`; mode 0600) cho riêng `jev-cli.py resolve` như runner làm với controller; tiến trình model nhận `env -u TYPESAFE_API_KEY -u TYPESAFE_API_KEY_FILE`.
3. Cổng task/cổng sprint, `finish.sh`/`merge-pr.sh`, `COOK_RESULT`, handoff, ngân sách 100 lượt OpenCode: **không đổi**.

## 5. Chuyển provider / hết hạn mức

- Mỗi lượt helper chạy candidate đầu; nếu log của **lượt đó** (chỉ phần mới, không quét log cũ) có dấu hiệu hết hạn mức/rate limit/quota (usage limit, rate limit, 429, insufficient quota, …) thì sang candidate kế tiếp, ghi dòng `wfcoc fallback:`.
- Vai `never_downgrade` gặp quota → exit 3; leader ghi `OWNER-REPORT.md`/claim `needs_owner`, báo chủ dự án, `COOK_RESULT: stopped`.
- Lỗi không phải quota (5xx, lỗi cấu hình, lỗi thật) → trả nguyên mã lỗi, **không** fallback và **không** thử lại.
- **Quota của OpenCode Go (đo trên 1.19.6, 13/12/2026):** CLI không phát sự kiện JSON `error` nào và **không thoát**; dấu vết duy nhất là dòng log của chính nó trên stderr (`level=ERROR message="stream error" providerID=… modelID=… small=false … error.error="… usage limit reached (weekly, resets in …)"`), chỉ có khi chạy với `--print-logs --log-level ERROR`. `opencode.sh` và `oc-backend.sh` thêm hai cờ này (chỉ 1.x) và chỉ nhận đúng dòng đó khi nó nằm ở stderr, đúng cả dòng, đúng provider của lượt chạy (quota tính theo provider) và không phải agent tiêu đề (`small=false`); lỗi của agent tiêu đề, của provider khác, hay chữ trên stdout/tool output không phải bằng chứng. Trước khi sửa, worker treo tới timeout rồi bị xếp `timeout` (không chuyển model).
- **Dự phòng khi OpenCode Go hết hạn mức (chủ dự án chốt 23/12/2026):** chỗ đang chạy DeepSeek chuyển sang `openai/gpt-6-luna`, rồi Claude Sonnet (code UI/low/medium, leader, `ws-reviewer-fast`). Bước Sonnet của `ws-reviewer-fast` đến từ việc leader chuyển sang Claude khi Luna cũng bị giữ. GLM cùng provider `opencode-go` nên các mục GLM trong chuỗi dự phòng bị bỏ qua khi OpenCode Go hết hạn mức (không bỏ khỏi policy). Model chính không đổi.
- **Provider chung quota:** Flash và GLM cùng `opencode-go` nên không chuyển giữa chúng khi hết quota. Hết quota thì provider bị giữ tới mốc reset do OpenCode báo (leader: mốc reset OpenCode báo, mặc định 300 phút, tối đa 24 giờ; worker: 300 phút). File hold dùng chung với `opencode.sh`; lượt ghim đúng một provider vẫn thử provider đó rồi mới chuyển, mất vài giây.
- **Leader và task session (chủ dự án chốt 13/12/2026: không chờ, đổi ngay):** `oc_quota_check` dừng đúng process group của session OpenCode hết quota, ghi marker `<short>.quota` (chỉ `<provider> quota`, không có thông điệp hay URL) và hold. Chỉ trong flow wfcoc, runner chuyển **leader** sang route OpenCode dự phòng `roles.orchestrate.quota_alt` của `policy.json` (mặc định `openai/gpt-6-luna`, chủ dự án chốt 23/12/2026) khi provider chính bị giữ và provider của route đó chưa bị giữ; chỉ khi route đó cũng bị giữ mới chuyển sang Claude. Với route Claude, runner chuyển **leader** sang Claude ngay (`.cook2/<T>/leader-claude-until` = epoch hết hold) và tự quay lại OpenCode khi hold hết; nếu provider đã bị giữ từ trước (một phase vừa chạm quota) thì leader mở thẳng bằng Claude, không tốn một lượt khởi động thất bại. Writer/reviewer không đổi: Jev và `dispatch.sh` định tuyến chúng và bỏ qua provider đang bị giữ. Target full OpenCode (`ocfull`) không bị chuyển. Claude hết limit trong lúc leader đang ở Claude vì quota thì không bật fallback OpenCode (sẽ lặp lại quota).
- **Review chỉ đọc:** `dispatch.sh` chạy reviewer trong một **worktree tạm tách biệt** ở HEAD; mọi sửa/commit hay ghi file ignored ở đó bị vứt cùng worktree, không đụng nhánh đang review. Leader vẫn tự kiểm `git status` trước khi merge.
- Exit 75 của `phase-wfcoc.sh` = còn một `phase.sh` khác của task đang chạy: chờ, không gọi lần hai.

## 6. Kiểm chứng

`make wfcoc-test` (và đã thêm vào `make hooks-test`):

- `test_router.py`: 27 test — orchestrator DeepSeek, brainstorm low Haiku/medium-high Sonnet (không Opus), plan Sonnet, code UI/low/medium DeepSeek, code high Sonnet, code R3 **không** nâng Opus, vòng sửa 2 → Opus không hạ, review R0–R3 Sonnet, reviewer ghim Opus, phát hiện vùng (kể cả biên `apps/webhook`), override, từ chối input sai.
- `test_dispatch.sh`: 11 test — dry-run thứ tự, Claude thành công, quota → fallback OpenCode, reviewer ghim không hạ (exit 3), orchestrator OpenCode, thiếu prompt (exit 2), lỗi thật không thử lại, artifact OpenCode chỉ chép file cho phép, dọn `.wfcoc` khi lỗi, reviewer chạy worktree tạm (sửa không đụng cây thật), tự tạo thư mục log.
- `test_phase_wfcoc.sh`: 9 test — UI medium → DeepSeek, logic high → Sonnet, vòng sửa 2 → Opus, R3 giữ chính sách, override độ phức tạp, base `dev`/`main`/trống → `origin/...`, nhánh PR `origin/cook2/...` giữ nguyên.

## 7. Giới hạn đã biết (chưa chạy end-to-end)

- **Chưa chạy thật** với OpenCode Go + Claude login + Docker trong môi trường soạn thay đổi này; chỉ test host với fake CLI. Trước khi dùng cho sprint thật: chạy một task nhỏ (`make wfcoc T=S9-xx`) và đọc log `wfcoc-*.log`.
- **Vòng tự sửa trong cùng một `phase.sh`:** `phase-wfcoc.sh` ghim `COOK3_MODEL`/`COOK2_OC_MODEL` theo router, nên các vòng `COOK2_AUTO_FIX` bên trong `phase.sh` **giữ nguyên** model đã chọn (kể cả Claude; không còn tự lên Opus giữa các vòng như `workflow-stable`). Opus áp dụng ở lần gọi kế tiếp khi `fix-rounds-<phase>` ≥ 2 (R3 **không** nâng Opus, theo chủ dự án). Ghi rõ để không hiểu nhầm.
- **Model điều phối** do `oc-backend.sh` lấy từ `models.json` (`model.py oc orchestrator` = DeepSeek Flash), **không** qua `router.py`; mục `orchestrate` trong `policy.json` chỉ là tham chiếu, runner không dùng. Khi DeepSeek hết hạn mức, runner xử lý như `workflow-stable-ocfull` (giữ provider/phiên, không tự đổi sang GLM cho phiên điều phối).
- **Phiên điều phối OpenCode không sandbox** (cần git/gh/docker) — cùng rủi ro đã chấp nhận ở `workflow-stable-ocfull`. Danh sách deny trong `opencode-orchestrator.json` chỉ chặn **sửa** file, không chặn ghi qua bash; giảm nhẹ: reviewer ghim vẫn Claude Opus độc lập, merge qua cùng cổng, `COOK2_FULL_OC=1` nên PR do phiên này merge gắn `owner-spot-check`.
- **Artifact brainstorm/plan** phải đi qua `.wfcoc/out-*` → thư mục task (OpenCode không ghi `.cook2` trong bubblewrap); dispatch chỉ chép `brainstorm.md`, `plan.md`, `prompt-*.md` (từ chối symlink, không đè file điều khiển). Leader phải đọc file đã chép, không tin log.
- **Prompt truyền qua argv** cho `claude -p`/`opencode.sh`; diff review rất lớn có thể vượt giới hạn đối số của hệ điều hành (nhất là macOS). Chia nhỏ hoặc dùng prompt file khi gặp.
- Đổi target về `workflow-stable`: `WFC_FLOW=0 make wf T=<target>` (xoá `flow`, `orchestrator`, `implementer`, `oc-model` do wfcoc đặt và ép Claude). `rm .cook2/<target>/flow` một mình **không đủ** vì còn marker OpenCode; `WFC_FLOW=0` không kèm `make wf` chỉ sạch cho lần chạy sau, phiên hiện tại vẫn mở OpenCode từ marker cũ.
- **Commit/merge wfcoc trước khi chạy trên worktree mới:** khi `origin/dev` chưa có `scripts/wfcoc`/`.claude/skills/wfcoc`, vòng copy của runner thêm chúng vào `.git/info/exclude` **dùng chung**, khiến file mới bị ignore trở lại. Landing wfcoc lên `origin/dev` (qua PR) thì vòng copy thấy đã có và không thêm exclude.

## 8. Một task một PR, mỗi phase một commit (17/12/2026; mặc định của `make wfcoc` từ 29/12/2026)

Mặc định của `make wfcoc`/`wfcoc-bg` (marker `.cook2/<target>/task-pr`, cùng công tắc với `make wf`; `TASK_PR=0` quay về mỗi phase một
PR; không cần Jev) và của target Jev `active`. Lane thừa hưởng từ leader. Task đã có nhánh hoặc PR theo phase
(`cook2/<task><phase>-…`, merged/open) không bị đổi giữa chừng; `gh` không trả lời được thì cũng giữ theo phase. Trial `TRIAL_GRANT` luôn theo phase.

**Bật cho sprint đang chạy** (leader mở từ trước khi có mặc định này): sau khi thay đổi lên `dev`, (1) cập nhật checkout đang chạy
runner tới `origin/dev` mới (lane lấy runner và phụ lục §J từ đó); (2) rồi tạo marker ở worktree leader:
`: > ../spamkt-cook2-s<N>/.cook2/S<N>/task-pr`. Lane spawn **sau đó** dùng một PR; leader không cần khởi động lại.
Đúng thứ tự: tạo marker khi checkout còn runner cũ thì lane mở lại của task đang dở cũng bị đổi.

Phase commit lên nhánh task `cook2/<task>`, một PR cho cả task, review một lần
(Sonnet trên diff gộp; reviewer Opus ghim chỉ đọc file vùng nhạy cảm), cổng task nhẹ chạy trên nhánh **trước khi merge**
(`task-gate.sh --pre-merge <task>`, 23/12/2026; cổng sau merge bỏ qua CI khi `dev` có đúng cây mã đã xanh); cổng đỏ/review không đạt sửa bằng commit mới trên cùng nhánh và chỉ
review phần delta. Không áp dụng trần 8 file/400 dòng (phase) và 15 file/600 dòng (PR); ngưỡng mềm 1500 dòng chỉ chia lượt review. Luật cụ thể:
`scripts/wfcoc/orchestrator-addendum.md` §J; helper và test: `scripts/wfcoc/jev/task-pr.sh`, `scripts/wfcoc/test_task_pr.sh`.
Chưa chạy thật: thử trên một task nhỏ trước khi dùng cho sprint.

Lane của sprint chạy bằng `make wfcoc-jev T=S25` kế thừa config Jev của sprint ngay khi runner lane khởi động (trước khi mở prompt
brainstorm/plan đầu tiên): `wfcoc_inherit_parent_jev_config` trong `scripts/cook2-lib.sh` chỉ copy khi lane chưa có config riêng
hoặc config do controller inherit, nên §J và Jev model selection áp dụng từ đầu cho mọi lane `S25-*`.

## 10. Jev brief v2 và giảm chi phí model Claude (19/12/2026)

- **Brainstorm:** low mặc định `claude/haiku`; medium/high dùng `claude/sonnet`; **không còn Opus trong brainstorm**
  (`routing.eligible` loại `claude_opus55`; Opus chỉ còn review ghim/R3 security và code từ vòng sửa thứ 2).
- **Brief v2:** `task-brief.json` có `schema_version:2` + `task_kind`, `work_nature`, `open_design_questions`,
  `settled_decisions`, `expected_files`, `pattern_refs`, `verification`, `risk_controls`, `acceptance`, `evidence` (engine
  validate bounded list/string; brief v1 vẫn tương thích). Leader cập nhật brief theo stage (trước brainstorm/sau brainstorm/sau plan)
  theo `orchestrator-addendum.md` mục 8.
- **Chọn model có chi phí:** mỗi profile Jev có `cost_tier`; Jev được dặn ưu tiên `go_flash`/`go_glm53` cho routine,
  `claude_haiku55` cho docs/test-only R0–R1, `claude_sonnet55` khi cần cross-file reasoning, `claude_opus55` chỉ cho
  novel/safety-critical. Chọn profile có `cost_tier` cao hơn baseline chỉ được chấp nhận khi confidence ≥
  `jev_upgrade_min_confidence` (0,65) và brief có `novel_design`/`safety_critical` hoặc còn câu hỏi thiết kế mở; nếu không
  Jev abstain và giữ baseline. `claude_haiku55` được bật trong `jev_profiles` (scope brainstorm/plan; code vẫn cấm) và là
  profile mặc định trong `jev-cli.py configure`.
