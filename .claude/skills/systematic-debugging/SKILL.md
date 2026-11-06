---
name: systematic-debugging
description: Debug có hệ thống ở spamkt - tìm nguyên nhân gốc trước khi sửa (đọc lỗi, tái hiện, so với chỗ chạy đúng, một giả thuyết một lần, test tái hiện đỏ), dừng sau 2 lần sửa trượt. Dùng khi test đỏ, local CI đỏ, make migrate/catalog gate lỗi, hành vi lạ, lỗi production, hoặc trước khi viết yêu cầu sửa (COOK2_RESUME, SendMessage) cho Codex/agent.
---

# Debug có hệ thống

Luật sắt 2 trong `docs/plan/workflow/engineering-rules.md`: **không sửa khi chưa rõ nguyên nhân gốc.** Sửa triệu chứng là thất bại, kể cả khi test chuyển xanh.

## Bốn giai đoạn (làm xong giai đoạn trước mới sang giai đoạn sau)

### 1. Điều tra nguyên nhân gốc

1. **Đọc lỗi đến hết**: stack trace, mã lỗi Postgres (`42501` thiếu quyền, `55P03` khóa, `23505` trùng unique, lỗi policy RLS), thông điệp zod, dòng file.
2. **Tái hiện ổn định**: chạy đúng một test (`npx vitest run <file> -t "<tên>"` trong container tools, hoặc file `apps/api/test/db/*.test.sql`). Không tái hiện được thì thu thêm dữ liệu, không đoán.
3. **Xem thay đổi gần**: `git diff origin/dev...HEAD`, commit vừa merge vào `dev`, migration mới, đổi `.env`/compose.
4. **Hệ nhiều tầng** (web → api → Postgres/RLS → BullMQ worker → zalo-gateway): ghi log/kiểm ở **mỗi ranh giới** để biết tầng nào hỏng trước khi sửa. Hay gặp ở spamkt:
   - quên `withTenant` hoặc chạy ngoài transaction → RLS báo lỗi thay vì trả rỗng (đúng thiết kế);
   - sai role (`spa_app` / `spa_migrator` / `spa_platform` / `spa_relay`) → `42501`;
   - migration mới có `when` cũ hơn migration đã áp → bị bỏ qua (`drizzle.config.ts`);
   - stack worktree đè lên stack chính vì `COMPOSE_PROJECT_NAME` bị comment;
   - code sinh (`make gen`) cũ so với `openapi.json`.
5. **Lần ngược dữ liệu**: giá trị sai sinh ra ở đâu, ai gọi với giá trị đó. Sửa ở nguồn, không ở chỗ lỗi hiện ra.

### 2. So mẫu

Tìm chỗ tương tự **đang chạy đúng** trong repo (repository khác dùng `withTenant`, migration có RLS đầy đủ, test 4 ca phân quyền có sẵn). Liệt kê mọi khác biệt, kể cả cái tưởng không liên quan.

### 3. Giả thuyết và kiểm

Viết một câu: "Nguyên nhân là X vì Y". Đổi **một** thứ nhỏ nhất để kiểm. Sai thì bỏ, nêu giả thuyết mới; không chồng thêm sửa.

### 4. Sửa

1. Test tái hiện **đỏ** trước (skill `test-driven-development`).
2. Một lần sửa ở nguyên nhân gốc; không "tiện tay" refactor.
3. Test tái hiện xanh, cộng lệnh kiểm chứng đúng phạm vi (skill `verification-before-completion`).
4. **Hai lần sửa trượt** (khớp giới hạn vòng sửa của cook/cook2): dừng. Mỗi lần sửa lại lộ lỗi mới ở chỗ khác là dấu hiệu sai thiết kế. Đánh dấu `blocked`, báo chủ dự án kèm những gì đã điều tra, không thử lần ba.

## Khi giao việc sửa cho Codex/agent

Yêu cầu sửa (`COOK2_RESUME`, SendMessage) phải có: **triệu chứng** (đuôi log ≤ 40 dòng, lệnh tái hiện), **nguyên nhân gốc đã xác định** hoặc giả thuyết kèm bằng chứng, **chỗ cần sửa**, **test tái hiện** phải đỏ trước. Không gửi kiểu "test đỏ, sửa đi".

## Lỗi hạ tầng

OrbStack/Docker rớt, hết bộ nhớ, ổ ngoài mất kết nối, mạng: không phải lỗi code. Không sửa code để né; báo, chờ, chạy lại. Không chạy tải dd/fsync để "thử".

## Dấu hiệu dừng, quay lại giai đoạn 1

"Sửa tạm đã"; "thử đổi X xem"; "chắc là X"; sửa nhiều chỗ một lúc; đề xuất sửa trước khi lần dữ liệu; "thêm một lần nữa" sau 2 lần trượt.
