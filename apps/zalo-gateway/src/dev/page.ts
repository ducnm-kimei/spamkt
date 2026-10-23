// The development QR and test-send page (S0-10i2), served by dev/server.ts as three static files
// under a strict CSP (no inline script or style, no external origin, no framing). The access token
// is pasted once and kept only in memory; the tab keeps its CSRF token in sessionStorage to reuse
// its session after a reload (#118). Every value from the server is shown with textContent; the QR
// only as a data:image/png URL whose base64 starts with the PNG signature. A send gets a fresh
// UUIDv7 key; only an explicit "Thử lại" of a retryable failure reuses it (the server counts the
// attempt); `unknown` is never resent. The button stays disabled while a send is in flight.

const HTML = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Zalo thử nghiệm (dev)</title><link rel="stylesheet" href="/app.css"></head>
<body><main>
<h1>Zalo thử nghiệm</h1>
<p class="note">Chỉ dùng trên máy phát triển với tài khoản Zalo thử nghiệm.</p>
<form id="login"><label>Mã truy cập (tệp dev-http-token)
<input id="token" type="password" autocomplete="off" required></label>
<button>Mở phiên</button><p id="loginMsg" role="alert"></p></form>
<section id="app" hidden>
<label>Tài khoản <select id="account"></select></label>
<p id="status" role="status"></p>
<figure id="qrBox" hidden><img id="qr" alt="Mã QR đăng nhập Zalo" width="240" height="240">
<figcaption id="qrTime"></figcaption></figure>
<form id="sendForm"><label>Loại hội thoại <select id="threadType">
<option value="user">Người dùng</option><option value="group">Nhóm</option></select></label>
<label>ID người nhận <input id="threadId" maxlength="64" required></label>
<label>Nội dung <textarea id="text" maxlength="4000" rows="3" required></textarea></label>
<button id="send">Gửi thử</button> <button id="retry" type="button" hidden>Thử lại</button>
</form><p id="result" role="status"></p>
</section></main><script src="/app.js"></script></body></html>
`;

const CSS = `body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#fff;color:#111}
main{max-width:36rem;margin:0 auto;padding:16px}label{display:block;margin:.75rem 0}
input,select,textarea,button{font:inherit;display:block;width:100%;box-sizing:border-box}
button{width:auto;display:inline-block;padding:.4rem 1rem;margin-top:.5rem}
.note{color:#555}#qr{image-rendering:pixelated;border:1px solid #ccc}
`;

const JS = `'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const say = (id, text) => void ($(id).textContent = text);
  const POLL_MS = 3000;
  const PNG = /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/;
  const STATES = { qr_required: 'Cần quét QR', connecting: 'Đang kết nối', connected: 'Đã kết nối',
    disconnected: 'Mất kết nối', taken_over: 'Phiên bị chiếm (Zalo Web mở ở nơi khác)',
    blocked: 'Bị chặn', idle: 'Chưa chạy', starting: 'Đang khởi động', running: 'Đang chạy',
    waiting: 'Chờ khởi động lại', terminal: 'Đã dừng hẳn', stopped: 'Đã dừng' };
  const label = (code) => STATES[code] || String(code);
  let csrf = null;
  try { csrf = sessionStorage.getItem('zaloDevCsrf'); } catch {}
  let poll = null, gen = 0, qrTick = null, qrAt = null, busy = false, retry = null;

  const api = async (method, path, body, auth) => {
    const headers = csrf ? { 'x-csrf-token': csrf } : {};
    if (auth) headers.authorization = 'Bearer ' + auth;
    if (body) headers['content-type'] = 'application/json';
    try {
      const res = await fetch(path, { method, headers, cache: 'no-store', credentials: 'same-origin',
        body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    } catch { return { status: 0, json: {} }; }
  };
  const uuid7 = () => {
    const b = crypto.getRandomValues(new Uint8Array(16));
    for (let i = 5, t = Date.now(); i >= 0; i--, t = Math.floor(t / 256)) b[i] = t % 256;
    b[6] = 0x70 | (b[6] & 15); b[8] = 0x80 | (b[8] & 63);
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
  };
  const signOut = (text) => {
    gen++; clearTimeout(poll); poll = null; clearQr(); csrf = null;
    try { sessionStorage.removeItem('zaloDevCsrf'); } catch {}
    $('app').hidden = true; $('login').hidden = false; say('loginMsg', text);
  };
  const clearQr = () => {
    clearInterval(qrTick); qrTick = null; qrAt = null;
    $('qr').removeAttribute('src'); $('qrBox').hidden = true; say('qrTime', '');
  };
  const showQr = async (id) => {
    const r = await api('GET', '/api/accounts/' + encodeURIComponent(id) + '/qr');
    const { image, expiresAt } = r.json;
    if (r.status !== 200 || typeof image !== 'string' || !PNG.test(image)) return clearQr();
    const end = Date.parse(expiresAt);
    if (!(end > Date.now())) return clearQr();
    $('qr').src = 'data:image/png;base64,' + image; $('qrBox').hidden = false; qrAt = expiresAt;
    clearInterval(qrTick);
    const tick = () => {
      const left = Math.ceil((end - Date.now()) / 1000);
      if (left <= 0) return clearQr();
      say('qrTime', 'Mã QR hết hạn sau ' + left + ' giây. Quét bằng app Zalo trên điện thoại.');
    };
    tick(); qrTick = setInterval(tick, 1000);
  };
  const refresh = async () => {
    const g = ++gen; // a newer refresh or a sign-out ends this loop
    clearTimeout(poll); poll = null;
    const r = await api('GET', '/api/accounts');
    if (g !== gen) return;
    if (r.status === 401 || r.status === 403) return signOut('Phiên đã hết, nhập lại mã truy cập.');
    if (r.status !== 200 || !Array.isArray(r.json.accounts)) {
      clearQr();
      return say('status', 'Dừng cập nhật trạng thái (' + (r.json.code || r.status) + '). Tải lại trang để thử lại.');
    }
    const select = $('account');
    if (!select.options.length) for (const a of r.json.accounts) {
      const o = document.createElement('option');
      o.value = o.textContent = String(a.channelAccountId); select.append(o);
    }
    const a = r.json.accounts.find((x) => x.channelAccountId === select.value);
    if (!a) return say('status', 'Chưa cấu hình tài khoản Zalo nào.');
    say('status', 'Trạng thái: ' + label(a.state) + (a.session ? ' · Phiên: ' + label(a.session) : '') +
      (a.reason ? ' · Lý do: ' + a.reason : ''));
    if (!a.qrExpiresAt || a.session === 'connected') clearQr();
    else if (a.qrExpiresAt !== qrAt) await showQr(a.channelAccountId);
    if (g === gen) poll = setTimeout(refresh, POLL_MS);
  };
  const start = () => {
    $('login').hidden = true; $('app').hidden = false; say('loginMsg', '');
    void refresh();
  };

  $('login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = $('token').value.trim(); $('token').value = '';
    const r = await api('POST', '/api/session', null, token);
    if (r.status !== 200 || typeof r.json.csrfToken !== 'string')
      return say('loginMsg', 'Không mở được phiên (' + (r.json.code || r.status) + ').');
    csrf = r.json.csrfToken;
    try { sessionStorage.setItem('zaloDevCsrf', csrf); } catch {}
    start();
  });
  $('account').addEventListener('change', () => {
    clearQr(); retry = null; $('retry').hidden = true; say('result', '');
    void refresh();
  });

  const SENT_TEXT = { sent: 'Đã gửi.',
    unknown: 'Không rõ kết quả — không tự gửi lại; kiểm tra trên điện thoại.' };
  const send = async (body, attempt) => {
    busy = true; $('send').disabled = true; $('retry').hidden = true; retry = null;
    say('result', 'Đang gửi qua hàng đợi (lần thử ' + (attempt + 1) + ')…');
    const id = encodeURIComponent($('account').value);
    const r = await api('POST', '/api/accounts/' + id + '/send', body);
    busy = false; $('send').disabled = false;
    const j = r.json;
    if (r.status === 200 && SENT_TEXT[j.status]) return say('result', SENT_TEXT[j.status]);
    // Never sent, or the reply was lost: the same key again is safe (the server keeps its outcome).
    const again = (r.status === 200 && j.retryable === true) || r.status === 0 || r.status === 503;
    if (again) { retry = { body, attempt }; $('retry').hidden = false; }
    if (r.status === 401 || r.status === 403) signOut('Phiên đã hết, nhập lại mã truy cập.');
    say('result', 'Gửi thất bại (' + (j.error || j.code || 'mạng') + '). ' +
      (again ? 'Có thể bấm "Thử lại" (cùng tin, không gửi trùng).' : 'Không thử lại tin này.'));
  };
  $('sendForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) return;
    void send({ idempotencyKey: uuid7(), threadType: $('threadType').value,
      threadId: $('threadId').value.trim(), text: $('text').value }, 0);
  });
  $('retry').addEventListener('click', () => {
    if (!busy && retry) void send(retry.body, retry.attempt + 1);
  });
  if (csrf) start();
})();
`;

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  'img-src data:',
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** On every response of the dev server, with no-store and nosniff (handle()). */
export const PAGE_HEADERS = Object.freeze({
  'content-security-policy': CSP,
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
});

export interface PageAsset {
  readonly type: string;
  readonly body: string;
}
export const PAGES: Readonly<Record<'html' | 'js' | 'css', PageAsset>> = Object.freeze({
  html: { type: 'text/html; charset=utf-8', body: HTML },
  js: { type: 'text/javascript; charset=utf-8', body: JS },
  css: { type: 'text/css; charset=utf-8', body: CSS },
});
