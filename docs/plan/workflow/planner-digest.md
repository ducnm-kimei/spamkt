# Tóm lược cho vai lập kế hoạch (plan §6.2)

Bổ sung cho `CLAUDE.md` (`CLAUDE.md` luôn thắng), **thay** cho việc đọc toàn bộ `definition-of-done.md`, `engineering-rules.md`, `agent-workflow.md` và các file luật dài khác trong mỗi lượt plan. Luật đầy đủ ở `.claude/skills/workflow-stable/ref/6.1-6.2-plan.md`; chỉ mở file đó khi digest không đủ. Prompt plan đòi điều trái các điều dưới đây thì báo lại, đừng làm.

## Đọc có ngân sách (bắt buộc)
- Đọc: đúng mục task trong `docs/plan/tasks/<S>.md`, `brainstorm.md`, file này.
- Chỉ đọc skill theo vùng chạm: `tenant-data` khi chạm DB/quyền/dữ liệu nhạy cảm/audit/realtime/push; `db-migration` khi có migration/schema; `zalo-channel` khi chạm Zalo/chat/hàng đợi gửi/campaign; skill web khi chạm `apps/web`.
- **Không** đọc toàn bộ `CLAUDE.md` (Claude Code tự nạp; runtime khác đọc một lần nếu cần), `definition-of-done.md`, `agent-workflow.md`, `engineering-rules.md`, `.cook2/`, log cũ.
- Chỉ xác minh fact **chưa có** `file:line` trong brainstorm hoặc còn nghi ngờ; dùng `grep -n`/`sed -n` đúng dòng; không đọc cả file lớn, không mở lại file đã đọc; mục tiêu **≤ 30–40 lượt tool**.
- Không sửa code, không commit/push, không chạy Docker/make/gh.

## Đầu ra (theo thư mục task; prompt có thể chỉ định `.wfcoc/out-*`)
1. `plan.md` gọn (< ~12 KB): mục tiêu, phạm vi, ngoài phạm vi, danh sách phase; blocking questions ở đầu (có thật thì dừng và báo); liệt kê quyết định đã chốt để executor không mở lại.
2. `prompt-<phase>.md` cho **từng** phase, tự đủ ý, **≤ 9 KB** (tự kiểm `wc -c`).
3. `metrics-note.md` (tùy chọn, ≤ 10 dòng).

## Chia phase
- Mặc định workflow-stable: mỗi phase = một PR, **≤ 8 file viết tay, ≤ 400 dòng viết tay** (không tính test/file sinh), xếp chồng tối đa 3 tầng (`origin/dev` hoặc nhánh phase trước). Ghi mã phase, nhánh `cook2/<phase>-<slug>`, base, PR title tiếng Anh, rủi ro.
- Target §J (một task một PR: mặc định của `make wfcoc`, `make wf`, Jev active; prompt nói rõ hoặc có `.cook2/<target>/task-pr`; thay dòng trên và nhánh `cook2/<phase>-<slug>` ở dưới): **một task = một PR**, mỗi phase = một commit trên nhánh `cook2/<task>`; không áp trần file/dòng, không stack PR; vẫn tách phase theo lớp phụ thuộc (DB/shared → API → UI), mỗi phase tự verify được.

## Nội dung bắt buộc của `prompt-<phase>.md` (theo thứ tự)
1. Tiêu đề PR (English), nhánh `cook2/<phase>-<slug>` (§J: `cook2/<task>` cho mọi phase, nền `origin/dev`), nhánh nền, rủi ro `R0..R3`.
2. Mục tiêu 2–4 dòng.
3. Danh sách file đổi (đường dẫn thật, kèm trần 8/400 nếu không phải §J) và tối đa 5 mẫu bắt chước `file:ky-hieu`.
4. Bước nguyên văn: `file → ký hiệu → thay đổi`.
5. Test viết trước: bảng kỳ vọng, **luôn có hàng biên** (tenant khác 404, ngoài phạm vi 404, thiếu quyền 403, quyền vừa thu hồi, dữ liệu rỗng/lặp, CHECK âm, giữ nguyên lot/chi phí…); ghi rõ test cần DB (Claude chạy ở cổng) hay chạy host.
6. Dependents đã grep: test/hằng/danh sách hardcode phụ thuộc thứ đang đổi (`git grep` giá trị cũ trong `*.test.ts`, kể cả `toEqual([...])`) phải cập nhật theo đặc tả.
7. Tiêu chí xong kiểm được bằng máy + lệnh kiểm chứng. Verify mỗi PR là **nhẹ**: `make gen`, `make fmt`, `make lint`, thêm `make migrate` + catalog gate khi chạm migration/schema. Test nặng/`make up`/smoke/E2E thuộc cổng task/sprint, không phải điều kiện phase.
8. Báo cáo theo khuôn `docs/plan/workflow/executor-digest.md`; bắt buộc dán kết quả thật của `npx tsc --noEmit -p packages/shared`, `-p apps/api` (và `-p apps/web` khi đổi web) cùng `npx vitest run <test không DB>`; thiếu là lượt chưa xong.

## Quy tắc viết prompt
- Đặc tả nằm trong prompt; **không** bảo executor đọc `plan.md`, `brainstorm.md`, `definition-of-done.md`, `engineering-rules.md`. Chỉ trỏ `executor-digest.md`, `CLAUDE.md` (theo `AGENTS.md`) và skill vùng chạm.
- Mọi "kiểm xem/nếu chưa có/tìm" phải thay bằng kết quả đã kiểm trong worktree (đường dẫn, dòng, ký hiệu thật); không để executor tự điều tra.
- Quyết định đã chốt ghi thẳng; không mở lại câu hỏi đã settle. Câu hỏi mở của `docs/plan/open-questions.md` không tự trả lời: nêu blocking question và dừng.
- Chỉ ghi lệnh cấm riêng của phase; lệnh cấm chung đã có trong digest (không merge/push/commit/gh/docker/make; không sửa `.claude/`, `docs/plan/workflow/`, `scripts/cook*`, `docs/brief/`, migration đã có; không secret; không `.skip`/`.only`; không nới test cũ).
- Nêu rõ kiểu dữ liệu, transaction, audit/outbox, quyền, mã lỗi 403/404, migration + journal/`erd.md` nếu chạm; test-first cho bug fix, logic thuần, 4 ca phân quyền, migration/catalog.

## Bất biến không được phá (kiểm trong plan và prompt)
- **RLS:** bảng nghiệp vụ có `tenant_id uuid not null`, ENABLE + FORCE RLS, policy và GRANT **trong cùng migration**; mọi truy cập qua `withTenant`; thiếu tenant là lỗi, không trả rỗng; không dùng `spa_platform` hay bỏ RLS; ngoại lệ đúng `CLAUDE.md`.
- **Phân quyền:** `module.action` theo phạm vi `all > branch > assigned > own`, kiểm ở server cho endpoint, danh sách, realtime, push; thiếu quyền chức năng → 403; ngoài phạm vi/tenant khác → 404; không leo thang quyền; quyền nhạy cảm tách riêng, mặc định tắt.
- **Dữ liệu nhạy cảm:** SĐT che ở mọi đường ra nếu thiếu quyền xem đầy đủ; không log/payload cookie, token, mật khẩu, SĐT đầy đủ, dữ liệu da/sức khỏe; xem dữ liệu da/sức khỏe cần quyền riêng + view audit + `consents`; cookie/phiên Zalo mã hóa `_enc`; push khóa màn hình không lộ nội dung khi tenant bật riêng tư.
- **Audit/outbox:** ghi cùng transaction với thao tác gốc; audit append-only (REVOKE UPDATE/DELETE + trigger); không nới quyền ghi bảng append-only.
- **Zalo:** chỉ `apps/zalo-gateway` import zca-js; sự kiện thô ghi bền **trước** xử lý, idempotent theo `(channel_account_id, zalo_msg_id)`; `uid` không so khớp giữa hai tài khoản; khách khớp `globalId` trong cùng tenant theo A17; mọi tin gửi đi qua hàng đợi theo tài khoản (rate limit), campaign tôn trọng `opt_outs`, khung giờ, tần suất; test dùng `FakeChannel`/bản giả, không gọi dịch vụ thật; lưu UTC, hiển thị `Asia/Ho_Chi_Minh`.
- **Kho:** `stock_movement` append-only là sổ cái; `stock_balance` chỉ cập nhật từ movement; không có API sửa tay số tồn.
- **Migration:** mọi migration đang chờ chạy chung một transaction; không `ADD VALUE` rồi dùng literal mới cùng lượt; không `CONCURRENTLY`; không sửa migration đã có trên `origin/dev`; cập nhật journal/`erd.md` theo skill `db-migration`.
- **Hiệu năng:** phân trang cursor, API p95 < 300 ms, push < 5 s, PWA < 2 s; UUID v7; bảng nghiệp vụ có `tenant_id`/`created_at`/`updated_at`, bảng thuộc cơ sở có `branch_id`; `messages` partition theo tháng.
