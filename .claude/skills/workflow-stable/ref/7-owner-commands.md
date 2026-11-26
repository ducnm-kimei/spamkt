# cook2 §7: lệnh của chủ dự án qua chat

Phần của `.claude/skills/workflow-stable/SKILL.md` (bảng lệnh và mẫu trả lời của §7), tách ra để mỗi phiên chỉ nạp phần lõi; đọc file này **trước khi** làm bước đó. Luật giữ nguyên văn; mâu thuẫn thì theo thứ tự ưu tiên ở đầu SKILL.md.

## 7. Lệnh của chủ dự án (bảng)

| Lệnh | Việc cần làm |
| --- | --- |
| `merge #N` | Chỉ PR #N. Cha trước, con sau. Mọi câu "cần chủ dự án quyết" phải có câu trả lời của chủ dự án trong phiên, ghi vào cuối dòng câu hỏi trong mô tả PR (`→ Chủ dự án (dd/mm): …`). PR R2/R3 không `owner_only` qua đủ cổng P5: tự merge `COOK2_GATE="--auto R3"`. Còn lại: `COOK2_NO_MERGE=1 COOK2_GATE=--owner COOK2_REVIEWED=<sha> finish.sh …` cho cổng in `OK`, rồi trả lời chủ dự án **đúng lệnh** để tự chạy ở checkout chính (terminal hoặc phiên Claude thường, không phải phiên cook2): `scripts/merge-pr.sh <N> --owner --reviewed <sha>`. Chủ dự án báo đã merge (hoặc `tiếp tục`): kiểm `gh pr view <N> --json state` là `MERGED`, rồi `step=merged`. |
| `sửa #N: <yêu cầu>` | Codex sửa trên nhánh PR (không tính vào giới hạn 2 vòng), kiểm chứng và review lại. Đang `executor=claude` thì agent thực thi sửa (§6.3a). |
| `codex hết limit` (hoặc hết token, `chuyển sang claude`) | Chuyển sang agent Claude viết code từ phase đang làm hoặc kế tiếp (§6.3a); Codex đang chạy dở thì để nó thoát, phần đã viết giữ lại và agent làm tiếp. |
| `dùng codex` | Bỏ `executor=claude`, phase sau dùng lại `phase.sh`. |
| `đóng #N` | Đóng PR, kể cả PR xếp chồng trên nó. |
| `làm #<issue>` | Nhận issue làm thành task (§6). |
| `trạng thái` | Hàng đợi task và PR đang mở (`cook2-progress.sh status`). |
| `dừng` | Lưu state, in `COOK_RESULT: stopped`. |
| `tiếp tục` | Làm tiếp. |

"merge hết", "ok" không kèm số: **hỏi lại**. Sau mỗi lệnh, mỗi lần merge, mỗi lần dừng, trả lời theo mẫu **"Việc bạn cần làm tiếp"**: (1) PR chờ theo thứ tự cha → con; (2) PR nào merge được ngay, PR nào chờ PR cha; (3) câu hỏi còn mở kèm phương án; (4) **đúng lệnh cần gõ tiếp** kèm link PR.
Khi hàng chờ đổi, gửi **một dòng khuôn cố định**: `cook2 <target>: chờ bạn N PR (#a ← #b), M câu hỏi` (không kèm nội dung).
