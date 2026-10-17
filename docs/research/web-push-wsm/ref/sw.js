/* WorkshopMan — Web Push cho cả hai mảng (WorkshopMan + Workshop Connect). Scope '/', phục vụ từ public/. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

/*
 * CÁI GÌ LẤY TỪ PAYLOAD, CÁI GÌ KHÔNG.
 *
 * Bản đầu (R4) đóng cứng cả tiêu đề lẫn nội dung ở file này. Ngày 2026-09-22 chủ sản phẩm
 * yêu cầu câu THẬT hiện trên màn khoá thay cho "Bạn có một thông báo mới từ WorkshopMan",
 * nên nhánh WorkshopMan nay đọc `p.b`. Ranh giới mới, viết rõ để đừng ai nới thêm:
 *
 *   TIÊU ĐỀ WSM — vẫn đóng cứng.
 *   NỘI DUNG  — CẢ HAI nhánh lấy từ payload, qua `safeText()`: phải là chuỗi, mọi khoảng
 *               trắng gộp thành một dấu cách, cắt ở WSM_BODY_MAX. Nhánh WSC mở ra sau nhánh
 *               WSM vài giờ, cùng ngày, khi chủ sản phẩm thấy nhánh WSM chạy — kèm theo đó
 *               là tên khách và tin nhắn của họ hiện trên màn khoá.
 *   TIÊU ĐỀ WSC — tên người gửi, cũng từ payload. Tiêu đề WSM thì vẫn là hằng số: một thông
 *               báo nghiệp vụ không có "người gửi".
 *   ĐƯỜNG ĐI  — KHÔNG BAO GIỜ từ payload. `notificationclick` tự dựng lấy. Đây là nửa quan
 *               trọng nhất của R4 và nó không đổi: một payload giả mạo không thể trỏ người
 *               dùng sang nguồn gốc khác.
 *   `p.k`     — so khớp danh sách trắng, không bao giờ vẽ ra.
 *   `roomId`  — ép về số.
 *
 * Còn chuyện "ai có khoá của một đăng ký thì viết được lên màn khoá": không đúng như bản
 * đầu viết. Trình duyệt gắn đăng ký với VAPID public key của mình lúc `subscribe()`, và
 * dịch vụ đẩy từ chối mọi lời đẩy không ký bằng private key tương ứng — nên muốn viết lên
 * màn khoá đó vẫn phải có VAPID_PRIVATE_KEY, mà ai có nó thì đã sở hữu cả kênh này rồi.
 * Cái giá thật của thay đổi này là người đứng cạnh đọc được câu trên màn khoá, và đó là
 * quyết định của chủ sản phẩm.
 *
 * `wsmBody()` vẫn dọn lại payload dù chính máy chủ của mình viết ra nó: file này không tin
 * payload, và đó là tính chất nên giữ kể cả khi nguồn đang lành.
 */
/*
 * Chữ do chủ sản phẩm chốt lại ngày 2026-09-19, thay cho `Workshop Connect` / `Có tin nhắn mới`
 * của R4 bản đầu.
 *
 * Dòng thứ ba trong thông báo — tên ứng dụng trên iOS, tên miền trên Chrome — KHÔNG phải do
 * đoạn này in ra và KHÔNG tắt được: nền tảng luôn tự gắn nguồn gốc của thông báo, và không có
 * API nào của Web Push chạm tới nó. Thứ duy nhất đổi được là chữ trên dòng đó, qua
 * `short_name` trong `manifest.webmanifest`.
 */
const WSC_TITLE = 'workshopman.vn';
const WSC_BODY = 'Có một tin nhắn mới';

/*
 * Chữ của WorkshopMan, chủ sản phẩm chốt ngày 2026-09-21. Dòng thứ ba (tên app trên iOS, tên
 * miền trên Chrome) vẫn do nền tảng vẽ và không tắt được — xem ghi chú ở đầu file.
 */
const WSM_TITLE = 'workshopman.vn';
/* Câu dự phòng: dùng khi payload không mang nội dung (công việc cũ còn trong hàng đợi, hoặc
   `content` của bản ghi rỗng/hỏng). Đúng bằng hành vi trước 2026-09-22. */
const WSM_BODY = 'Bạn có một thông báo mới từ WorkshopMan';
/* Khớp với WSM_PUSH_BODY_MAX / WSC_PUSH_TEXT_MAX phía máy chủ. Cắt hai lần là cố ý: máy chủ
   cắt để payload không vượt trần ~4KB sau mã hoá, còn ở đây cắt vì file này không tin
   payload — kể cả khi payload do chính máy chủ của mình viết ra. */
const WSM_BODY_MAX = 120;

/**
 * Dọn một chuỗi đến từ payload, hoặc trả `null` nếu không dùng được.
 *
 * Gộp mọi khoảng trắng — kể cả xuống dòng — thành một dấu cách: xuống dòng trong tiêu đề
 * hay nội dung cho phép dựng một thông báo trông như hai, hoặc đẩy câu thật ra khỏi vùng
 * nhìn thấy trên màn khoá.
 *
 * Không phải chuỗi thì `null`, để nơi gọi rơi về hằng số — chứ không bao giờ vẽ ra
 * "undefined" hay "[object Object]".
 */
function safeText(raw) {
  if (typeof raw !== 'string') return null;
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  return flat.length > WSM_BODY_MAX ? flat.slice(0, WSM_BODY_MAX - 1) + '…' : flat;
}

/** Nội dung nhánh WorkshopMan: `content` của thông báo, hoặc câu dự phòng. */
function wsmBody(p) {
  return safeText(p && p.b) || WSM_BODY;
}

/**
 * Tiêu đề nhánh Workshop Connect: TÊN NGƯỜI GỬI (`message.dName`), chủ sản phẩm chốt
 * 2026-09-22. Dòng "from <tên app>" bên dưới là do nền tảng tự vẽ, không tắt được — xem ghi
 * chú ở đầu file.
 */
function wscTitle(p) {
  return safeText(p && p.t) || WSC_TITLE;
}

/** Nội dung nhánh Workshop Connect: chính tin nhắn, hoặc nhãn loại tin, hoặc câu dự phòng. */
function wscBody(p) {
  return safeText(p && p.b) || WSC_BODY;
}

function safeRoomId(p) {
  const n = Number(p && p.roomId);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * So khớp danh sách trắng, không phải đọc chuỗi.
 *
 * `p.k` KHÔNG BAO GIỜ được hiển thị. Nó chỉ chọn giữa hai hằng số đã viết sẵn trong file này,
 * nên một payload giả mạo nhiều nhất là chọn nhầm một trong hai câu có sẵn — chứ không viết
 * được câu thứ ba. Đây là cùng một tính chất mà cả file này dựa vào, chỉ mở rộng ra hai mảng.
 */
function isWsm(p) {
  return !!p && p.k === 'wsm';
}

self.addEventListener('push', (event) => {
  let p = {};
  try {
    p = event.data ? event.data.json() : {};
  } catch (_) {
    p = {};
  }
  if (isWsm(p)) {
    event.waitUntil(
      self.registration.showNotification(WSM_TITLE, {
        body: wsmBody(p),
        icon: '/icons/wsm-192.png',
        badge: '/icons/wsm-192.png',
        /*
         * Một thẻ duy nhất cho cả mảng WSM: Chrome gộp thay vì xếp chồng. iOS không gộp gì
         * cả (đã đo trên iPhone 14 Pro / iOS 27 ngày 2026-09-18), nên thứ thật sự chặn bão
         * thông báo là cooldown phía máy chủ — đây chỉ là phần thưởng thêm.
         */
        tag: 'wsm-noti',
        renotify: true,
        // Cờ thuần boolean, KHÔNG phải URL: `notificationclick` tự dựng lấy đường đi.
        data: { wsm: true },
      }),
    );
    return;
  }

  const roomId = safeRoomId(p);
  /*
   * `tag` is set per room so Chrome replaces rather than stacks. It buys NOTHING on iOS:
   * measured on iPhone 14 Pro / iOS 27 on 2026-09-18, five pushes sharing one tag produced
   * five notifications, and an explicit getNotifications({tag}) + close() before showing
   * did not collapse them either (four spaced 4s apart still landed as four). So the
   * one-per-conversation behaviour comes from the SERVER cooldown; this is only a bonus
   * where the platform honours it. Do not add the getNotifications dance back — it was
   * measured dead on iOS and is redundant on Chrome.
   */
  event.waitUntil(
    self.registration.showNotification(wscTitle(p), {
      body: wscBody(p),
      icon: '/icons/wsm-192.png',
      badge: '/icons/wsm-192.png',
      tag: roomId ? `wsc-room-${roomId}` : 'wsc-room',
      renotify: true,
      data: { roomId },
    }),
  );
});

/*
 * Mở một đường ĐÃ ĐƯỢC DỰNG SẴN, dùng chung cho cả hai mảng.
 *
 * Tách ra để hai nhánh không thể lệch nhau về sau: bên nào cũng phải đi qua đúng một chỗ, và
 * chỗ đó chỉ nhận một chuỗi do chính file này dựng. Reuse cửa sổ đang mở khi có — `navigate()`
 * giữ nguyên phiên đăng nhập và hạ cánh đúng màn.
 */
function openTarget(target) {
  return self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then((list) => {
      for (const c of list) {
        if ('focus' in c) return c.navigate(target).then((x) => (x ? x.focus() : null));
      }
      return self.clients.openWindow(target);
    });
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  /*
   * Thông báo WorkshopMan: đích là `/?src=wsm`, KHÔNG phải `/` trần.
   *
   * `AppLaunchGate.decideLaunchTarget()` có luật "lần mở mới tại `/`, mảng đã nhớ là `wsc`
   * ⇒ sang `/zalo`". Thiếu dấu này thì nhân viên nào từng mở Workshop Connect sẽ bị ném
   * thẳng sang màn chat khi chạm thông báo WorkshopMan. `usePathname()` không mang query nên
   * đầu kia của luật phải nhận thêm `launchSearch` — xem `AppLaunchGate.tsx`.
   *
   * Chuỗi dựng tại chỗ từ hằng số, cùng gốc theo cấu trúc. Không bao giờ lấy URL từ payload:
   * lý do đầy đủ nằm ở khối chú thích ngay dưới.
   */
  if (event.notification.data && event.notification.data.wsm === true) {
    const wsmTarget = new URL('/?src=wsm', self.location.origin).href;
    event.waitUntil(openTarget(wsmTarget));
    return;
  }

  /*
   * The URL is BUILT here from a number. It is never taken from the payload.
   *
   * An earlier draft did `data.url || '/zalo'` and handed that to clients.openWindow(),
   * which accepts an absolute URL to ANY origin — and openWindow is precisely the branch
   * that runs in this feature's target scenario: app closed, phone locked, no window for
   * matchAll to find. matchAll filters the SOURCE clients; it constrains nothing about the
   * destination.
   *
   * Left that way, a notification badged "Workshop Connect" would open an attacker's page
   * inside the iOS standalone shell, which has NO ADDRESS BAR — ideal conditions for a
   * fake WorkshopMan login. Passing roomId as a number and building the path locally
   * removes the whole class.
   */
  const roomId = event.notification.data && event.notification.data.roomId;
  const path =
    Number.isSafeInteger(roomId) && roomId > 0 ? `/zalo?roomId=${roomId}` : '/zalo';
  const target = new URL(path, self.location.origin).href; // same-origin by construction
  event.waitUntil(openTarget(target));
});

/*
 * No `fetch` handler, deliberately. Offline caching is out of scope for this round: a
 * service worker serving a stale Next.js bundle produces a class of bug far harder to
 * diagnose than the benefit is worth, and nothing about Web Push needs it.
 */
