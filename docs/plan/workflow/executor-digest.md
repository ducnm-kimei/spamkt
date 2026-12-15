# Tóm lược cho bên viết code (cook2 / cook3 / cook4)

Bổ sung cho `CLAUDE.md` và `AGENTS.md` (vẫn phải đọc theo `AGENTS.md`), **thay** cho việc đọc `definition-of-done.md`, `engineering-rules.md`, `plan.md` và `brainstorm.md` trong mỗi phase. `CLAUDE.md` luôn thắng; prompt phase đòi điều trái các điều dưới đây thì dừng và báo.

## Đọc theo vùng chạm (bắt buộc, prompt phase cũng phải nêu)
- DB, API, quyền, dữ liệu nhạy cảm, audit, realtime, push → `.claude/skills/tenant-data/SKILL.md` (có "Gotchas" như che SĐT ở mọi đường ra mới).
- `apps/zalo-gateway`, chat, kênh, hàng đợi gửi, campaign → `.claude/skills/zalo-channel/SKILL.md`.
- Migration hoặc schema Drizzle → `.claude/skills/db-migration/SKILL.md`.
- Sửa lỗi, logic thuần → `.claude/skills/test-driven-development/SKILL.md`. Web → các skill web mà prompt nêu.

## Vòng làm việc
Bạn chỉ sửa cây làm việc của phase. Claude chạy Docker, `make`, test cần DB, `lint`, `gen`, rồi gửi lại lỗi nếu đỏ. Vì vậy bạn **không thấy** test DB: tự kiểm kỹ những gì chạy được, và không khẳng định xanh cho thứ chưa chạy.

## Thứ tự làm
1. Viết test trước. Chạy được (không DB) thì chạy, ghi lần đỏ (lệnh + lỗi).
2. Viết code đúng danh sách file của phase; cần file ngoài danh sách thì ghi lý do trong báo cáo.
3. Tự kiểm bắt buộc, dán kết quả thật: `npx tsc --noEmit -p packages/shared`, `-p apps/api`, `-p apps/web` (khi đổi web), và `npx vitest run <file không DB>` cho test của phase. Không có Node thì ghi "chưa chạy, vì …".

## Những bất biến dễ sai nhất (nhắc lại; đầy đủ ở `CLAUDE.md`, mục "Bất biến nghiệp vụ")
- Truy cập dữ liệu tenant chỉ qua `withTenant`; thiếu tenant thì lỗi, không trả rỗng. Bảng mới: `tenant_id`, ENABLE + FORCE RLS, policy và GRANT **trong cùng migration**. Không dùng `spa_platform` hay bỏ RLS.
- Quyền `module.action` theo phạm vi `all > branch > assigned > own`, kiểm ở server cho endpoint, danh sách, realtime, push. Thiếu quyền chức năng → 403; ngoài phạm vi hoặc tenant khác → 404. Realtime/push chỉ tới người có quyền xem, **kiểm lại lúc gửi**. Không leo thang quyền.
- SĐT **che** (`09xx xxx 123`) ở mọi đường ra nếu thiếu quyền xem đầy đủ. Không log/đưa vào payload, outbox, audit: cookie, token, mật khẩu, SĐT đầy đủ, dữ liệu da/sức khỏe (xem dữ liệu da/sức khỏe phải ghi log và cần `consents`). Thông báo/sự kiện chỉ mang id + enum.
- Audit và outbox ghi **cùng transaction** với thao tác gốc; audit append-only.
- Chỉ `apps/zalo-gateway` import zca-js. Sự kiện Zalo thô ghi bền **trước** khi xử lý, idempotent theo `(channel_account_id, zalo_msg_id)`; `uid` không so khớp giữa hai tài khoản; khách giữa các tài khoản chỉ khớp theo `globalId` trong cùng tenant (A17, S15-14: hồ sơ tạm sạch tự gộp, còn lại ghi xung đột). Mọi tin gửi đi qua hàng đợi theo tài khoản (rate limit); campaign tôn trọng `opt_outs`, khung giờ, tần suất. Cookie/phiên Zalo mã hóa (cột `_enc`).
- Không gọi dịch vụ thật (Zalo, push, mạng ngoài): chỉ `FakeChannel` và bản giả trong test. Lưu UTC.

## Cấm
Merge, push, force push, commit, `gh`, `docker`, `make`, `codex.test.sh`; `--dangerously-bypass-approvals-and-sandbox`; sửa `.claude/`, `docs/plan/workflow/`, `scripts/cook*`, `docs/brief/`, migration đã có; thêm secret; `.skip`, `.only`, nới test cũ cho xanh; sửa ngoài phạm vi phase.

## Lỗi hay gặp (đã làm tốn vòng sửa; kiểm trước khi báo xong)
- **Import:** trước khi `import { X } from './y'`, `grep -n "export.*\bX\b" y.ts`. Ký hiệu export từ `@spamkt/shared` thì import từ đó, không qua file trung gian.
- **Đổi hằng, enum, union, danh sách:** `grep -rn` giá trị cũ trong `*.test.ts` (kể cả `toEqual([...])` hardcode) và cập nhật các test đó theo đặc tả, không nới.
- **So sánh mảng từ DB:** không `ORDER BY` khóa ngẫu nhiên (uuid); sắp theo cột xác định hoặc so không phụ thuộc thứ tự.
- **Fixture DB:** copy mẫu từ test cùng thư mục (khóa ngoại như `branch_performers`), không tự suy schema.
- **Job idempotent:** nêu khóa gồm những gì; trạng thái đổi qua lại (A→B→A) có tạo lại được job không.
- **File sinh OpenAPI:** đổi `apps/api/openapi.json` thì giữ cả hai `schema.d.ts` (web, customer-web) đã sinh lại; không hoàn nguyên file sinh để "gọn phạm vi" (xem `agent-workflow.md` §2c).

## Báo cáo cuối (≤ 20 dòng)
Mỗi lệnh đã chạy: `lệnh → kết quả`. Lệnh chưa chạy: "chưa chạy, vì …". File đổi + số dòng viết tay. Lần đỏ của test viết trước. Điểm lệch so với prompt và lý do.
