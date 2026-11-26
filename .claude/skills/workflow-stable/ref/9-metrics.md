# cook2 §9: số đo và báo cáo cuối

Phần của `.claude/skills/workflow-stable/SKILL.md` (phần số đo của §9), tách ra để mỗi phiên chỉ nạp phần lõi; đọc file này **trước khi** làm bước đó. Luật giữ nguyên văn; mâu thuẫn thì theo thứ tự ưu tiên ở đầu SKILL.md.

## 9. Số đo bắt buộc (`<W>/metrics.md` mỗi task)

Ghi **số thật** ngay sau mỗi bước; không có thì `n/a` kèm lý do.

| Mục | Lấy từ |
| --- | --- |
| Giờ bắt đầu/kết thúc từng bước; thời gian chờ limit/mạng ghi riêng | `date -u +%FT%TZ`, `runner.log` |
| Token Claude từng phiên và agent con theo model | `.cook2/<target>/usage.md`, runner ghi khi đóng phiên |
| Token Codex từng phase | `phase.sh` in và ghi `tokens used`; phase do agent Claude viết (§6.3a): token agent đó, ghi `executor: claude` |
| Số PR, file, dòng, nhãn rủi ro | `gh pr view --json files,additions,deletions,labels` |
| Số vòng sửa; số phát hiện từng nhóm; lỗi kế hoạch hay thực thi | §6.5 |
| Kiểm chứng/local CI đạt ngay lần đầu? Số lần đỏ | §6.4, `finish.sh` |
| Đạt tiêu chí xong (x/y); phần ngoài phạm vi | §6.5 bước 3 |
| Số lần chủ dự án phải can thiệp | hội thoại |

**Báo cáo cuối** (tiếng Việt đơn giản): PR và trạng thái; bảng thời gian và token theo bước; vòng sửa và chất lượng phát hiện; so với baseline 3–5 PR gần nhất của `/cook` cùng cỡ và rủi ro (token luồng cũ không đo được thì ghi rõ ước lượng hoặc `n/a`); nhận định thẳng: nhanh/chậm, rẻ/đắt, chất lượng khác ở đâu, **có đáng dùng không và dưới điều kiện nào**; giới hạn của phép so sánh.
