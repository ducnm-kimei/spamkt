# Luật kỹ thuật cho agent

Trạng thái: chờ chủ dự án duyệt · Cập nhật: 2026-11-06 · Áp dụng cho mọi phiên và agent (`/cook`, `/cook2`, Codex, agent thực thi, agent review, phiên làm tay)

> Lấy từ bộ rule và skill của workshopman-ai-workspace (`.claude/rules/red-flags.md`, `development-rules.md`, các skill `verification-before-completion`, `systematic-debugging`, `test-driven-development`, `receiving-code-review`; gốc là bộ Superpowers, giấy phép MIT), chỉ giữ phần hợp với spamkt và viết lại theo lệnh `make` của repo này. Thứ tự ưu tiên không đổi: bất biến trong `CLAUDE.md` > `tenant-data`/`zalo-channel` > `architecture.md` > `definition-of-done.md` và tài liệu này > skill bên thứ ba.

## 1. Năm luật sắt

1. **Không báo xong khi chưa có bằng chứng mới.** Câu "test xanh", "đã sửa", "build được" phải đi kèm lệnh vừa chạy trên **head hiện tại** và kết quả đọc được (mã thoát, số test lỗi). Báo cáo của Codex hay agent con **không** phải bằng chứng: kiểm diff và tự chạy lại. Skill: `verification-before-completion`.
2. **Không sửa lỗi khi chưa rõ nguyên nhân gốc.** Đọc lỗi, tái hiện, nêu một giả thuyết, kiểm giả thuyết đó, rồi mới sửa. Hai lần sửa không ăn thì dừng, xem lại thiết kế, không thử lần ba theo kiểu đoán. Skill: `systematic-debugging`.
3. **Sửa lỗi và logic thuần thì test viết trước và phải thấy đỏ.** Ghi lại lần đỏ (tên test, thông điệp lỗi) trong PR. Skill: `test-driven-development`.
4. **Góp ý review là đề xuất cần kiểm chứng, không phải lệnh.** Kiểm từng phát hiện trên code thật trước khi sửa; phát hiện sai thì phản biện kèm bằng chứng. Chỉ chủ dự án (trong phiên) ra lệnh. Skill: `receiving-code-review`.
5. **Migration phải chạy được theo đúng cách production chạy**: mọi migration đang chờ áp trong **một** transaction. Skill: `db-migration` (kèm `tenant-data`).

## 2. Dấu hiệu tự lừa: thấy là dừng

| Đang nghĩ | Sự thật |
| --- | --- |
| "Chắc chạy rồi", "có vẻ ổn", "hẳn là pass" | Chạy lệnh kiểm chứng, đọc output |
| "Lint sạch rồi" | Lint không phải typecheck, typecheck không phải test, test không phải build image |
| "Codex/agent báo thành công" | Xem `git diff` và chạy lại phần quan trọng |
| "Chạy test của gói này là đủ" | Chạm DB, quyền, cách ly dữ liệu thì viết test đúng phạm vi + `make migrate` ở phase (chế độ nhẹ của `verify.sh`); Vitest của task ở cổng task, catalog gate ở cổng task (nhẹ), `test-sql` + `isolation`/`rbac` trong `make test` đầy đủ ở cổng sprint |
| "Sửa tạm, điều tra sau" | Sửa ở nguyên nhân gốc |
| "Thử đổi X xem sao" | Nêu giả thuyết trước, đổi một thứ một lần |
| "Thêm một lần sửa nữa" (sau 2 lần trượt) | Dừng, xem lại thiết kế, báo `blocked` nếu cần |
| "Test này để sau" | Test viết sau chỉ chứng minh code đang làm gì, không chứng minh nó đúng |
| "Mock cho nhanh" | Postgres/Redis thật trong Compose; chỉ Zalo dùng `FakeChannel`, Web Push giả lập |
| "Tiện tay sửa luôn chỗ này" | Ngoài phạm vi → mục "Việc phát sinh" của PR / issue `follow-up` |
| "Reviewer nói vậy thì sửa" | Kiểm trên code trước; reviewer có thể sai |
| "Sửa kế hoạch một chút cho dễ" | Kế hoạch đã duyệt là ràng buộc; muốn đổi thì ghi lý do và báo |

Khi bắt gặp một dòng trên: **dừng** hành động đang làm, quay lại cách đúng ở cột phải, rồi mới tiếp tục.

## 3. Ma trận bằng chứng

| Khẳng định | Bằng chứng tối thiểu (trên head hiện tại) |
| --- | --- |
| Test xanh | `make test` hoặc lệnh test đúng phạm vi: mã thoát 0, đọc số test lỗi = 0 |
| Chạm DB/quyền/RLS/định danh | `make migrate` (gồm catalog gate) ở phase và ở cổng task nhẹ (`task-gate.sh`); `test-sql` và toàn bộ `make test` ở cổng sprint (`sprint-gate.sh`); `make test-sql` chạy tay khi phase thêm/sửa file `*.test.sql` hay khi gỡ lỗi |
| Kiểu đúng, code sạch | `make lint` (gồm typecheck) mã thoát 0 |
| OpenAPI/client khớp | `make gen-check` không diff |
| Web build được | `make lint` (typecheck, ESLint), `make web-check` (token, màu); `next build` chỉ chạy khi build image ở cổng sprint (`make build-images`), `make web-build` để chạy tay khi cần |
| Image production build được | `make build-images` khi đổi `deploy/docker/`, `package.json`/lockfile, `tsconfig*`, thêm thư mục mà runtime import |
| Lỗi đã sửa | Test tái hiện đỏ trước sửa, xanh sau sửa |
| Đủ tiêu chí xong | Đối chiếu từng tiêu chí trong `docs/plan/tasks/<sprint>.md` / `plan.md`: đạt / không |
| Sẵn sàng merge | `scripts/cook-local-ci.sh` xanh trên head, rồi `scripts/cook-merge-check.sh` in `OK #<PR>` |

Không chạy được một bước (sandbox của Codex, Docker hỏng, hết bộ nhớ) thì **ghi rõ "chưa chạy, vì …"**, không bỏ trống, không suy diễn.

## 4. Khi bị chặn

Mỗi lỗi phải kết thúc bằng một trong hai: làm xong, hoặc chủ dự án quyết. Không dừng im lặng.

| Loại | Ví dụ | Xử lý |
| --- | --- | --- |
| Tạm thời | mạng, Docker chưa lên, hết limit | thử lại tối đa 3 lần có giãn cách; runner tự tiếp tục khi hết limit |
| Sửa được | test đỏ, lint | `systematic-debugging`, trong giới hạn vòng sửa |
| Chặn | thiếu quyết định nghiệp vụ, câu hỏi mở, hai lần sửa trượt | task `blocked`, thông báo theo mẫu dưới |
| Lan rộng | `dev` đỏ sau merge, migration hỏng dữ liệu | dừng merge tiếp, báo ngay, đề xuất revert |

Mẫu thông báo khi chặn (tiếng Việt, ngắn): lỗi gì → ảnh hưởng gì → 2–3 phương án kèm đánh đổi → đề xuất của agent.

## 5. Skill dùng ở bước nào

| Bước | Skill |
| --- | --- |
| Lập kế hoạch, brainstorm | skill dự án theo vùng (`tenant-data`, `zalo-channel`, skill web) + `db-migration` nếu có migration |
| Viết code | `test-driven-development`; `db-migration` khi thêm/sửa file trong `apps/api/db/migrations/` |
| Test đỏ, lỗi CI, hành vi lạ | `systematic-debugging` |
| Nhận kết quả review / nhận xét PR / yêu cầu `sửa #N` | `receiving-code-review` |
| Trước khi báo xong, commit, mở PR, merge, báo cáo chủ dự án | `verification-before-completion` |
