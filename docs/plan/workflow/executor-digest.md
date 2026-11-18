# Tóm lược cho bên viết code (cook2 / cook3 / cook4)

Thay cho việc đọc `CLAUDE.md`, `definition-of-done.md`, `engineering-rules.md` và các skill trước mỗi phase (khoảng 60 KB). Đọc file này (một lần, ~3 KB) rồi chỉ đọc đúng các file mà prompt phase nêu. Mâu thuẫn: `CLAUDE.md` thắng; nếu prompt phase đòi điều trái các điều dưới đây, dừng và báo.

## Vòng làm việc
Bạn chỉ sửa cây làm việc của phase. Claude chạy Docker, `make`, test cần DB, `lint`, `gen`, rồi gửi lại lỗi nếu đỏ. Vì vậy bạn **không thấy** test DB: tự kiểm kỹ những gì chạy được, và không khẳng định xanh cho thứ chưa chạy.

## Thứ tự làm
1. Viết test trước. Chạy được (không DB) thì chạy, ghi lần đỏ (lệnh + lỗi).
2. Viết code đúng danh sách file của phase; cần file ngoài danh sách thì ghi lý do trong báo cáo.
3. Tự kiểm bắt buộc, dán kết quả thật: `npx tsc --noEmit -p packages/shared`, `-p apps/api`, `-p apps/web` (khi đổi web), và `npx vitest run <file không DB>` cho test của phase. Không có Node thì ghi "chưa chạy, vì …".

## Bất biến (rút gọn từ CLAUDE.md; làm sai là rò dữ liệu khách hoặc khóa Zalo)
- Truy cập dữ liệu tenant chỉ qua `withTenant(tenantId, fn)`; thiếu tenant thì lỗi, không trả rỗng. Không dùng `spa_platform`, không bỏ RLS.
- Quyền = `module.action` theo phạm vi `all > branch > assigned > own`, kiểm ở server cho endpoint, danh sách, realtime và push. Thiếu quyền chức năng → 403; bản ghi ngoài phạm vi hoặc tenant khác → 404. Realtime/push chỉ tới người có quyền xem bản ghi đó, **kiểm lại lúc gửi**.
- Không leo thang quyền. Kết nối/gỡ Zalo chỉ Chủ sở hữu.
- Không log, không đưa vào payload/outbox/audit: cookie, token, mật khẩu, SĐT đầy đủ, dữ liệu da/sức khỏe. Thông báo và sự kiện chỉ mang id + enum.
- Audit và outbox ghi **cùng transaction** với thao tác gốc.
- Mọi tin gửi đi qua hàng đợi theo tài khoản Zalo. Không gọi dịch vụ thật (Zalo, push, mạng ngoài): chỉ `FakeChannel` và bản giả trong test. Lưu UTC.
- Cần bất biến chi tiết hơn: đọc đúng mục trong `CLAUDE.md` mà prompt nêu, không đọc cả file.

## Cấm
Merge, push, commit, `gh`, `docker`, `make`, `codex.test.sh`; sửa `.claude/`, `docs/plan/workflow/`, `scripts/cook*`, `docs/brief/`, migration đã có; thêm secret; `.skip`, `.only`, nới test cũ cho xanh; sửa ngoài phạm vi phase.

## Lỗi hay gặp (đã làm tốn vòng sửa; kiểm trước khi báo xong)
- **Import:** trước khi `import { X } from './y'`, `grep -n "export.*\bX\b" y.ts`. Ký hiệu export từ `@spamkt/shared` thì import từ đó, không qua file trung gian.
- **Đổi hằng, enum, union, danh sách:** `grep -rn` giá trị cũ trong `*.test.ts` (kể cả `toEqual([...])` hardcode) và cập nhật các test đó theo đặc tả, không nới.
- **So sánh mảng từ DB:** không `ORDER BY` khóa ngẫu nhiên (uuid); sắp theo cột xác định hoặc so không phụ thuộc thứ tự.
- **Fixture DB:** copy mẫu từ test cùng thư mục (khóa ngoại như `branch_performers`), không tự suy schema.
- **Job idempotent:** nêu khóa gồm những gì; trạng thái đổi qua lại (A→B→A) có tạo lại được job không.

## Báo cáo cuối (≤ 20 dòng)
Mỗi lệnh đã chạy: `lệnh → kết quả`. Lệnh chưa chạy: "chưa chạy, vì …". File đổi + số dòng viết tay. Lần đỏ của test viết trước. Điểm lệch so với prompt và lý do.
