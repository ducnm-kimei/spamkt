---
name: db-migration
description: An toàn migration PostgreSQL của spamkt - mọi migration đang chờ chạy trong một transaction (drizzle-kit migrate), quy tắc enum ADD VALUE, không CONCURRENTLY, thứ tự journal, khóa và backfill, cách hoàn tác, kiểm chứng bằng make migrate + catalog gate + test-sql, đồng bộ docs/plan/erd.md. Dùng khi thêm/sửa file trong apps/api/db/migrations/ hoặc schema Drizzle, cùng với skill tenant-data.
---

# Migration an toàn

Luật sắt 5 trong `docs/plan/workflow/engineering-rules.md`. Skill này lo **cách migration chạy**; RLS, `GRANT`, role, `SECURITY DEFINER`, append-only thuộc skill `tenant-data` (dùng cả hai). Bài học lấy từ workshopman (BACKLOG-133, PR #241→#242: harness áp từng migration riêng nên che lỗi mà production gặp).

## Cách migration chạy thật

`make migrate` → drizzle-kit migrate bằng `spa_migrator` trong service `migrate`, **mọi migration đang chờ áp trong một transaction** (`apps/api/drizzle.config.ts`), rồi bảo trì phân vùng audit, rồi catalog gate. Production chạy giống vậy. Hệ quả:

- **Enum `ADD VALUE`**: Postgres cấm **dùng** giá trị enum mới trong chính transaction đã thêm nó. Vì nhiều migration chạy chung một transaction, giá trị mới không được xuất hiện dưới dạng literal enum trong migration sau của cùng lượt, trong `CHECK`, index một phần, default, view hay hàm được tạo cùng lượt. So bằng `col::text = 'NEW'` (bất biến, không phụ thuộc thứ tự), và để `ADD VALUE` ở migration riêng. Ưu tiên `text` + `CHECK` thay enum khi tập giá trị còn đổi.
- **Không `CREATE INDEX CONCURRENTLY`**, `VACUUM`, `ALTER SYSTEM` hay lệnh khác không chạy được trong transaction. Index trên bảng lớn production thì ghi vào "Cần chủ dự án quyết" (chạy tay ngoài migration trong giờ thấp điểm).
- Lỗi ở migration thứ N làm **cả lượt** rollback: kiểm chứng phải áp **chuỗi** migration mới trên DB đã có các migration cũ (`make migrate` trên stack đang chạy), không chỉ trên DB trắng.

## Thứ tự và journal

- Sinh bằng `npm run db:generate -w @spamkt/api`, rồi viết tay phần RLS/`GRANT` **trong cùng file** (tenant-data). Migration chỉ đổi quyền/hàm (không đổi bảng) viết tay, không có snapshot (như 0025, 0027, 0030); ghi lý do ở đầu file.
- Migrator **bỏ qua** migration có `when` trong journal cũ hơn migration đã áp. Sau khi merge `dev` mà `dev` có migration mới hơn của mình: xóa migration + snapshot của mình, sinh lại, chép lại phần viết tay (`journalProblems` trong `apps/api/test/db/migration.test.ts` kiểm thứ tự journal).
- Không sửa migration đã merge vào `dev`. Sai thì viết migration mới sửa tiếp.
- Đầu file: chú thích tiếng Anh nêu task, bất biến/quyết định liên quan, vì sao an toàn khi chạy lại.

## Khóa, dữ liệu, hoàn tác

- `ALTER TABLE` lấy khóa `ACCESS EXCLUSIVE`: tránh trên bảng lớn/nóng (`messages`, `audit_logs`, `outbox_events`). Cột mới có `DEFAULT` hằng thì rẻ; `NOT NULL` trên cột cũ cần backfill trước.
- Backfill lớn tách khỏi migration đổi schema (job/script idempotent chạy trong `withTenant`), không nhét `UPDATE` cả bảng vào migration.
- Bảng phân vùng theo tháng (`messages`, `audit_logs`): thêm cột/index ở bảng cha; kiểm phân vùng có sẵn vẫn hợp lệ.
- Mỗi migration có cách hoàn tác: migration đảo ngược viết sẵn trong mô tả PR, hoặc giải thích vì sao chỉ đi tiến (ví dụ `REVOKE` chỉ thắt chặt).

## Kiểm chứng (trước khi báo xong)

Ba cấp của luồng tự động (chủ dự án chốt 10/12/2026, `workflow-stable` §6.4); làm tay thì chạy đủ cả ba bước 2–4 trước khi báo xong.

1. Test SQL/catalog khẳng định trạng thái mong muốn viết **trước** (skill `test-driven-development`).
2. Phase: `make migrate` trên stack của worktree đã có migration cũ, mã thoát 0, catalog gate qua (`phase.sh` tự chạy ở chế độ nhẹ khi diff chạm `apps/api/db/` hoặc `apps/api/src/db/`), cùng `make gen` khi schema đổi kéo theo API và `make lint`.
3. Cổng task: gen-check, lint, migrate + catalog gate, Vitest của task.
4. Cổng sprint: toàn bộ `make test` (gồm `test-sql` và `test-migrate-gate` trên DB nháp).
5. Ghi lệnh + kết quả vào "Đã kiểm chứng" của PR (skill `verification-before-completion`).

## Tài liệu (cùng PR)

Schema khác `docs/plan/erd.md` thì cập nhật ngay: bảng/cột chính, quan hệ, mục quyền theo role (§2) khi đổi `GRANT`. Đọc **migration thật** để cập nhật, không dựa vào trí nhớ hay file schema Drizzle. Kiểm cú pháp khối Mermaid `erDiagram` sau khi sửa (lỗi cú pháp hiện thành chữ trơn, không báo lỗi).

## Dấu hiệu dừng

"Chạy riêng migration này thấy được"; dùng giá trị enum vừa thêm; `CONCURRENTLY`; sửa migration đã merge; `UPDATE` cả bảng lớn trong migration; quên cập nhật `erd.md`; tạo bảng nghiệp vụ mà chưa mở skill `tenant-data`.

## Gotchas (lỗi nghiêm trọng review đã bắt, thêm khi gặp lần 2)

- **CHECK độ dài không được chặt hơn nguồn dữ liệu**: tên Zalo tới 2000 ký tự mà CHECK 200 thì tin vào bị từ chối, mất tin (#385). Đối chiếu giới hạn của Zalo/đầu vào trước khi đặt CHECK.
- **Bảng phân vùng (`messages`, `message_keys`)**: dòng tham chiếu được ghi **trước** dòng đích trong cùng transaction (`message_keys` trước `messages`, `erd.md` mục chống trùng) thì FK phải `DEFERRABLE INITIALLY DEFERRED`; tạo cả phân vùng tháng trước (tin lấy bù); phủ FK cho **mọi** cột tham chiếu, kể cả cột ít dùng như `merged_into_id` (#391, cần 3 vòng mới đủ).
- Index phục vụ sắp xếp phải khớp chiều và `NULLS LAST` của truy vấn thật (#385).
- Migration đổi vận hành (systemd, Makefile) cũng phải chạy thật một lần (`make audit-partitions`), không chỉ test SQL (#389).
