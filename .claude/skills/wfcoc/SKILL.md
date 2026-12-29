---
name: wfcoc
description: Luồng wfcoc của spamkt - phiên điều phối chạy DeepSeek Flash (OpenCode) nhưng mỗi vai do router tất định scripts/wfcoc/router.py chọn model và backend, tự chuyển provider khi hết hạn mức. Brainstorm/lập kế hoạch/review dùng Claude Sonnet hoặc SOL, rồi GLM 5.3 (Opus cho brainstorm phức tạp, reviewer ghim); code dùng DeepSeek Flash cho giao diện và logic low/medium, Sonnet cho logic high, Opus chỉ từ vòng sửa thứ 2. Dùng khi user gõ /wfcoc <sprint|task-id>, `make wfcoc T=...`, hoặc runner scripts/cook2-runner.sh chạy với WFC_FLOW=1.
---

# wfcoc: điều phối rẻ, model theo vai

> **Jev foundation (off mặc định):** receipt/state/context và đánh giá model task đã có trong `scripts/wfcoc/jev/`.
> `make wfcoc-jev-test`, `wfcoc-jev-config`, `wfcoc-jev-status`; đọc `scripts/wfcoc/jev/README.md` và phụ lục mục 8.
> Có scope `model`/`code_model`, `planning_return`, `leader`, `phase`; runner chỉ takeover target
> đã register, `flow=wfcoc`, mode active và đúng scope. Vòng đời native SID và sửa plan nguyên tử
> đã nối; đọc README để biết ranh giới đã test thật/fixture. Không tự bật mode. Router giữ model bắt buộc.
> Full merge/task/sprint E2E chưa được chứng minh; quyền publish demo không cấp quyền merge.

wfcoc là biến thể của `workflow-stable`: **cùng** runner/leader/lane/cổng/merge, nhưng **khác ai làm vai nào và model nào**. Tài liệu chuẩn: `docs/plan/workflow/wfcoc.md`. Luật chung (bất biến, tenant-data, zalo-channel, definition-of-done, engineering-rules, `workflow-stable/SKILL.md`) vẫn thắng; skill này chỉ ghi phần khác.

> **Leader bằng Claude:** khi `opencode-go` hết quota, runner chuyển leader sang Claude ngay (không chờ) tới khi hold hết rồi quay lại OpenCode (`docs/plan/workflow/wfcoc.md` §5). Phiên Claude đó đọc `scripts/wfcoc/orchestrator-addendum.md` và điều phối như thường; ngân sách lượt OpenCode không áp dụng.

## Chạy

```
make wfcoc    T=S6|S6-11 [MERGE=owner] [TASK_PR=0]   # chạy foreground (make wfcoc-bg để tách terminal)
make wfcoc-status T=S6
make wfcoc-test                             # test router/dispatch/wrapper, host python3
```

- **Một task = một PR (mặc định, 29/12/2026):** như `make wf`, runner ghi `.cook2/<target>/task-pr` và phiên làm theo §J của phụ lục (`scripts/wfcoc/orchestrator-addendum.md`): nhánh `cook2/<task>`, mỗi phase một commit, một PR. `TASK_PR=0` quay về mỗi phase một PR. Lane thừa hưởng từ leader; task đã có nhánh/PR theo phase thì làm nốt theo phase; trial `TRIAL_GRANT` luôn theo phase. Không cần Jev.
- Maker ghi `.cook2/<target>/flow=wfcoc`; chạy lại không kèm biến vẫn là wfcoc. Trả target về workflow-stable: `WFC_FLOW=0 make wf T=<target>` (xoá `flow`, `orchestrator`, `implementer`, `oc-model` do wfcoc đặt rồi ép Claude). `rm .cook2/<target>/flow` một mình không đủ vì còn marker OpenCode.
- Runner dùng backend OpenCode cho **phiên điều phối** (DeepSeek Flash, lấy từ `models.json` qua `oc-backend.sh`; không qua `router.py` và không tự đổi model khi hết hạn mức) như `workflow-stable-ocfull`, nhưng không giao brainstorm/plan/review cho agent OpenCode: phiên điều phối gọi helper trong `scripts/wfcoc/`.
- Một target không chạy song song hai luồng khác nhau; khóa runner như cũ.

## Policy model (scripts/wfcoc/policy.json)

Router chọn **tất định** từ độ phức tạp, vùng file và vòng sửa; không để LLM tự chọn model.

| Vai | Mặc định | Dự phòng khi hết hạn mức |
| --- | --- | --- |
| Điều phối / leader | `opencode-go/deepseek-v4.1-flash` | Claude Sonnet (Flash và GLM chung quota `opencode-go`) |
| Brainstorm low/medium | `claude/sonnet` | `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` |
| Brainstorm high | `claude/opus` | `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` |
| Planning | `claude/sonnet` | `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` |
| Code UI (mọi độ phức tạp) | `opencode-go/deepseek-v4.1-flash` | `claude/sonnet` |
| Code logic low/medium | `opencode-go/deepseek-v4.1-flash` | `claude/sonnet` |
| Code logic high | `claude/sonnet` | `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` |
| Code từ vòng sửa thứ 2 | `claude/opus`, **không hạ** | — (owner quyết) |
| Review R0–R2 | `claude/sonnet` | `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` |
| Review R3 | `claude/sonnet` | `claude/opus`, rồi `openai/gpt-6.1-sol`, rồi `opencode-go/glm-5.3` |
| Reviewer ghim tenant/zalo/security | `claude/opus`, **không hạ** | — (owner quyết) |

- Vùng file: có bất kỳ đường dẫn logic (`apps/api/`, `apps/zalo-gateway/`, `db/migrations/`, `.sql`, …) → `logic` (an toàn, không hạ model); chỉ UI (`apps/web/`, `packages/ui/`, `.tsx`, `.css`, …) → `ui`; không rõ → `logic`. Khớp theo biên thư mục (`apps/web` không khớp `apps/webhook`).
- Code Opus **chỉ từ vòng sửa thứ 2** (`code_escalate_opus_from_fix_round: 2`); R3 **không** tự nâng Opus (chủ dự án chốt 12/12/2026, khác `models.json`, có chủ đích). `--risk` vẫn truyền nhưng không đổi model code.
- Ngân sách Claude theo độ phức tạp (low $4/30', medium $10/45', high $25/45'); vòng sửa giảm nửa ngân sách, effort tối đa `medium`. OpenCode tính theo gói OpenCode Go, không đặt USD.
- Plan low/medium với risk R0–R2 (`plan_low_effort_max_risk`) dùng effort `low` (ngân sách/thời gian giữ nguyên); R3 hoặc thiếu `--risk` giữ `medium`, high giữ `high`. Luôn truyền `--risk` khi gọi plan.
- Override của chủ dự án: `WFC_PROVIDER`, `WFC_MODEL`, `WFC_EFFORT`, `WFC_BUDGET_USD`, `WFC_TIMEOUT` (ghim một lượt, bỏ dự phòng). Không dùng `fable`.

## Helper

- `scripts/wfcoc/router.py` — `resolve`/`order`/`area`, nguồn duy nhất của quyết định model. Sai input → exit 2, không âm thầm chọn model khác.
- `scripts/wfcoc/dispatch.sh <role> --prompt-file F [--log F] [--complexity …] [--risk …] [--area …] [--fix-round …] [--artifacts DIR]` — chạy một vai bằng `claude -p` hoặc `opencode.sh exec`; hết hạn mức thì sang ứng viên kế tiếp, trừ vai `never_downgrade` (exit 3 → hỏi chủ dự án). Chỉ quota/429 mới fallback; lỗi khác trả nguyên mã. `--artifacts DIR`: OpenCode không ghi được `.cook2` trong sandbox, nên model ghi ra `.wfcoc/out-*` rồi dispatch chỉ chép `brainstorm.md`, `plan.md`, `prompt-*.md` (từ chối symlink/không đè control file). Review chạy trong **worktree tạm tách biệt** ở HEAD: sửa/commit ở đó bị vứt, không đụng cây thật.
- `scripts/wfcoc/phase-wfcoc.sh <task> <code> <branch> [base]` — chọn model code theo độ phức tạp + vùng + rủi ro + vòng sửa rồi gọi `workflow-stable/phase.sh` với env tương ứng; giữ nguyên nhánh/verify/vòng tự sửa. Base `dev`/`main` trần tự đổi thành `origin/dev`/`origin/main` (local ref có thể cũ ở worktree khác); nhánh PR `origin/cook2/...` giữ nguyên. `--plan` in thứ tự model, `--print-base` in base đã chuẩn hoá. Fallback thì tiếp tục trên cây hiện tại (`COOK2_RESUME_KIND=continue`), không làm lại từ đầu.
- Phiên điều phối đọc `scripts/wfcoc/orchestrator-addendum.md` (runner tự ghép sau `opencode-orchestrator.md`): brainstorm/plan/review gọi `dispatch.sh`, code gọi `phase-wfcoc.sh`, reviewer ghim vẫn Opus và ngữ cảnh riêng.
- **Review không trùng (tối ưu token, 15/12/2026):** mỗi vòng chọn MỘT reviewer chính theo vùng (`zalo-reviewer` cho zalo, `tenant-reviewer` cho DB/API/RLS/auth, generic cho còn lại; khác `dispatch.sh review` không chạy song song với reviewer ghim vùng, trừ target §J (§J.4)) + `security-reviewer` khi cần cổng `--auto R3`. Vòng sửa chỉ review `git diff <reviewed_sha>..HEAD` và gọi lại reviewer đã nêu lỗi; bỏ reviewer vùng không liên quan nếu báo cáo trước sạch.
- **Prompt gọn (P0, 19/12/2026):** brainstorm ghi ≤ 15 KB kèm `file:dòng`; plan đọc `docs/plan/workflow/planner-digest.md` (không đọc toàn bộ `CLAUDE.md`/`definition-of-done.md`/`agent-workflow.md`), chỉ xác minh fact thiếu bằng đọc đúng dòng (≤ 30–40 lượt tool), `prompt-<phase>.md` ≤ 9 KB. Ở target §J, reviewer ghim vùng (tenant/zalo) chỉ nhận `task-pr.sh sensitive-diff origin/dev` + 5–10 dòng tóm tắt (ngoài §J vẫn nhận toàn bộ diff PR); `security-reviewer` cổng R3 luôn nhận toàn bộ diff `origin/dev...<SHA>`; cả hai đọc `docs/plan/workflow/reviewer-digest.md`. Ở §J, `sensitive` rỗng và mức < R3 thì bỏ reviewer ghim vùng.
- **Jev key:** `dispatch.sh`/`phase-wfcoc.sh` tự truyền `TYPESAFE_API_KEY_FILE` (mặc định `~/.config/spamkt/jev.env`) cho `jev-cli.py resolve`, không export cho tiến trình model.
- **Lane kế thừa Jev của sprint:** lane của sprint chạy `make wfcoc-jev T=S25` tự nhận config Jev active của sprint ngay khi runner lane khởi động (trước prompt brainstorm/plan đầu tiên), nếu lane chưa có config riêng; nhờ vậy Jev model selection áp dụng từ đầu.
- **Jev brief v2 & giảm chi phí Claude (19/12/2026):** `task-brief.json` schema v2 có `task_kind`, `work_nature`, `open_design_questions`, `settled_decisions`, `pattern_refs`, `verification`, `risk_controls`… (xem `orchestrator-addendum.md` mục 8). Brainstorm low mặc định **Haiku**; medium/high dùng **Sonnet**, Opus bị loại khỏi danh sách ứng viên brainstorm. Jev thấy `cost_tier` của profile; chỉ được chọn profile đắt hơn baseline khi confidence ≥ 0,65 và brief có `novel_design`/`safety_critical` hoặc còn câu hỏi thiết kế mở. Config Jev mới mặc định gồm `claude_haiku55` (`jev-cli.py configure`).

**Chi phí (bài học S25, 19/12/2026):** prompt plan yêu cầu số phase tối thiểu đủ đơn vị commit/review (task lớn thường 3–5 phase khi luồng cho phép, ngoài §J vẫn giữ trần file/dòng mỗi phase), prompt phase liệt kê test chạy được trên host cho fixture/seed/route map để bắt đỏ sớm; trước khi mở dồn lane code nặng kiểm hold `opencode-go` (`scripts/workflow-stable/opencode.sh --check`, đọc dòng `held`) để tránh fallback Claude ngoài ý muốn — chi tiết trong `scripts/wfcoc/orchestrator-addendum.md`. Không đổi model, reviewer ghim hay cổng.

## Không đổi

Leader/lane, `leader-tick.sh`, `cook2-lanes.sh`, cổng task/cổng sprint, `finish.sh`/`merge-pr.sh`, `COOK_RESULT`, handoff, ngân sách 100 lượt OpenCode: y như `workflow-stable`. Mọi merge vẫn qua cổng script; chỉ chủ dự án merge `dev` → `main`.

## Kiểm chứng

`make wfcoc-test` (router 27 test, dispatch 11 test fake CLI, wrapper 9 test). Thêm vào `make hooks-test`. Chưa chạy end-to-end thật (cần OpenCode Go + Claude login + Docker): xem mục "Giới hạn" trong `docs/plan/workflow/wfcoc.md`.
