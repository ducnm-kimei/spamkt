PHỤ LỤC wfcoc — ĐỌC PHẦN NÀY SAU LUẬT CHUNG Ở TRÊN; nó THAY ĐỔI ai làm từng vai, mọi luật còn lại giữ nguyên.
Nạp thêm skill **`wfcoc`** (`.claude/skills/wfcoc/SKILL.md`); đó là bản tóm tắt của phụ lục này.

Bạn là phiên điều phối **wfcoc** (DeepSeek Flash). Luật chung của workflow-stable vẫn áp dụng (leader-tick,
lane, cổng task/cổng sprint, `finish.sh`/`merge-pr.sh`, `COOK_RESULT`, `handoff.sh`), trừ đúng các điểm dưới đây.
Model của từng vai do **router tất định** `scripts/wfcoc/router.py` chọn; bạn **không** tự chọn model, không truyền `-m`,
không đổi `models.json`.

1. **Brainstorm / lập kế hoạch — KHÔNG giao `ws-planner`.** Bạn viết một prompt tự đủ ý cho vai và chạy:
   `scripts/wfcoc/dispatch.sh brainstorm|plan --complexity <low|medium|high> --risk <R0..R3> --prompt-file <file> --artifacts <thư mục task> --log .cook2/<target>/wfcoc-<role>.log`
   `<thư mục task>` là `.cook2/<task>` trong worktree task, hoặc `.cook2/<sprint>/<task>` trong worktree leader. Dispatch
   chọn Claude theo policy (19/12/2026): brainstorm low → **Haiku**, brainstorm medium/high → **Sonnet** (brainstorm **không bao giờ**
   dùng Opus), plan → Sonnet; dự phòng SOL/GLM/Flash như policy, tự chuyển provider khi hết hạn mức; model ghi
   ra `.wfcoc/out-*` rồi dispatch chỉ chép `brainstorm.md`, `plan.md`, `prompt-*.md` vào `<thư mục task>`. Đọc **file thật**,
   không tin bản tóm tắt ở log. Luôn truyền `--risk` để router áp effort: plan low/medium + R0–R2 dùng effort `low`; R3 hoặc
   thiếu risk giữ `medium` (high giữ `high`).
   - **Prompt brainstorm gọn:** brief task + skill vùng chạm + câu hỏi mở; yêu cầu ghi `brainstorm.md` **≤ 15 KB**, dẫn chứng
     `file:dòng` cho mọi fact code, 2–3 hướng và chọn một. Không bảo đọc toàn bộ `CLAUDE.md`/`definition-of-done.md`/
     `agent-workflow.md`/`engineering-rules.md`; chỉ đọc skill vùng chạm khi task chạm vùng đó.
   - **Target §J:** prompt plan ghi rõ "target §J: một task một PR, mỗi phase một commit trên `cook2/<task>`, không trần file/dòng, không stack".
   - **Prompt plan gọn:** brief + `brainstorm.md` + `docs/plan/workflow/planner-digest.md` + skill vùng chạm; **không** bảo planner
     đọc toàn bộ `CLAUDE.md` (Claude Code tự nạp), `definition-of-done.md`, `agent-workflow.md`, `engineering-rules.md`,
     `ref/6.1-6.2-plan.md`. Yêu cầu chỉ xác minh fact chưa có `file:dòng` trong brainstorm bằng `grep -n`/`sed -n` đúng dòng
     (mục tiêu **≤ 30–40 lượt tool**), `plan.md` < 12 KB, mỗi `prompt-<phase>.md` ≤ 9 KB.
   - **Chia phase tối thiểu + test đích danh (bài học S25, 19/12/2026):** yêu cầu planner gom số phase tối thiểu đủ đơn vị
     commit/review (task lớn thường 3–5 phase khi luồng cho phép; ngoài §J vẫn giữ trần file/dòng mỗi phase; đừng chia 8–9
     phase chỉ vì nhiều màn/chức năng — mỗi phase thêm một prompt dài và một lượt đọc lại làm plan đội giá). Với phase chạm fixture/seed/route map/migration, prompt phase liệt kê test chạy
     được trên host (`npx vitest run <file> ...`) để bắt đỏ sớm trước khi mở PR; cổng task nặng vẫn giữ nguyên.

2. **Viết code — gọi `scripts/wfcoc/phase-wfcoc.sh` thay cho `phase.sh`.** Cùng tham số `<task> <code> <branch> [base]`.
   `[base]` mặc định là `origin/dev`; nếu phase stacked trên một PR thì truyền `origin/<nhánh PR>` (ví dụ
   `origin/cook2/S15-15e-contact-sweep`). Đừng truyền `dev`/`main` trần: wrapper tự đổi sang `origin/dev`/`origin/main`
   vì worktree khác có thể giữ local branch cũ (S15-21, 12/12/2026).
   Nó chọn model theo độ phức tạp + vùng file + vòng sửa: giao diện/low/medium → DeepSeek Flash; high → Sonnet; **chỉ từ
   vòng sửa thứ 2 → Opus**, không hạ cấp (chủ dự án chốt 12/12/2026; R3 không tự nâng Opus). Nó tự chuyển provider khi
   hết hạn mức, giữ nguyên nhánh/verify/vòng tự sửa của `phase.sh`.
   Trước khi mở dồn nhiều lane code nặng, kiểm provider rẻ có đang bị giữ quota không (`scripts/workflow-stable/opencode.sh --check`,
   đọc dòng `held`, hoặc file trong `~/.cache/workflow-stable/oc-hold/`); nếu `opencode-go` đang bị giữ, ghi sự kiện tiến độ để chủ dự án biết
   sẽ có fallback Claude theo policy, không tự đổi model và không vượt quyền.

3. **Review — chọn MỘT reviewer chính theo vùng, không chạy trùng.** Viết prompt review (brief từ
   `.claude/agents/code-reviewer.md`, số PR, SHA, diff) ra file và chạy:
   `scripts/wfcoc/dispatch.sh review --risk <R0..R3> --prompt-file <file> --log .cook2/<target>/wfcoc-review.log`
   Review R0–R2 dùng Sonnet (dự phòng SOL, rồi GLM 5.3), R3 dùng Sonnet (dự phòng Opus). Reviewer chỉ đọc: dispatch chạy nó trong một
   **worktree tạm tách biệt** ở HEAD, nên mọi sửa/commit ở đó bị vứt, không đụng cây thật. Nội dung review nằm ở log;
   dùng đúng luồng `finish.sh`/`merge-pr.sh` với nội dung đó.
   **Chọn reviewer chính theo vùng diff** (giống §6.5 `workflow-stable`): `apps/zalo-gateway/`, module chat/channel/campaign,
   hàng đợi gửi → dùng `zalo-reviewer` (mục 4); DB/migration/RLS/quyền/xác thực/API/realtime/push/dữ liệu nhạy cảm → dùng
   `tenant-reviewer` (mục 4); còn lại (web thuần, công cụ) → `dispatch.sh review` (generic). Khi reviewer chính là
   `tenant-reviewer`/`zalo-reviewer`, **không gọi thêm `dispatch.sh review` generic cho cùng PR/vòng** — báo cáo của
   reviewer ghim đó thay thế review high §6.5, tránh hai bộ nhận xét trùng nhau.
   Mọi prompt review lấy diff bằng `git diff --text --no-ext-diff --no-textconv ...` (hoặc `task-pr.sh sensitive-diff`/`delta`),
   không dùng `git diff` trần để `.gitattributes`/byte NUL không che nội dung.

3b. **Đánh giá rủi ro (`risk_assess`) và kiểm acceptance (`spec_review`) — qua `dispatch.sh`, không bao giờ qua agent `ws-reviewer`/`ws-reviewer-fast`.**
   Hai agent đó của `opencode-orchestrator.md` ghim cứng `opencode-go` và không có dự phòng: khi OpenCode Go hết quota, bước
   risk assessment R2 của S31-10 (PR #2690) kẹt `needs_owner` dù Sonnet/SOL còn dùng được (24/12/2026). Trong wfcoc, mọi vai review
   không ghim (review, risk, spec) chạy bằng
   `scripts/wfcoc/dispatch.sh review --risk <R0..R3> --prompt-file <file> --log .cook2/<target>/wfcoc-risk.log`
   (prompt theo `docs/plan/workflow/risk-assessment.schema.json` cho risk). Router tự sang ứng viên kế tiếp ngay khi gặp quota
   (Sonnet → SOL/Luna → GLM → ...), **không chờ, không hỏi chủ dự án, không ghi `needs_owner` chỉ vì một route hết quota**.
   Chỉ dừng khi `dispatch.sh` thoát 3 (vai ghim `never_downgrade`) hoặc 1 (mọi ứng viên đều hết quota).

4. **Reviewer ghim (tenant / zalo / security) — luôn Opus, không bao giờ hạ.** Mỗi vòng review tối đa **2 lượt** (target §J: thêm
   lượt review generic bắt buộc của §J.4):
   một reviewer chính theo vùng (mục 3: `tenant-reviewer`, `zalo-reviewer` hoặc generic) và `security-reviewer` khi PR
   sẽ merge `--auto R3`/có `needs-owner` (cổng merge cần comment `[security-review <sha7>]` + `Kết luận: sạch` đúng SHA
   đã review). Chạy từng reviewer ghim trong một ngữ cảnh riêng:
   `scripts/wfcoc/dispatch.sh review_pinned --prompt-file <file brief .claude/agents/<tenant|zalo|security>-reviewer.md> --log …`
   Người review không bao giờ là người viết code hay chính bạn.
   - **Ngữ cảnh reviewer ghim gọn (chỉ target §J, tối ưu token):** với reviewer chính ghim vùng (`tenant-reviewer`/`zalo-reviewer`),
     prompt gồm định dạng báo cáo, danh sách file từ `scripts/wfcoc/jev/task-pr.sh sensitive origin/dev`, **diff đúng các file đó**
     trên SHA được giao (`task-pr.sh sensitive-diff` — có `--text --no-ext-diff --no-textconv`, không dùng `git diff` trần — hoặc
     `git diff --text --no-ext-diff --no-textconv origin/dev...<SHA> -- <file>`) và **5–10 dòng tóm tắt** các file
     còn lại; không gửi toàn bộ diff PR, `plan.md`, log hay `.cook2/`. Ngoài §J (luồng một phase một PR ở mục 3–4), reviewer chính
     ghim vùng vẫn nhận **toàn bộ diff PR** như cũ để không file nào ngoài vùng sensitive bị bỏ sót. `security-reviewer` của cổng R3
     luôn nhận **toàn bộ diff** bằng `git diff --text --no-ext-diff --no-textconv origin/dev...<SHA>` (kể cả ở §J) để không bỏ sót
     file gây R3 và không bị `.gitattributes`/nhị phân che. Tất cả vẫn không đọc `plan.md`/log/
     `.cook2/` và dùng `docs/plan/workflow/reviewer-digest.md` thay cho đọc lại cả `CLAUDE.md`/skill; chỉ mở thêm đúng mục Gotchas khi cần.
   - **Không gọi reviewer ghim vùng khi không có file nhạy cảm (chỉ §J):** `task-pr.sh sensitive` đã bao mọi vùng code API/worker/Zalo/
     packages, test API/cổng, file cổng/config (eslint, vitest, tsconfig, test/, .gitattributes), scripts, deploy/CI/env/compose/package
     và SQL (trừ artifact sinh `apps/api/openapi.json`); nếu danh sách
     rỗng và mức merge < R3 thì chỉ dùng reviewer chính Sonnet trên toàn bộ diff. Với `--auto R3` vẫn phải có `security-reviewer`
     trên SHA cuối với toàn bộ diff, giữ dòng `[security-review <sha7>]` và `Kết luận: sạch`.
   - **Vòng sửa lại chỉ review delta:** prompt gồm `task-pr.sh delta <reviewed_sha>` hoặc
     `git diff --text --no-ext-diff --no-textconv --no-renames <reviewed_sha>..HEAD` (phần đã sửa) kèm báo cáo trước, không bắt
     model đọc lại toàn bộ PR. Gọi lại reviewer đã nêu phát hiện cần sửa; `security-reviewer` vẫn phải chạy lại trên SHA mới
     nếu PR merge `--auto R3`; bỏ qua reviewer vùng không liên quan khi delta không chạm vùng đó và báo cáo trước sạch.
     Cập nhật `reviewed_sha` sau mỗi vòng.

5. **Exit 3 = chủ dự án phải quyết.** `dispatch.sh`/`phase-wfcoc.sh` trả 3 khi provider hết hạn mức ở vai
   không được hạ cấp (reviewer ghim, Opus sau 2 vòng sửa). Ghi câu hỏi vào `OWNER-REPORT.md`/claim `needs_owner`,
   báo chủ dự án, `COOK_RESULT: stopped`. Không tự chọn model yếu hơn để chạy tiếp.

6. **Ngân sách & bàn giao:** giữ nguyên mục "Ngân sách lượt gọi" ở trên (100 lượt/phiên OpenCode, bàn giao từ ~80).
   `dispatch.sh` và `phase-wfcoc.sh` là lệnh dài: chờ chúng xong và đọc log trước khi bàn giao; không để tiến trình nền.

7. Trước khi ship/merge: đọc **diff thật** và `git log`, không tin báo cáo của model viết code. Mọi cổng merge vẫn đi qua
    `scripts/workflow-stable/finish.sh` / `scripts/merge-pr.sh` như luật chung.

8. **Jev — chỉ khi chủ dự án đã cấu hình model scope cho target.** Không tự bật mode, sửa registry hay cấu hình key.
   Với task có `.cook2/<task>/jev/config.json` (hoặc thư mục task tương ứng trong worktree leader), lưu brief JSON gọn
   `task-brief.json` theo **schema v2** (19/12/2026): `schema_version: 2`, `task_id`, `scope_revision`, `stage`,
   `goal`, `task_kind` (docs|test_fix|ui_text|ui_feature|api_crud|db_migration|algorithm|security_sensitive|other),
   `work_nature` (routine|narrow_fix|feature|novel_design|safety_critical|other), `risk`, `complexity`, `area`,
   `open_design_questions`, `settled_decisions`, `expected_files`, `pattern_refs` (`file:dòng`), `verification`,
   `risk_controls`, `acceptance`, `evidence` (các list chuỗi có giới hạn, ≤64 mục). Trước brainstorm ghi `task_kind`/
   `work_nature` thật + `pattern_refs`; sau brainstorm cập nhật `settled_decisions`/`open_design_questions`; sau plan thêm
   `plan_ref`/phase + `verification`; tăng `scope_revision` khi scope đổi thật. Không đưa secret, dữ liệu khách hoặc toàn bộ
   log/hội thoại vào brief. Khi gọi `dispatch.sh brainstorm|plan`, thêm `--task <task>`
   `--task-brief <brief.json> --jev-state <thư mục jev>`. Helper gọi Jev bên trong, router kiểm lựa chọn; không mở thêm
   một lượt điều phối chỉ để hỏi Jev. Jev thấy `cost_tier` từng profile; chọn profile đắt hơn baseline chỉ được chấp nhận
   khi confidence ≥ `jev_upgrade_min_confidence` (0,65) **và** brief có `work_nature` `novel_design`/`safety_critical`
   hoặc `open_design_questions > 0`; nếu không sẽ abstain và giữ baseline. `phase-wfcoc.sh` đọc brief/config của task và
   dùng lại đánh giá model còn hợp lệ.
   Mặc định `off`; `shadow` không đổi model thực thi. Với target đã register, `flow=wfcoc`, mode active và đúng scope,
   runner nhận callback trước lượt LLM: `planning_return` cho batch brainstorm/plan/check; `leader` chọn task đã được
   phê duyệt; `phase` tiếp tục worker/review không wake coordinator thường xuyên. Leader luôn commission trước; batch
   plan-ready vẫn cần lượt leader authorize hash theo quy trình hiện hữu. Khi được gọi vì case, chỉ xử lý case đó và
   dùng `jev-cli.py case ...` hoặc `patch --candidate ... --revision N`; không viết controller state trực tiếp.
   `active_plan.plan`/manifest trong một revision là nguồn chuẩn; projection legacy có thể cũ. Giữ explicit SID, park
   sau directive, dispose khi task hoàn tất; không handoff ở ranh giới phase thường và không giả lane đỗ bằng
   `COOK_RESULT: stopped`. Target chưa bật vẫn giữ luật cũ. Chi tiết: `scripts/wfcoc/jev/README.md`.
   **Sprint có Jev bật (`make wfcoc-jev-default` hoặc config của sprint):** leader không tự làm task; giao Jev bằng
   `scripts/wfcoc/jev-commission.py commission --target <S> [--tasks ...] --footprint <task>=<paths/,...>` (brief, rủi ro,
   độ phức tạp, phụ thuộc lấy từ `docs/plan/tasks/<S>.md`), tới lượt plan-ready thì đọc plan Jev soạn và
   `jev-commission.py authorize --target <S>`. Runner nhắc đúng lúc (`jev_leader_hint`). Jev escalate thì task trả về
   luồng thường kèm `.cook2/<task>/handoff-notes.md`; commission một phần thì cổng sprint bị giữ.


### Hết quota và bảng chọn model

Khi route theo policy đều hết quota, Jev mở rộng danh sách bằng `quota_rescue_profiles` trong
`scripts/wfcoc/policy.json`, tính đề xuất rồi yêu cầu công cụ `question` trong **session OpenCode leader
đã lưu**. Task được sprint giao sẽ hỏi leader của sprint qua `parent_origin`, không tạo leader mới.
Runner giữ quyền điều phối trong lúc chờ chọn. Chỉ kết quả `metadata.answers` của đúng công cụ,
đúng lượt và đúng form mới được dùng để chọn model; nội dung chat không phải lựa chọn.

Chọn một option xong, Jev kiểm lại policy/quota và đưa đúng job bị hết quota về `pending`; tick kế tiếp
chạy job đó với model đã chọn, giữ kế hoạch đã duyệt. Model dự phòng không được Jev tự chọn trong
đường định tuyến thường. Form luôn có lựa chọn `WAIT` để chờ quota reset và giữ nguyên công việc.
Lượt mở form dùng agent chỉ đọc của OpenCode, giữ nguyên quyền công cụ của session leader.

Server OpenCode mặc định là `http://127.0.0.1:4096`; có thể đặt `COOK2_OC_SERVER_URL` bằng URL loopback.
Server phải nhìn thấy cùng session và worktree với leader. Có mật khẩu thì dùng
`OPENCODE_SERVER_PASSWORD` và `OPENCODE_SERVER_USERNAME`. Lỗi server, form bị đóng, model mở form hết
quota hoặc không có model nào khả dụng đều được báo qua `jev-attention.md`; case được giữ lại,
không tự mở session mới và không tự diễn giải chat để chạy tiếp.

Kiểm chứng riêng form bằng OpenCode đã cài: `python3 scripts/wfcoc/test_quota_native.py`.
Lệnh dựng server và model giả cục bộ, dùng thư mục dữ liệu riêng, không gọi model trả phí và không
đụng runner S11. Xem payload form để chẩn đoán bằng `jev-cli.py recommend-models --question`;
in payload riêng không làm form xuất hiện.

## §J. Một task = một PR, mỗi phase = một commit (mặc định của `make wfcoc`, và target Jev `active`)

Áp dụng **chỉ khi** `.cook2/<target>/task-pr` tồn tại (**target §J**; runner tạo khi chạy `make wfcoc`/`wfcoc-bg`, chủ dự án chốt
29/12/2026; `TASK_PR=0` xóa; lane thừa hưởng từ leader; **không cần Jev**), hoặc `.cook2/<target>/jev/config.json` có
`mode` = `active` (`make wfcoc-jev`, 17/12/2026; `TASK_PR=0` không tắt). Task đã có nhánh/PR theo phase thì runner không tạo marker:
task đó làm nốt theo phase. Mọi target khác giữ "mỗi phase một PR" của workflow-stable. Với target §J, §J **thay** các điểm sau của luật chung:
bỏ trần 8 file/400 dòng mỗi phase và 15 file/600 dòng mỗi PR; không tách PR nối tiếp (stacked); không mở PR cho từng phase.
Helper duy nhất: `scripts/wfcoc/jev/task-pr.sh` (không sửa `phase.sh`, `finish.sh`, `merge-pr.sh`).

1. **Một nhánh cho cả task:** `BR=$(scripts/wfcoc/jev/task-pr.sh branch <task>)` (= `cook2/<task>`). Mọi phase gọi
   `scripts/wfcoc/phase-wfcoc.sh <task> <code> $BR origin/dev`; `phase.sh` tái dùng nhánh có sẵn và không reset.
2. **Phase xanh thì commit, không PR:** khi `phase-wfcoc.sh` thoát 0 (verify nhẹ xanh), chạy
   `scripts/wfcoc/jev/task-pr.sh commit <task> <code> "<tiêu đề tiếng Anh>"`. Script từ chối nếu đổi file quy trình/cổng/hook.
   Vòng sửa của phase (verify đỏ) làm trước khi commit; không gọi Jev hay review giữa các phase.
3. **Hết phase cuối thì mở một PR:** `scripts/wfcoc/jev/task-pr.sh open <task> "<tiêu đề PR>"`,
   `scripts/cook2-progress.sh pr <target> <PR> opened`, rồi `task-pr.sh size origin/dev`. `open` tự gắn `cook2-trial`,
   `risk:R<n>` và `needs-owner` (R3 hoặc không chấm được). Diff chạm **vùng nhạy cảm** của `ref/6.3-execute.md` (migration/RLS, đăng
   nhập, RBAC, mã hóa, Zalo/hàng đợi gửi, audit, da/sức khỏe/SĐT) mà chưa có nhãn thì bạn gắn: `gh api "repos/{owner}/{repo}/issues/<PR>/labels" -f "labels[]=needs-owner"` (không dùng `gh pr edit`: luôn lỗi với gh trên máy).
   Chạy một task (không phải lane): commit phase đầu gồm dòng task của
   `docs/plan/tasks/<sprint>.md` sang `in_progress`; **luồng phụ không sửa** bảng task (SKILL §3). Sau mỗi commit phase
   lưu `state.json` `step=planned` cho phase kế và xoay phiên như sau `merged`.
4. **Review một lần cho cả task, theo mức:**
   - **Luôn chạy, thay luật "không gọi generic song song reviewer ghim" ở mục 3–4** (reviewer ghim chỉ thấy file nhạy cảm, nên
     review này là nơi duy nhất đọc phần còn lại): `dispatch.sh review` (Sonnet) trên diff gộp `git diff --text --no-ext-diff --no-textconv origin/dev...HEAD` + `plan.md` + tiêu chí nghiệm thu. `size` báo `passes`
     > 1 (ngưỡng mềm `WFC_JEV_REVIEW_CHUNK_LINES`, mặc định 1500 dòng) thì chạy nhiều lượt, mỗi lượt một nhóm commit phase; vẫn một PR.
   - Reviewer ghim vùng (tenant/zalo, Opus): chỉ nhận `task-pr.sh sensitive-diff origin/dev` (đúng danh sách `task-pr.sh sensitive`)
     trên SHA cuối kèm 5–10 dòng tóm tắt phần còn lại; không đọc cả task, `plan.md`, log hay `.cook2/`; dùng
     `docs/plan/workflow/reviewer-digest.md` thay vì đọc lại toàn bộ `CLAUDE.md`/skill (chỉ mở thêm đúng mục Gotchas khi cần).
     `security-reviewer` của cổng R3 nhận **toàn bộ diff** bằng `git diff --text --no-ext-diff --no-textconv origin/dev...<SHA>`
     trên SHA cuối. `sensitive` rỗng và mức < R3 thì bỏ
     reviewer ghim vùng; R3 vẫn cần security-reviewer. Mức merge = mức cao nhất của các phase.
5. **Cổng task chạy TRƯỚC khi merge** (chủ dự án chốt 23/12/2026): sau khi review đạt và nhánh task đã push, chạy
   `scripts/workflow-stable/task-gate.sh --pre-merge <task>` (cổng task nhẹ trên head của `cook2/<task>`; không đánh dấu done
   hay đỏ). Chỉ merge khi nó thoát 0. Thoát 2 = chưa chạy được, chạy lại.
6. **Cổng đỏ hoặc review không đạt:** sửa bằng **commit mới trên cùng nhánh** (`phase-wfcoc.sh` với `COOK2_RESUME`, rồi
   `task-pr.sh commit <task> <code>f<n> "fix: ..."`), push bằng `task-pr.sh open` (dùng lại PR), review lại **chỉ**
   `task-pr.sh delta <reviewed_sha>`, chạy lại cổng ở mục 5 trên SHA mới. Không mở PR mới. Merge qua `finish.sh` như cũ với
   `COOK2_REVIEWED` = SHA đã review (squash: một commit trên `dev`).
7. **Sau khi PR merge**, chạy `task-gate.sh <task>` để đánh dấu done (từ 23/12/2026: nếu `dev` có đúng cây mã đã xanh ở cổng trước merge, **hoặc** các file của task trên `dev` giống hệt bản đã test dù PR khác đã chen vào, thì cổng **bỏ qua CI** và chỉ đánh dấu done; PR khác chạm chính file của task thì chạy lại CI; tương tác giữa các sprint do cổng sprint bắt); xanh mới mở task kế. Nó đỏ (tương tác với thay đổi
   khác vừa vào `dev`) thì theo luật chung: PR sửa. Jev (nếu bật scope `phase`/`leader`) chọn hành động hợp lệ kế tiếp; không có thì làm theo luật.

