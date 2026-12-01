---
name: architecture
description: Viết hoặc cập nhật tài liệu kiến trúc spamkt (thành phần, luồng dữ liệu, triển khai, quyết định/ADR) trong docs/plan/architecture.md và docs/plan/adr/. Dùng khi user hỏi về kiến trúc, chọn thư viện, cấu trúc apps/, luồng tin nhắn, deploy.
---

# Kiến trúc hệ thống

Nguồn: brief §2 (stack đề xuất), §3 (rủi ro zca), §4 (multi-tenant), §6 (luồng chat), §13 (phi chức năng), §14 (lộ trình).

## Đã chốt — không đề xuất thay khi chưa có lý do mới

Bảng "Quyết định" trong `docs/plan/architecture.md` §8 (TypeScript monorepo, NestJS, Drizzle + RLS, BullMQ, Redis Stream, Socket.IO, gateway Zalo riêng, Next.js PWA). Muốn đổi: viết `docs/plan/adr/NNNN-<tên>.md` (Bối cảnh · Phương án · Quyết định · Hệ quả), cập nhật bảng, và PR đó là R3 chờ chủ dự án.

## Nguyên tắc phải thể hiện

- Ranh giới `MessagingChannel`: lõi không biết zca-js; chừa `zalo_oa`.
- Không mất tin: stream bền, `XACK` sau commit, chống trùng, bù tin khi reconnect.
- Mọi tin gửi qua hàng đợi theo tài khoản có rate limit và ưu tiên.
- RLS + `withTenant` cho mọi đường truy cập, kể cả job và gateway.
- Audit log và sự kiện miền qua outbox cùng transaction.
- Phase 2 (mobile, FCM/APNs, bán hàng tại quầy + giá vốn, Zalo OA) gắn vào không phải sửa lõi; kho đầy đủ trừ bán hàng làm ở S8 (Q-74).
- Dữ liệu và server ở Việt Nam.
