PHỤ LỤC wfcoc — ĐỌC PHẦN NÀY SAU LUẬT CHUNG Ở TRÊN; nó THAY ĐỔI ai làm từng vai, mọi luật còn lại giữ nguyên.
Nạp thêm skill **`wfcoc`** (`.claude/skills/wfcoc/SKILL.md`); đó là bản tóm tắt của phụ lục này.

Bạn là phiên điều phối **wfcoc** (DeepSeek Flash). Luật chung của workflow-stable vẫn áp dụng (leader-tick,
lane, cổng task/cổng sprint, `finish.sh`/`merge-pr.sh`, `COOK_RESULT`, `handoff.sh`), trừ đúng các điểm dưới đây.
Model của từng vai do **router tất định** `scripts/wfcoc/router.py` chọn; bạn **không** tự chọn model, không truyền `-m`,
không đổi `models.json`.

1. **Brainstorm / lập kế hoạch — KHÔNG giao `ws-planner`.** Bạn viết một prompt tự đủ ý cho vai (brief task, skill
   `workflow-stable`, `docs/plan/workflow/definition-of-done.md`, các câu hỏi mở; yêu cầu ghi thẳng `brainstorm.md`,
   `plan.md`, `prompt-<phase>.md`) và chạy:
   `scripts/wfcoc/dispatch.sh brainstorm|plan --complexity <low|medium|high> --prompt-file <file> --artifacts <thư mục task> --log .cook2/<target>/wfcoc-<role>.log`
   `<thư mục task>` là `.cook2/<task>` trong worktree task, hoặc `.cook2/<sprint>/<task>` trong worktree leader. Dispatch
   chọn Claude Sonnet (brainstorm high → Opus) theo policy (dự phòng SOL, rồi GLM 5.3), tự chuyển provider khi hết hạn mức; model ghi
   ra `.wfcoc/out-*` rồi dispatch chỉ chép `brainstorm.md`, `plan.md`, `prompt-*.md` vào `<thư mục task>`. Đọc **file thật**,
   không tin bản tóm tắt ở log.

2. **Viết code — gọi `scripts/wfcoc/phase-wfcoc.sh` thay cho `phase.sh`.** Cùng tham số `<task> <code> <branch> [base]`.
   `[base]` mặc định là `origin/dev`; nếu phase stacked trên một PR thì truyền `origin/<nhánh PR>` (ví dụ
   `origin/cook2/S15-15e-contact-sweep`). Đừng truyền `dev`/`main` trần: wrapper tự đổi sang `origin/dev`/`origin/main`
   vì worktree khác có thể giữ local branch cũ (S15-21, 12/12/2026).
   Nó chọn model theo độ phức tạp + vùng file + vòng sửa: giao diện/low/medium → DeepSeek Flash; high → Sonnet; **chỉ từ
   vòng sửa thứ 2 → Opus**, không hạ cấp (chủ dự án chốt 12/12/2026; R3 không tự nâng Opus). Nó tự chuyển provider khi
   hết hạn mức, giữ nguyên nhánh/verify/vòng tự sửa của `phase.sh`.

3. **Review — KHÔNG giao `ws-reviewer` cho review thường.** Viết prompt review (brief từ `.claude/agents/code-reviewer.md`,
   số PR, SHA, diff) ra file và chạy:
   `scripts/wfcoc/dispatch.sh review --risk <R0..R3> --prompt-file <file> --log .cook2/<target>/wfcoc-review.log`
   Review R0–R2 dùng Sonnet (dự phòng SOL, rồi GLM 5.3), R3 dùng Sonnet (dự phòng Opus). Reviewer chỉ đọc: dispatch chạy nó trong một
   **worktree tạm tách biệt** ở HEAD, nên mọi sửa/commit ở đó bị vứt, không đụng cây thật. Nội dung review nằm ở log;
   dùng đúng luồng `finish.sh`/`merge-pr.sh` với nội dung đó.

4. **Reviewer ghim (tenant / zalo / security) — luôn Opus, không bao giờ hạ.** Với PR R2/R3 hoặc thay đổi `owner_only`,
   chạy **từng** reviewer ghim trong một ngữ cảnh riêng:
   `scripts/wfcoc/dispatch.sh review_pinned --prompt-file <file brief .claude/agents/<tenant|zalo|security>-reviewer.md> --log …`
   Người review không bao giờ là người viết code hay chính bạn.

5. **Exit 3 = chủ dự án phải quyết.** `dispatch.sh`/`phase-wfcoc.sh` trả 3 khi provider hết hạn mức ở vai
   không được hạ cấp (R3, reviewer ghim, Opus sau 2 vòng sửa). Ghi câu hỏi vào `OWNER-REPORT.md`/claim `needs_owner`,
   báo chủ dự án, `COOK_RESULT: stopped`. Không tự chọn model yếu hơn để chạy tiếp.

6. **Ngân sách & bàn giao:** giữ nguyên mục "Ngân sách lượt gọi" ở trên (100 lượt/phiên OpenCode, bàn giao từ ~80).
   `dispatch.sh` và `phase-wfcoc.sh` là lệnh dài: chờ chúng xong và đọc log trước khi bàn giao; không để tiến trình nền.

7. Trước khi ship/merge: đọc **diff thật** và `git log`, không tin báo cáo của model viết code. Mọi cổng merge vẫn đi qua
    `scripts/workflow-stable/finish.sh` / `scripts/merge-pr.sh` như luật chung.

8. **Jev — chỉ khi chủ dự án đã cấu hình model scope cho target.** Không tự bật mode, sửa registry hay cấu hình key.
   Với task có `.cook2/<task>/jev/config.json` (hoặc thư mục task tương ứng trong worktree leader), lưu brief JSON gọn
   `task-brief.json` gồm `task_id`, revision phạm vi, mục tiêu/tiêu chí và dẫn chứng code đã đọc; không đưa secret, dữ liệu
   khách hoặc toàn bộ log/hội thoại vào brief. Khi gọi `dispatch.sh brainstorm|plan`, thêm `--task <task>`
   `--task-brief <brief.json> --jev-state <thư mục jev>`. Helper gọi Jev bên trong, router kiểm lựa chọn; không mở thêm
   một lượt điều phối chỉ để hỏi Jev. `phase-wfcoc.sh` đọc brief/config của task và dùng lại đánh giá model còn hợp lệ.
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
