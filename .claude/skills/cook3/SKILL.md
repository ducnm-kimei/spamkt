---
name: cook3
description: Luồng tự động giống cook2 (sprint hoặc một task, chạy nền, cùng cổng merge, cổng task, cổng sprint) nhưng CLAUDE viết code thay Codex, không cần Codex, có chính sách model/effort/ngân sách để tiết kiệm token. Dùng khi user gõ /cook3 <sprint|task-id> [owner], `make cook3 T=<sprint|task-id>`, hoặc runner scripts/cook2-runner.sh gọi lại /cook3 với chữ "tiếp tục".
---

# Cook3: như cook2 nhưng Claude viết code

Lấy từ cook3 của workshopman-crm (11/11/2026), chỉnh cho spamkt.

Đối số: `<target> [auto|owner] [tiếp tục: …]`, ví dụ `S3`, `S3-07`, `S3 owner`. Khởi động bằng `make cook3 T=<target>` hoặc `make cook3-bg T=<target>`: cùng runner `scripts/cook2-runner.sh` với `COOK_FLOW=3`, cùng worktree `../spamkt-cook2-<target>`, khóa, `.cook2/<target>/`, Remote Control `cook2-<target>`, phiên giám sát `cook2-<target>-watch`. `make cook2-status`, `make cook2-stop` dùng chung.

**Làm đúng như skill `cook2`:** đọc `.claude/skills/cook2/SKILL.md` (phần lõi) và, trước mỗi bước, file `ref/` của bước đó theo bảng ở §6 của skill cook2 (tiếp tục phiên: chỉ đọc `.cook2/<target>/sprint-report.md`, §5), rồi làm từng bước, giữ mọi luật (state, phiên ngắn, brainstorm, kế hoạch, kiểm chứng §6.4, review §6.5, cổng merge, cổng task, cổng sprint, lệnh chủ dự án §7, "Không bao giờ" §8, số đo §9). **Chỉ các điểm dưới đây khác; mâu thuẫn thì mục dưới thắng.** Bất biến trong `CLAUDE.md` vẫn đứng trên cả hai skill.

## Khác với cook2

1. **Không dùng Codex.** `--check` của runner bỏ `codex` khi `COOK_FLOW=3`; §3 của cook2: không kiểm `codex --version`/`codex login status` (vẫn kiểm `gh auth status`, `docker info`). Mọi chỗ cook2 nói "Codex" đọc là "bên thực thi (Claude)". §6.3a (Codex hết limit) và lệnh `codex hết limit`/`dùng codex` không áp dụng.

2. **Luồng ghi theo target.** Runner ghi `3` vào `.cook2/<target>/flow`; chạy lại không kèm `COOK_FLOW` (ví dụ `make cook2-bg T=<target>` từ phiên watch) vẫn giữ cook3. Muốn quay về cook2 thì chủ dự án chạy `COOK_FLOW=2 make cook2-bg T=<target>`. Một target không trộn hai luồng; phiên cook3 **không sửa** file này.

3. **Bước 6.3 (thực thi từng phase).** Vẫn gọi đúng helper và khuôn của cook2 (chạy nền, `EXIT=`, `timeout 540` khi Bash không có chế độ nền):

   ```bash
   COOK3_RISK=<R0..R3> scripts/cook2-helpers/phase.sh <task> <phase> cook2/<phase>-<slug> [nhánh phase cha]
   ```

   `phase.sh` đọc `.cook2/<target>/flow` và thay `codex exec` bằng một tiến trình **`claude -p` riêng** (ngữ cảnh mới, không phải phiên điều phối, `--no-session-persistence`), rồi chạy `verify.sh` và vòng tự sửa như cook2 (tối đa 3 vòng tự động, dừng sớm khi không đổi gì).
   - **Model, effort, ngân sách, thời gian do cấu hình quyết, không tự chọn:** `scripts/cook3-helpers/models.json` (đọc bằng `model.py`). Đây là phần `implement` của cùng file chính sách với §1a của cook2. Mặc định: độ phức tạp thấp → `sonnet` effort `low` (tối đa 4 USD, 30 phút); vừa → `sonnet` `medium` (10 USD, 45 phút); cao → `opus` `high` (25 USD, 45 phút). Lên `opus` khi rủi ro phase là R3 hoặc từ vòng sửa thứ 2; từ vòng sửa 1 ngân sách giảm một nửa và effort tối đa `medium`. `--max-budget-usd` chặn phase vượt trần. Không dùng `fable`. Đổi chính sách thì sửa `models.json` (PR riêng, không trong phiên cook3); ép một lượt bằng `COOK3_MODEL` (sonnet|opus), `COOK3_EFFORT`, `COOK3_BUDGET_USD`, `COOK3_TIMEOUT`.
   - Độ phức tạp lấy từ `complexity` trong `state.json` (§6.1 của cook2), nên phải ghi trước khi chạy phase. Truyền `COOK3_RISK` theo rủi ro dự kiến của phase trong `plan.md` (vùng nhạy cảm `needs-owner` của cook2 §6.3 tính là R3). Vòng sửa do `phase.sh` tự đếm: số vòng trong `<W>/fix-rounds-<phase>` cộng vòng tự động.
   - Bên thực thi chỉ sửa cây làm việc: **không** commit, push, `gh`, merge, Docker hay `make` (máy host không có Node; `verify.sh` chạy migrate, gen, fmt, lint, test ngay sau đó và gửi lỗi lại). Đây là chỉ dẫn trong prompt, không phải rào chắn: hook `guard.py` vẫn áp dụng, còn bạn phải xem `git log` và diff thật trước khi tin worktree.
   - Tệp: prompt vẫn là `<W>/prompt-<phase>.md`; báo cáo nối vào `<W>/claude-<phase>.log` (thay `codex-<phase>.log`, kể cả trong khuôn chạy nền và dòng `EXIT=`); kết quả thô từng lượt `<W>/claude-<phase>-<n>.json` (token, chi phí). Mã thoát giữ nguyên cook2 (124 hết giờ, 3 hết vòng sửa, 4 vẫn đỏ).
   - **Vòng sửa** (sau kiểm chứng, review, `sửa #N`): như cook2, `COOK2_RESUME="<yêu cầu sửa theo systematic-debugging + log thật>" [COOK2_RESUME_KIND=continue|owner] COOK3_RISK=<R> scripts/cook2-helpers/phase.sh …`. Không có phiên để resume: mỗi vòng là một `claude -p` mới, được báo rằng cây làm việc đã có lần làm trước và đọc lại prompt phase khi cần, nên yêu cầu sửa phải **tự đủ ý** (chỗ sai, file, lệnh tái hiện).
   - Sau đó làm §6.4 trở đi như cook2: tự đọc diff (không tin báo cáo của bên thực thi), kiểm chứng phần còn thiếu, `ship.sh`. Tham số `"<token Codex>"` của `ship.sh` ghi dòng `in=… out=… cost_usd=…` của phase (mô tả PR tự ghi "cook3 · Claude viết code").

4. **Tên bước.** `codex_running` vẫn là tên bước trong `state.json` (runner đọc), hiểu là "bên thực thi đang chạy"; `codex_pid`/`codex_log` trỏ tới pid và `claude-<phase>.log`. Khôi phục như cook2 §5: log có `EXIT=` thì sang §6.4; pid còn sống thì chờ tiếp; không có thì xem nhánh, `git log`, `git status`, có thay đổi dở thì `COOK2_RESUME="continue from the current working tree" COOK2_RESUME_KIND=continue …phase.sh`.

5. **Độc lập khi review.** Reviewer luôn là agent con **khác** bên thực thi, ngữ cảnh mới, không thấy log hay hội thoại của bên thực thi. Model mọi agent (lập kế hoạch, review, đánh giá rủi ro, việc cơ học) theo **§1a của cook2** (cùng `models.json`, hook `guard.py` kiểm): thẻ vai trò trong mô tả và `model` đúng bảng. Phiên điều phối không tự duyệt code thay reviewer.

6. **Số đo** (`<W>/metrics.md`, §9 của cook2): dòng "Token Codex từng phase" thay bằng dòng `claude exec|resume|auto-fix …: model, budget, in=… cache_read=… out=… cost_usd=…` mà `phase.sh` tự ghi cho từng lượt. Báo cáo cuối cộng `cost_usd` theo phase và so với các task cùng cỡ chạy bằng cook2.

7. **Hạn mức.** Bên thực thi dùng chung hạn mức tài khoản Claude của phiên điều phối (`CLAUDE_CONFIG_DIR` của runner), nên chạm limit sớm hơn cook2. Lượt `claude -p` hỏng vì hết limit (đuôi `claude-<phase>.log` có `usage limit`, `hit your limit`, `rate limit`, `try again at …`) **không** tính vòng sửa: lưu state, `handoff.sh "hết limit"` và kết thúc lượt; runner chờ reset rồi mở phiên mới, phiên đó chạy lại phase với `COOK2_RESUME_KIND=continue`.
