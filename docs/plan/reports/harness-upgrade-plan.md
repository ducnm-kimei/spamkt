# Kế hoạch nâng cấp harness cho luồng auto (cook2)

Trạng thái: **đã duyệt** (chủ dự án, 09/11/2026; quyết định ở §3) · Lập ngày 09/11/2026 · Nguồn: đối chiếu repo `shanraisshan/claude-code-best-practice` (bản 09/11/2026) với cấu hình hiện tại của spamkt.

## 0. Hiện trạng (đo trên 80 PR gần nhất vào `dev`, #472–#603)

- Luồng đang chạy là **`cook2`** (mọi PR gắn `cook2-trial`). `cook` bản 1 không còn PR nào từ S2-16; `cook2` đã chạy **mỗi phase một phiên** (`.claude/skills/cook2/SKILL.md:60`), nên vấn đề phình context của `cook` bản 1 không còn là điểm nghẽn.
- S3 chạy `auto` **kể cả `risk:R3` và `needs-owner`** theo ủy quyền 07/11/2026 (`docs/plan/tasks/S3.md`). Trong 80 PR có 18 PR R3, tất cả tự merge; thời gian từ lúc mở PR tới lúc merge của PR R3 phần lớn 15–40 phút (ngắn nhất 6 phút; dài nhất #531, khoảng 5,5 giờ). **Bước merge không còn chờ người**; thời gian nằm ở Codex viết code, `make test` đầy đủ (~15 phút cho phase chạm DB) và review.
- Chưa có: `.claude/settings.json` cấp dự án, hook, `.claude/agents/`, `paths:` trong frontmatter skill, mục Gotchas trong skill.
- Cổng merge hiện là **luật viết trong prompt + script** (`cook-merge-check.sh`). Script chặt, nhưng việc "luôn chạy script trước `gh pr merge`" vẫn chỉ là lời dặn trong SKILL.md.

## 1. Repo best-practice có nói về auto-merge cho task bảo mật không?

**Không.** Repo không có nội dung nào về tự merge PR bảo mật hay phân tầng rủi ro khi merge. Những phần liên quan gần nhất:

| Nội dung trong repo | Thực chất | Dùng được cho spamkt |
| --- | --- | --- |
| Auto mode (bộ phân loại tự duyệt lệnh an toàn) | Duyệt **lệnh tool**, không phải duyệt PR | Đã dùng (`defaultMode: auto` ở settings người dùng) |
| Hook `PermissionRequest` chuyển cho Opus quét và tự duyệt yêu cầu an toàn | Cũng là duyệt lệnh tool | Ít giá trị: phiên cook chạy `bypassPermissions` |
| `/code-review`, `/security-review`, Code Review GitHub App, ultrareview | Công cụ review | `/security-review` chưa dùng; đưa vào cổng R3 (P5) |
| "Give Claude a way to verify its work", Stop hook để kiểm chứng | Kiểm chứng trước khi xong | Đã có `verification-before-completion`; hook làm nó cứng hơn (P1) |
| PR nhỏ, squash merge | Kỷ luật PR | Đã có (≤ 8 file / ≤ 400 dòng) |
| Subagent chuyên trách + skill nạp sẵn, "test-time compute" | Review bằng context riêng | Dùng cho reviewer chuyên trách (P3) |

Kết luận: phần "auto merge PR bảo mật" spamkt **đã làm xa hơn** repo đó. Việc cần làm không phải là mở thêm quyền tự merge, mà là **biến cổng đang nằm trong lời dặn thành cổng máy ép** (hook), tăng chất lượng review cho R3, và đặt lại điểm duyệt của người ở `dev → main`. Như vậy chạy auto vừa nhanh vừa không phụ thuộc vào việc agent nhớ luật.

## 2. Các gói việc

Mỗi gói một PR vào `dev`. Mọi gói chạm `.claude/`, `scripts/`, `docs/plan/workflow/` nên là **R3**; đề xuất **chủ dự án merge các PR này** (agent không tự nới cổng của chính mình), dù S3 đang `auto`.

### P1. Hook ép cổng merge và bảo vệ vùng cấm (ưu tiên 1)

Tạo `.claude/settings.json` cấp dự án (commit) + `.claude/hooks/guard.py` (python3, đã có trên host vì runner dùng) + test.

Hook `PreToolUse` cho `Bash`, `Edit`, `Write`, chặn bằng mã thoát 2 kèm lý do:

1. **`gh pr merge <N>` chỉ chạy khi có biên nhận cổng**: `cook-merge-check.sh` (sửa nhỏ) ghi `.cook/gate/<PR>-<head_sha>.ok` khi in `OK`; hook đọc head hiện tại của PR (`gh pr view --json headRefOid`) và chặn nếu thiếu biên nhận đúng SHA hoặc biên nhận cũ hơn 30 phút. Đây là thay đổi quan trọng nhất cho auto-merge an toàn.
2. Chặn `git push` vào `main`, `git push --force`/`-f` (cho phép `--force-with-lease` trên nhánh task nếu cook2 cần; kiểm lại `ship.sh` trước).
3. Chặn `docker compose ... down -v` hay `-p spamkt` từ worktree (luật "không đụng project `spamkt`").
4. Chặn sửa `docs/brief/**`.
5. Chặn sửa file migration đã có trên `origin/dev` (đối chiếu `git cat-file -e origin/dev:<path>`), bắt thêm migration mới.
6. Chặn sửa cổng của chính luồng auto trong phiên cook: `scripts/cook-merge-check.sh`, `.github/scripts/pr_risk.py`, `.claude/settings.json`, `.claude/hooks/**`, trừ khi biến `COOK_ALLOW_GATE_EDIT=1` do chủ dự án đặt.

~~Hook `Stop` nhắc chạy local CI~~: bỏ (xem §3, ghi chú).

Thêm: `scripts/merge-pr.sh` (merge có cổng ngoài cook2), luật R3 cho `.claude/settings.json`, `.claude/hooks/`, `.claude/agents/` trong `pr_risk.py`.

Kiểm chứng: test cho `guard.py` (mỗi luật một ca chặn + một ca cho qua, input JSON giả lập payload hook); chạy thử một phase nhỏ R1 của cook2 ở worktree.
Rủi ro: hook lỗi có thể chặn nhầm cả luồng. Giảm thiểu: lỗi nội bộ của hook thì **cho qua và ghi log** (trừ luật 1), có `make hooks-test`.

### P2. Skill tự kích hoạt đúng chỗ + mục Gotchas (ưu tiên 2)

1. Thêm `paths:` vào frontmatter:
   - `zalo-channel`: `apps/zalo-gateway/**`, `apps/api/src/modules/{channel,chat,campaign}/**`
   - `db-migration`: `apps/api/db/migrations/**`, `apps/api/src/db/**`
   - `tenant-data`: `apps/api/src/**`, `apps/api/db/**`, `packages/shared/src/permissions/**`
   Kiểm cú pháp `paths` với bản Claude Code đang chạy trước khi merge (thử trong một phiên: sửa file khớp glob, xem skill có nạp không).
2. Mục **"Gotchas"** cho `tenant-data`, `zalo-channel`, `db-migration`, `cook2`: rút từ các phát hiện **nghiêm trọng đã xác nhận** trong review của PR #472–#603 (đọc `gh api` các luồng review đã resolve `Fixed in …`), gom theo loại, mỗi mục một dòng + PR dẫn chứng. Giới hạn ~15 mục mỗi skill.
3. Ghi vào `agent-workflow.md`: khi review bắt được lỗi lặp lại lần 2, thêm vào Gotchas trong cùng PR sửa.

Kiểm chứng: `wc -l` mỗi skill vẫn dưới ~120 dòng; một phiên thử sửa migration thấy `db-migration` được nạp.

### P3. Reviewer chuyên trách nạp sẵn skill (ưu tiên 3)

Tạo `.claude/agents/`:

| Agent | `skills:` nạp sẵn | Tools | Dùng khi |
| --- | --- | --- | --- |
| `tenant-reviewer` | `tenant-data`, `db-migration` | chỉ đọc + `Bash(gh *)`, `Bash(git *)` | PR R2/R3 chạm DB, RLS, quyền, API |
| `zalo-reviewer` | `zalo-channel` | như trên | PR chạm gateway, hàng đợi gửi, campaign |

Mỗi agent chạy skill `code-review` ở mức theo bảng §6.1 của cook2, chỉ nhận số PR (giữ nguyên nguyên tắc "không xem `plan.md` hay log Codex"). Sửa `cook2` §6.5 để chọn agent theo vùng chạm thay vì agent chung.

Kiểm chứng: chạy lại review trên 3 PR cũ có lỗi đã biết (chọn từ P2) và so sánh số lỗi bắt được với reviewer chung.

### P4. Context và tốc độ cho phiên dài (ưu tiên 4)

1. `cook2`: nhúng `` !`cat .cook2/<target>/state.json` `` vào đầu SKILL.md (nếu cú pháp `!command` nhận được tham số target; không thì để runner chèn vào prompt) để phiên mới khỏi tốn một lượt đọc state.
2. **Chạy song song review và local CI** cho phase R2/R3: hiện review và `make test` (~15 phút) có thể nối tiếp; cho chạy cùng lúc, merge khi cả hai xong. Đo trước/sau trên 5 phase.
3. Thêm mục ngắn "Quản lý context khi làm tay" vào `agent-workflow.md`: task mới = phiên mới; giữ dưới ~40% context; `/compact` kèm gợi ý giữ gì, bỏ gì; sửa trượt thì `/rewind` thay vì sửa chồng.
4. `cook` bản 1: hỏi chủ dự án (xem §3). Nếu còn dùng thì chuyển sang mỗi task một phiên như cook2; không thì ghi "ngừng dùng" trong `CLAUDE.md` để agent không nhầm luồng.

### P5. Chính sách auto-merge R3 chính thức thay cho ủy quyền theo sprint (ưu tiên 5, cần chủ dự án quyết)

Hiện auto R3 chỉ là ủy quyền ghi trong `S3.md`. Đề xuất đưa vào `agent-workflow.md` §6 thành luật cố định, áp cho mọi sprint ở chế độ `auto`:

**R3 tự merge vào `dev` khi đủ tất cả:**
- biên nhận cổng `cook-merge-check.sh --owner` đúng head (P1 ép bằng hook);
- `make test` đầy đủ (kể cả `test-sql`, catalog gate) xanh trên head;
- review `high` bằng reviewer chuyên trách (P3) **và** `/security-review` trên diff, không còn phát hiện nghiêm trọng;
- `make smoke-zalo` khi chạm đường nối Zalo;
- không còn mục "Cần chủ dự án quyết";
- mỗi PR có một dòng trong `OWNER-REPORT.md` (đã làm ở S3).

**Luôn chờ chủ dự án, kể cả ở `auto`:**
- PR sửa cổng hoặc quy tắc của luồng auto: `scripts/cook*`, `pr_risk.py`, `.claude/settings.json`, `.claude/hooks/`, `.claude/agents/`, `CLAUDE.md` (bất biến), `docs/plan/workflow/`;
- `deploy/`, `.env*`, `compose.yaml`;
- `apps/api/src/platform/crypto/` (KeyProvider, khóa) và lưu cookie Zalo (`apps/zalo-gateway/src/session/`);
- xóa test, `.skip`/`.only`, nới bất kỳ luật nào của `pr_risk.py`.

**Điểm duyệt của người dời sang `dev → main`:** mỗi lần chủ dự án merge `dev → main`, cook dựng sẵn bản tóm tắt các PR R3 đã tự merge kể từ lần trước (từ `OWNER-REPORT.md` + nhãn), xếp theo vùng nhạy cảm, để duyệt một lần theo lô thay vì từng PR. Thêm `make release-digest`.

**Giảm R3 giả:** đo trong 80 PR các PR R3 chỉ vì chạm `scripts/` hoặc `Makefile` cho công cụ dev (ví dụ #531, #551 `ui-shots`). Nếu đáng kể thì tách luật: `scripts/cook*` vẫn R3, `scripts/ui-shots/**`, `scripts/smoke-*` xuống R2. Thay đổi này tự nó là R3, chủ dự án duyệt.

## 3. Quyết định của chủ dự án (09/11/2026)

1. PR P1–P5 **tự merge** qua cổng (`scripts/merge-pr.sh … --owner`, chủ dự án đã duyệt trong phiên), không chờ từng PR. Sau khi P5 vào `dev`, các sửa đổi cổng về sau theo luật "luôn chờ chủ dự án" của P5.
2. **Chấp nhận P5**: auto-merge R3 thành luật cố định, chủ dự án duyệt theo lô khi merge `dev → main`.
3. **Chỉ dùng `cook2`.** `cook` bản 1 ghi là ngừng dùng (P4), không chuyển sang mỗi task một phiên.
4. Force push: `ship.sh` không bao giờ force (`git push` thường, "never forced"), nên hook chặn mọi kiểu force push, kể cả `--force-with-lease`.

Ghi chú khi làm P1: bỏ hook `Stop` nhắc chạy local CI. Phiên cook2 chủ động dừng giữa phase (chờ Codex chạy tách, `handoff.sh`); hook `Stop` chặn dừng sẽ làm sai luồng runner.

## 4. Thứ tự và ước lượng

| Gói | Phụ thuộc | Kích thước ước tính | Ghi chú |
| --- | --- | --- | --- |
| P1 | — | 1 PR, ~5 file | Làm trước: mọi gói sau dựa vào hook |
| P2 | — | 1–2 PR (paths; Gotchas) | Song song được với P1 |
| P3 | P2 | 1 PR | Cần Gotchas để reviewer có nội dung tốt |
| P4 | — | 1 PR | Đo tốc độ trước/sau |
| P5 | P1, P3, quyết định §3.2 | 1 PR docs + `release-digest` | Chỉ làm sau khi chủ dự án đồng ý |

Không cần dừng S3 để làm; các PR này đi song song với cook2, nhưng P1 nên chạy thử ở worktree trước khi bật cho phiên cook2 đang chạy.
