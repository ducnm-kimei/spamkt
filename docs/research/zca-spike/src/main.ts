// Zalo personal-account session — S0 spike from workshopman-crm (reference only; see docs/research/zca-spike/REPORT.md).
//
// One process = one Zalo account. Logs in by QR (or saved credentials), listens
// with selfListen so messages typed on the phone are captured too, writes every
// event as JSON lines, and exposes a small local page + API to run the spike
// checklist in src/zalo-session/README.md. Use a TEST Zalo account only.
//
// Not production code: no tenant, no CRM contract yet. The normalized event shape
// below is the draft of ADR 0007's InboundEvent.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { LoginQRCallbackEventType, ThreadType, Zalo, type API, type Credentials } from "zca-js";

const DATA_DIR = process.env.DATA_DIR ?? "/data";
const PORT = Number(process.env.PORT ?? 8080);
const SEND_MIN_INTERVAL_MS = Number(process.env.SEND_MIN_INTERVAL_MS ?? 5000);
const SEND_MAX_PER_HOUR = Number(process.env.SEND_MAX_PER_HOUR ?? 20);
const LOOKUP_MAX_PER_HOUR = Number(process.env.LOOKUP_MAX_PER_HOUR ?? 10);

const CREDS_PATH = join(DATA_DIR, "credentials.json");
const EVENTS_PATH = join(DATA_DIR, "events.jsonl");
mkdirSync(DATA_DIR, { recursive: true });

type Status = "starting" | "qr_required" | "qr_scanned" | "connected" | "disconnected" | "error";
const state: {
  status: Status;
  detail: string;
  qrImage: string | null;
  account: { uid: string; name: string } | null;
  startedAt: string;
} = { status: "starting", detail: "", qrImage: null, account: null, startedAt: new Date().toISOString() };

let api: API | null = null;
// msgIds returned by our own sendMessage: their echo arrives as isSelf and must
// not be shown twice. Anything else that isSelf was typed on another device.
const sentByCrm = new Set<string>();
// Zalo can deliver the echo of our own send BEFORE sendMessage resolves (seen in
// the spike: echo 1 ms earlier), so self messages that arrive while a send is in
// flight are held briefly and classified once the send has returned its msgId.
let sendsInFlight = 0;
const ECHO_HOLD_MS = 3000;
// The listener does not come back by itself after an abnormal close (seen in the
// spike: code 1006 overnight, no reconnect). Exit and let Docker restart us; the
// saved session logs back in without a QR.
const RESTART_DELAY_MS = Number(process.env.RESTART_DELAY_MS ?? 10000);
// zca-js pings the socket but never checks for an answer, so after a network
// outage the socket can be dead while still "connected" (seen in the spike: 5 min
// outage, nothing received afterwards, no close event). Probe liveness through the
// same socket: ask for recent history and expect an old_messages reply.
const PROBE_EVERY_MS = Number(process.env.PROBE_EVERY_MS ?? 60000);
const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS ?? 20000);
let lastSocketReply = Date.now();
const recent: unknown[] = [];

function log(event: string, data: Record<string, unknown> = {}) {
  const line = { at: new Date().toISOString(), event, ...data };
  recent.push(line);
  if (recent.length > 200) recent.shift();
  appendFileSync(EVENTS_PATH, JSON.stringify(line) + "\n");
  console.log(JSON.stringify({ at: line.at, event, status: state.status }));
}

function setStatus(status: Status, detail = "") {
  state.status = status;
  state.detail = detail;
  log("status", { status, detail });
}

// ---------- normalization (draft InboundEvent, ADR 0007) ----------
type AnyMessage = { type: number; threadId: string; isSelf: boolean; data: Record<string, any> };

function summarizeContent(content: unknown) {
  if (typeof content === "string") return { text: content };
  if (content && typeof content === "object") {
    const c = content as Record<string, unknown>;
    return {
      text: typeof c.title === "string" ? c.title : null,
      attachment: { href: c.href ?? null, thumb: c.thumb ?? null, description: c.description ?? null, params: c.params ?? null },
    };
  }
  return {};
}

function normalize(m: AnyMessage) {
  const d = m.data;
  const msgId = String(d.msgId ?? "");
  return {
    provider: "zalo_personal",
    externalEventId: msgId,
    cliMsgId: String(d.cliMsgId ?? ""),
    threadType: m.type === ThreadType.Group ? "group" : "user",
    threadId: m.threadId,
    senderUid: String(d.uidFrom ?? ""),
    senderName: d.dName ?? null,
    direction: m.isSelf ? "outbound" : "inbound",
    origin: m.isSelf ? (sentByCrm.has(msgId) ? "crm" : "other_device") : "customer",
    msgType: d.msgType ?? null,
    ts: d.ts ? new Date(Number(d.ts)).toISOString() : null,
    quoteMsgId: d.quote?.globalMsgId ? String(d.quote.globalMsgId) : null,
    ...summarizeContent(d.content),
  };
}

// ---------- rate limiting (protects the account; ADR 0007 / US-CH-06) ----------
function limiter(maxPerHour: number, minIntervalMs = 0) {
  const stamps: number[] = [];
  return () => {
    const now = Date.now();
    while (stamps.length && now - stamps[0] > 3_600_000) stamps.shift();
    if (stamps.length >= maxPerHour) return `limit ${maxPerHour}/hour reached`;
    if (minIntervalMs && stamps.length && now - stamps[stamps.length - 1] < minIntervalMs)
      return `wait ${Math.ceil((minIntervalMs - (now - stamps[stamps.length - 1])) / 1000)}s between sends`;
    stamps.push(now);
    return null;
  };
}
const sendGate = limiter(SEND_MAX_PER_HOUR, SEND_MIN_INTERVAL_MS);
const lookupGate = limiter(LOOKUP_MAX_PER_HOUR);

// ---------- session ----------
const zalo = new Zalo({ selfListen: true, checkUpdate: false, logging: false });

async function login(): Promise<API> {
  if (existsSync(CREDS_PATH)) {
    try {
      const creds = JSON.parse(readFileSync(CREDS_PATH, "utf8")) as Credentials;
      setStatus("starting", "logging in with saved credentials");
      return await zalo.login(creds);
    } catch (err) {
      log("saved_credentials_failed", { error: String(err) });
    }
  }
  setStatus("qr_required", "scan the QR with the TEST Zalo account");
  return zalo.loginQR({}, (event) => {
    switch (event.type) {
      case LoginQRCallbackEventType.QRCodeGenerated:
        state.qrImage = event.data.image;
        setStatus("qr_required", "QR generated");
        break;
      case LoginQRCallbackEventType.QRCodeExpired:
        state.qrImage = null;
        setStatus("qr_required", "QR expired, generating a new one");
        event.actions.retry();
        break;
      case LoginQRCallbackEventType.QRCodeScanned:
        state.qrImage = null;
        setStatus("qr_scanned", `scanned by ${event.data.display_name}; confirm on the phone`);
        break;
      case LoginQRCallbackEventType.QRCodeDeclined:
        setStatus("qr_required", "declined on the phone");
        event.actions.retry();
        break;
      case LoginQRCallbackEventType.GotLoginInfo:
        // Cookie == account access. Production stores it encrypted (channel_accounts.credentials_enc).
        writeFileSync(CREDS_PATH, JSON.stringify(event.data));
        chmodSync(CREDS_PATH, 0o600);
        log("credentials_saved");
        break;
    }
  });
}

async function start() {
  try {
    api = await login();
    state.qrImage = null;
    const uid = api.getOwnId();
    let name = uid;
    try {
      const info = await api.fetchAccountInfo();
      name = (info as any)?.profile?.displayName ?? (info as any)?.displayName ?? uid;
    } catch {}
    state.account = { uid, name };

    const l = api.listener;
    l.on("connected", () => {
      setStatus("connected");
      // Abnormal closes happen (1006 after 35 min to 7 h in the spike); always ask
      // for recent history on connect so messages from the gap are not lost.
      // Duplicates are expected: production drops them via inbound_events.
      setTimeout(() => {
        l.requestOldMessages(ThreadType.User);
        log("backfill_requested", { threadType: "user" });
      }, 2000);
    });
    l.on("disconnected", (code, reason) => setStatus("disconnected", `code ${code} ${reason}`));
    l.on("closed", (code, reason) => {
      const takenOver = code === 3000 || code === 3003;
      setStatus("disconnected", `closed code ${code} ${reason}${takenOver ? " (another web session took over — Zalo Web open?)" : ""}`);
      // Taken over by another web session: restarting would just fight it. Wait for a human.
      if (!takenOver) {
        log("restart_scheduled", { inMs: RESTART_DELAY_MS });
        setTimeout(() => process.exit(1), RESTART_DELAY_MS);
      }
    });
    l.on("error", (err) => log("listener_error", { error: String(err) }));
    l.on("message", (m) => {
      const record = () => log("message", { normalized: normalize(m as AnyMessage), raw: m });
      if ((m as AnyMessage).isSelf && sendsInFlight > 0) setTimeout(record, ECHO_HOLD_MS);
      else record();
    });
    l.on("old_messages", (msgs, type) => {
      lastSocketReply = Date.now();
      log("old_messages", { threadType: type, count: msgs.length, normalized: msgs.map((m) => normalize(m as AnyMessage)) });
    });
    setInterval(() => {
      if (state.status !== "connected") return;
      const sentAt = Date.now();
      l.requestOldMessages(ThreadType.User);
      setTimeout(() => {
        if (lastSocketReply < sentAt) {
          setStatus("disconnected", `liveness probe unanswered for ${PROBE_TIMEOUT_MS / 1000}s (dead socket)`);
          log("restart_scheduled", { inMs: 0, reason: "dead_socket" });
          process.exit(1);
        }
      }, PROBE_TIMEOUT_MS);
    }, PROBE_EVERY_MS);
    l.on("undo", (u) => log("undo", { raw: u }));
    l.on("reaction", (r) => log("reaction", { raw: r }));
    l.on("seen_messages", (s) => log("seen_messages", { raw: s }));
    l.on("delivered_messages", (d) => log("delivered_messages", { raw: d }));
    l.on("friend_event", (f) => log("friend_event", { raw: f }));
    l.on("group_event", (g) => log("group_event", { raw: g }));
    l.start({ retryOnClose: true });
  } catch (err) {
    setStatus("error", String(err));
    // e.g. network down at boot: retry via a container restart.
    log("restart_scheduled", { inMs: RESTART_DELAY_MS * 3 });
    setTimeout(() => process.exit(1), RESTART_DELAY_MS * 3);
  }
}

// ---------- local page + API (bound to 127.0.0.1 by compose) ----------
function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2));
}

async function readBody(req: IncomingMessage): Promise<Record<string, any>> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

const routes: Record<string, (req: IncomingMessage, url: URL) => Promise<unknown>> = {
  "GET /api/state": async () => ({ ...state, qrImage: state.qrImage ? "(see /)" : null, sentByCrm: sentByCrm.size }),
  "GET /api/events": async (_req, url) => recent.slice(-Number(url.searchParams.get("limit") ?? 50)),
  // Spike item 4: send text (rate limited). threadType: 0 user, 1 group.
  "POST /api/send": async (req) => {
    const b = await readBody(req);
    const blocked = sendGate();
    if (blocked) throw new Error(blocked);
    sendsInFlight++;
    let r;
    try {
      r = await api!.sendMessage(String(b.text), String(b.threadId), Number(b.threadType ?? ThreadType.User));
    } finally {
      sendsInFlight--;
    }
    if (r.message?.msgId) sentByCrm.add(String(r.message.msgId));
    log("sent_by_crm", { threadId: b.threadId, result: r });
    return r;
  },
  // Spike item 3: what does Zalo return for a friend vs a stranger?
  "GET /api/user": async (_req, url) => api!.getUserInfo(String(url.searchParams.get("uid"))),
  "GET /api/friend-status": async (_req, url) => api!.getFriendRequestStatus(String(url.searchParams.get("uid"))),
  // Spike item 5: phone -> uid. Rate limited: bulk lookups look like scraping.
  "GET /api/find": async (_req, url) => {
    const blocked = lookupGate();
    if (blocked) throw new Error(blocked);
    return api!.findUser(String(url.searchParams.get("phone")));
  },
  // Spike item 7: how far back does a reconnect backfill go?
  "POST /api/old-messages": async (req) => {
    const b = await readBody(req);
    api!.listener.requestOldMessages(Number(b.threadType ?? ThreadType.User), b.lastMsgId ?? null);
    return { requested: true, note: "results arrive as an old_messages event" };
  },
  "POST /api/logout": async () => {
    api?.listener.stop();
    rmSync(CREDS_PATH, { force: true });
    log("logged_out");
    setTimeout(() => process.exit(0), 200);
    return { ok: true, note: "credentials deleted; container restarts into QR login" };
  },
};

const page = () => `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Zalo spike</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:0 auto;max-width:1100px;padding:16px}
section{border:1px solid #ccc;border-radius:8px;padding:12px;margin:12px 0}input{padding:6px;margin:2px}
button{padding:6px 12px;margin:2px;cursor:pointer}pre{background:#f4f4f4;padding:8px;overflow:auto;max-height:420px;font-size:12px}
.warn{background:#fff4e5;border-color:#e0a050}</style></head><body>
<h1>Zalo session spike</h1>
<section class="warn">Chỉ dùng <b>tài khoản Zalo thử nghiệm</b>. Không mở Zalo Web bằng tài khoản này khi spike đang chạy.
Gửi tin bị giới hạn ${SEND_MAX_PER_HOUR}/giờ, cách nhau ≥ ${SEND_MIN_INTERVAL_MS / 1000}s; tra SĐT ${LOOKUP_MAX_PER_HOUR}/giờ.</section>
<section><b>Trạng thái:</b> ${state.status} — ${escapeHtml(state.detail)}<br>
<b>Tài khoản:</b> ${state.account ? escapeHtml(`${state.account.name} (${state.account.uid})`) : "chưa đăng nhập"}
${state.qrImage ? `<p>Quét bằng app Zalo trên điện thoại:</p><img alt="QR đăng nhập Zalo" width="260" src="data:image/png;base64,${state.qrImage}">` : ""}</section>
<section><b>Gửi tin</b><br><input id="tid" placeholder="threadId (uid)"><input id="txt" placeholder="Nội dung" size="40">
<button onclick="call('POST','/api/send',{threadId:tid.value,text:txt.value})">Gửi</button></section>
<section><b>Thông tin người dùng</b><br><input id="uid" placeholder="uid">
<button onclick="call('GET','/api/user?uid='+uid.value)">getUserInfo</button>
<button onclick="call('GET','/api/friend-status?uid='+uid.value)">Trạng thái kết bạn</button>
<input id="phone" placeholder="SĐT"><button onclick="call('GET','/api/find?phone='+phone.value)">findUser</button>
<button onclick="call('POST','/api/old-messages',{threadType:0})">Lấy tin cũ (1-1)</button></section>
<section><b>Kết quả</b><pre id="out">—</pre></section>
<section><b>Sự kiện gần đây</b> (tự làm mới 5s) <pre id="ev"></pre></section>
<script>
async function call(m,u,b){const r=await fetch(u,{method:m,headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});out.textContent=await r.text()}
async function ev(){const r=await fetch('/api/events?limit=30');const e=await r.json();document.getElementById('ev').textContent=e.reverse().map(x=>JSON.stringify(x.normalized??x,null,1)).join('\\n')}
ev();setInterval(ev,5000);${state.status === "qr_required" || state.status === "qr_scanned" || state.status === "starting" ? "setTimeout(()=>location.reload(),4000);" : ""}
</script></body></html>`;

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(page());
  }
  if (req.method === "GET" && url.pathname === "/healthz") return json(res, 200, { status: state.status });
  const handler = routes[`${req.method} ${url.pathname}`];
  if (!handler) return json(res, 404, { error: "not found" });
  if (!api && url.pathname !== "/api/state" && url.pathname !== "/api/events")
    return json(res, 409, { error: "not logged in yet" });
  try {
    json(res, 200, await handler(req, url));
  } catch (err) {
    json(res, 400, { error: String(err instanceof Error ? err.message : err) });
  }
}).listen(PORT, () => console.log(`spike page on :${PORT}`));

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    api?.listener.stop();
    process.exit(0);
  });

start();
