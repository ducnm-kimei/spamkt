"use client";

import { useCallback, useEffect, useState } from "react";

import {
  useLazyGetWscPushPublicKeyQuery,
  useSubscribeWscPushMutation,
  useUnsubscribeWscPushMutation,
} from "@/network/zalo/wsc-push-api";

import { detectPushSupport, PushSupport } from "./push-support";

const SW_PATH = "/sw.js";

/**
 * Khoảng cách tối thiểu giữa hai lần hỏi máy chủ xem `sw.js` có bản mới không.
 *
 * Mỗi lần `update()` là một lời gọi HTTP tới `/sw.js`. Người dùng chuyển qua lại giữa các
 * app hàng chục lần một giờ, nên không có trần này thì mỗi lần liếc màn hình là một request.
 */
const SW_UPDATE_MIN_GAP_MS = 60_000;

/** Lần cuối đã hỏi. Ở CẤP MODULE: `useWscPush` được gọi ở nhiều nơi cùng lúc (hộp thoại mời,
 *  công tắc trong Cài đặt xưởng, `useLogout` trong mọi drawer), và mỗi nơi giữ mốc riêng thì
 *  trần ở trên nhân lên theo số nơi gọi. */
let lastSwUpdateAt = 0;

/**
 * Đi hỏi bản mới của service worker khi app quay lại foreground.
 *
 * **Vì sao cần.** iOS chỉ đi lấy `sw.js` mới khi trang ĐIỀU HƯỚNG thật sự. Mở lại app từ nền
 * thì trang được khôi phục từ ảnh chụp — không điều hướng, không kiểm tra, worker cũ sống
 * tiếp. Đo được hai lần trong cùng một ngày (2026-09-22): lần đầu khiến `syncSubscription`
 * không chạy nên endpoint không đổi chủ, lần sau khiến thông báo Workshop Connect vẫn in
 * chữ cũ dù máy chủ đã gửi đúng tên người gửi và nội dung tin trong payload.
 *
 * `visibilitychange` là sự kiện DUY NHẤT bắn khi app từ nền quay lại mà React không remount.
 * `update()` tự nó không ép worker mới chạy ngay — nhưng `sw.js` đã có `skipWaiting()` +
 * `clients.claim()`, nên tải về xong là bản mới nhận việc luôn.
 *
 * Im lặng khi hỏng: đây là việc dọn nền, không phải thao tác người dùng yêu cầu.
 */
function useSwUpdateOnResume(): void {
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }

    const check = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastSwUpdateAt < SW_UPDATE_MIN_GAP_MS) return;
      lastSwUpdateAt = now;
      navigator.serviceWorker
        .getRegistration(SW_PATH)
        .then((reg) => reg?.update())
        .catch(() => undefined);
    };

    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);
}

/** base64url -> Uint8Array, the shape pushManager.subscribe wants for the VAPID key. */
function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

export interface UseWscPush {
  support: PushSupport | null;
  enabled: boolean;
  busy: boolean;
  error: string | null;
  enable: () => Promise<boolean>;
  /** Gắn đăng ký sẵn có của trình duyệt vào tài khoản đang đăng nhập. */
  syncSubscription: () => Promise<boolean>;
  /** Gỡ đăng ký khỏi tài khoản đang đăng nhập, GIỮ nguyên đăng ký của trình duyệt. */
  detachFromAccount: () => Promise<boolean>;
  disable: () => Promise<boolean>;
}

export function useWscPush(): UseWscPush {
  useSwUpdateOnResume();

  const [support, setSupport] = useState<PushSupport | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [fetchPublicKey] = useLazyGetWscPushPublicKeyQuery();
  const [subscribeWscPush] = useSubscribeWscPushMutation();
  const [unsubscribeWscPush] = useUnsubscribeWscPushMutation();

  // Reflect the browser's own state on mount: a subscription survives a reload, so the
  // toggle has to read reality rather than assume "off".
  useEffect(() => {
    if (typeof window === "undefined") return;
    const s = detectPushSupport(window);
    setSupport(s);
    if (!s.ok) return;
    navigator.serviceWorker
      .getRegistration(SW_PATH)
      .then((reg) => reg?.pushManager.getSubscription())
      .then((sub) => setEnabled(!!sub))
      .catch(() => setEnabled(false));
  }, []);

  const enable = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const reg = await navigator.serviceWorker.register(SW_PATH, { scope: "/" });
      await navigator.serviceWorker.ready;

      /*
       * requestPermission() must be called from inside the user's tap, which is why this
       * lives in the toggle's handler and not in an effect. iOS refuses the prompt
       * otherwise, and refuses it SILENTLY — the promise resolves 'default' and nothing
       * appears, which is indistinguishable from the user dismissing it.
       */
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setError(permission === "denied" ? "denied" : "dismissed");
        return false;
      }

      const publicKey = await fetchPublicKey(undefined).unwrap();
      if (!publicKey) {
        // The server answers with an empty string when VAPID is not configured. Saying so
        // beats subscribing against an empty key, which throws an opaque DOMException.
        setError("not_configured");
        return false;
      }

      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      const json = sub.toJSON() as {
        endpoint?: string;
        keys?: { p256dh?: string; auth?: string };
      };
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        setError("bad_subscription");
        return false;
      }

      await subscribeWscPush({
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      }).unwrap();
      setEnabled(true);
      return true;
    } catch (e: any) {
      setError(e?.message || "failed");
      return false;
    } finally {
      setBusy(false);
    }
  }, [fetchPublicKey, subscribeWscPush]);

  /**
   * Gắn đăng ký SẴN CÓ của trình duyệt vào tài khoản ĐANG đăng nhập.
   *
   * **Lỗi mà hàm này vá, đã tái hiện trên dev 2026-09-21.** Đăng ký push thuộc về TRÌNH
   * DUYỆT, không thuộc về phiên đăng nhập, nhưng hàng trên máy chủ lại gắn với `accountId`
   * lấy từ token lúc bấm bật. Nên:
   *
   *   1. Máy này bật push lúc đang đăng nhập tài khoản A → máy chủ lưu (A, endpoint)
   *   2. Đăng xuất, đăng nhập tài khoản B trên CÙNG trình duyệt
   *   3. `pushManager.getSubscription()` vẫn trả về đăng ký cũ → công tắc hiện ĐANG BẬT và
   *      hộp thoại mời bật không hiện nữa
   *   4. Máy chủ chưa bao giờ nghe nói tới B. Mọi thông báo của B trả `no_subscription`
   *
   * Công tắc xanh, nhưng xanh cho người khác — và không có dấu hiệu nào cho người dùng.
   *
   * Gọi lại `subscribe` là an toàn và đúng ý đồ có sẵn: máy chủ chống trùng trên
   * `(accountId, endpoint)` chứ không phải `endpoint`, và chú thích của nó đã lường trước
   * "hai tài khoản trên một trình duyệt sinh hai hàng, mỗi người nhận một lần rung".
   *
   * KHÔNG gọi `requestPermission()`: quyền đã được cấp từ trước, nên hàm này chạy được
   * trong `useEffect` mà không cần cú chạm của người dùng. Im lặng tuyệt đối — hỏng thì
   * thôi, đây là việc sửa chữa nền, không phải thao tác người dùng yêu cầu.
   */
  const syncSubscription = useCallback(async (): Promise<boolean> => {
    try {
      const reg = await navigator.serviceWorker.getRegistration(SW_PATH);
      const sub = await reg?.pushManager.getSubscription();
      if (!sub) return false;
      const json = sub.toJSON() as {
        endpoint?: string;
        keys?: { p256dh?: string; auth?: string };
      };
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return false;
      await subscribeWscPush({
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      }).unwrap();
      setEnabled(true);
      return true;
    } catch {
      return false;
    }
  }, [subscribeWscPush]);

  /**
   * Gỡ máy này khỏi TÀI KHOẢN đang đăng nhập — dùng lúc đăng xuất.
   *
   * **Khác `disable()` ở đúng một điểm, và điểm đó quyết định trải nghiệm:** hàm này KHÔNG
   * gọi `sub.unsubscribe()`. Đăng ký push thuộc về TRÌNH DUYỆT chứ không thuộc về phiên
   * đăng nhập, nên giữ nó lại thì lần đăng nhập sau `syncSubscription()` (chạy lúc mở app)
   * tìm thấy và gắn vào tài khoản mới, im lặng, không cần cú chạm nào vì quyền trình duyệt
   * vẫn còn. Người dùng KHÔNG phải bật lại.
   *
   * Huỷ luôn đăng ký trình duyệt ở đây sẽ làm ngược lại: `getSubscription()` trả `null`,
   * `syncSubscription` không có gì để gắn, mà hộp thoại mời cũng không hiện lại nữa vì cờ
   * `wsm:push-asked` đã ghi từ đời trước — người dùng sẽ phải tự vào Cài đặt xưởng bật tay
   * mà không hiểu vì sao nó tắt.
   *
   * Nhờ vậy hai việc tách bạch: ĐĂNG XUẤT thì tạm ngưng, TỰ TAY TẮT công tắc (`disable()`,
   * có huỷ đăng ký trình duyệt) thì tắt hẳn và không tự bật lại sau khi đăng nhập.
   *
   * Phải gọi TRƯỚC khi huỷ phiên: máy chủ xác định chủ nhân của hàng bằng access token
   * hiện tại, token chết rồi thì lời gọi này bị từ chối và hàng ở lại — đúng cái nó sinh ra
   * để dọn. Im lặng khi hỏng: đăng xuất không được phép thất bại vì một việc phụ.
   */
  const detachFromAccount = useCallback(async (): Promise<boolean> => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return false;
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration(SW_PATH);
      const sub = await reg?.pushManager.getSubscription();
      if (!sub) return false;
      await unsubscribeWscPush({ endpoint: sub.endpoint }).unwrap();
      return true;
    } catch {
      return false;
    }
  }, [unsubscribeWscPush]);

  const disable = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const reg = await navigator.serviceWorker.getRegistration(SW_PATH);
      const sub = await reg?.pushManager.getSubscription();
      if (!sub) {
        setEnabled(false);
        return true;
      }
      const endpoint = sub.endpoint;
      /*
       * Tell the server FIRST, then drop the browser subscription. The other order can
       * leave a row the server will keep pushing to while the browser has already thrown
       * the key away — those pushes then fail with 404/410 and get cleaned up eventually,
       * but "eventually" means the user who just switched the toggle off still gets one.
       */
      await unsubscribeWscPush({ endpoint }).unwrap();
      await sub.unsubscribe();
      setEnabled(false);
      return true;
    } catch (e: any) {
      setError(e?.message || "failed");
      return false;
    } finally {
      setBusy(false);
    }
  }, [unsubscribeWscPush]);

  return {
    support,
    enabled,
    busy,
    error,
    enable,
    disable,
    syncSubscription,
    detachFromAccount,
  };
}
