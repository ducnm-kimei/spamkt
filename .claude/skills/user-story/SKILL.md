---
name: user-story
description: Viết user story + tiêu chí nghiệm thu cho một module của spamkt (chat Zalo, CRM khách, đặt lịch, ca làm, campaign, phân quyền…), lưu vào docs/plan/user-stories/. Dùng khi user yêu cầu viết/cập nhật user story, acceptance criteria, backlog cho một module.
---

# Viết user story

Tài liệu gốc: `docs/brief/brief-spa-marketing-2026-10-17.md`. Đọc mục brief tương ứng trước khi viết. Không bịa yêu cầu ngoài brief; thiếu thông tin thì ghi vào mục "Câu hỏi mở" của file.

## Mã module

| Mã | Module | Brief |
| --- | --- | --- |
| TEN | Tenant, cơ sở, user, đăng nhập, RBAC + custom role | §4, §5 |
| ADM | Super Admin: tạo tenant, gói cước theo số cơ sở, sức khỏe phiên Zalo | §4 |
| CH | Kết nối tài khoản Zalo, phiên, sức khỏe kết nối | §3, §4, §6 |
| INB | Hộp chat: nhận/gửi, chỉ định, ghi chú, quick reply, SLA | §6 |
| PUSH | PWA, Web Push, onboarding cài đặt, giờ im lặng | §6 |
| CUS | Hồ sơ khách hàng, identities, gộp trùng, dữ liệu da/sức khỏe, consent, import/export, segment | §7 |
| BKG | Đặt lịch qua link, duyệt, trạng thái, nhắc lịch, tại spa | §8 |
| SHF | Ca làm, khả dụng, kỹ năng, tài nguyên, lưới lịch | §9 |
| CMP | Campaign: broadcast, sự kiện, drip, tái kích hoạt, báo cáo | §10 |
| INV | Kho (Phase 1 chỉ schema + API skeleton) | §11 |
| AUD | Audit log | §5, §13 |

## File đầu ra

Mỗi module một file `docs/plan/user-stories/<MÃ>-<tên-ngắn>.md`. File đã có thì cập nhật, giữ nguyên ID đã cấp.

```markdown
# <MÃ> — <Tên module>

Brief: §x · Phase: 1

## US-<MÃ>-01: <tiêu đề ngắn>

**Là** <vai trò ở §5: Chủ sở hữu / Quản lý / Bác sỹ / Sale / KTV / Khách / Super Admin>, **tôi muốn** <hành động>, **để** <giá trị>.

**Tiêu chí nghiệm thu**
- [ ] Given <bối cảnh> When <hành động> Then <kết quả đo được>

**Ghi chú:** quyền + phạm vi (`module.action`, all/branch/assigned/own), dữ liệu nhạy cảm, audit log, realtime/push.
**Ưu tiên:** Must / Should / Could · **Ước lượng:** S / M / L

## Câu hỏi mở
```

## Checklist cho mỗi story

- Vai trò là một trong các vai trò §5; nêu quyền `module.action` và phạm vi.
- Tiêu chí kiểm thử được: con số, trạng thái, thông báo cụ thể.
- Story gửi tin phải đi qua hàng đợi theo tài khoản và nêu mức ưu tiên (skill `zalo-channel`).
- Story chạm dữ liệu da/sức khỏe, SĐT đầy đủ, xuất danh sách phải có tiêu chí về quyền riêng và audit log.
- Story realtime/push nêu rõ ai nhận (chỉ người có quyền).
- Không đưa tính năng Phase 2 vào story Phase 1; cần chừa chỗ thì ghi trong "Ghi chú".
