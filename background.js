// ══════════════════════════════════════════════════════════════════════════
// your computer mode — background.js (FIXED v2)
// ──────────────────────────────────────────────────────────────────────────
// إصلاحات هذه النسخة مقارنة بالنسخة السابقة:
//  1) SERVER_URL يشير الآن فعلياً إلى سيرفر Railway الحقيقي بدل localhost.
//  2) الرد التلقائي على "ping" القادم من السيرفر بـ "pong" — بدونه كان
//     السيرفر يقطع كل اتصال نشط بعد 30 ثانية بالضبط (3 نبضات heartbeat
//     مفقودة على التوالي)، بغض النظر عن استقرار الشبكة الفعلي.
//  3) إعادة اتصال تلقائية (بمحاولات متصاعدة الفاصل الزمني) عند onclose/onerror
//     بنفس currentCode، بدل ترك الجلسة معلّقة كـ"disconnected" نهائياً حتى
//     يضغط المستخدم يدوياً على "توليد كود جديد" (وهذا كان يفقد المهمة الجارية
//     بالكامل، بينما السيرفر نفسه لديه بالفعل نافذة سماح لإعادة الربط على
//     نفس الكود دون فقدان حالة المهمة).
//  4) تنظيف صحيح للـ setTimeout الخاص بمهلة الاتصال، بدل استدعاء reject على
//     Promise تم حسمه بالفعل.
// ══════════════════════════════════════════════════════════════════════════

// ⚠️ ✏️ عدّل هذا فقط إن غيّرت مكان استضافة app.py مستقبلاً
const SERVER_URL = "https://thezaiagentbeta.up.railway.app";
const SERVER_ORIGIN = SERVER_URL;
const WS_ORIGIN = SERVER_URL.replace(/^http/, "ws");

let ws = null;
let currentCode = null;
let connectionState = "disconnected"; // disconnected | connecting | connected
let connectTimeoutId = null;

// ── إعادة الاتصال التلقائية ──────────────────────────────────────────────
let reconnectAttempts = 0;
let reconnectTimerId = null;
let manualDisconnect = false; // true فقط إذا ضغط المستخدم "قطع الاتصال" يدوياً
const RECONNECT_BASE_DELAY_MS = 1500;   // تأخير أول محاولة
const RECONNECT_MAX_DELAY_MS = 15000;   // سقف أقصى للتأخير بين المحاولات
const RECONNECT_MAX_ATTEMPTS = 20;      // بعدها نتوقف وننتظر تدخلاً يدوياً

// ── يُستخدم من popup.js لعرض الحالة الحالية فور فتح الـ popup ──
function getStatus() {
  return { state: connectionState, code: currentCode };
}

// ── طلب كود اقتران جديد من السيرفر ──
async function requestPairingCode() {
  console.log(`[YCM] Requesting pairing code from ${SERVER_ORIGIN}/api/ycm/pair-init`);
  try {
    const resp = await fetch(`${SERVER_ORIGIN}/api/ycm/pair-init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" }
    });
    console.log(`[YCM] Pairing response status: ${resp.status}`);
    if (!resp.ok) throw new Error("server_error_" + resp.status);
    const data = await resp.json();
    if (!data.ok || !data.code) throw new Error("invalid_pair_response");
    currentCode = data.code;
    console.log(`[YCM] Got pairing code: ${data.code}`);
    return data.code;
  } catch (e) {
    console.error(`[YCM] Pairing request failed:`, e);
    throw e;
  }
}

// ── فتح اتصال WebSocket بالكود الحالي ──
function connectWebSocket() {
  return new Promise((resolve, reject) => {
    if (!currentCode) {
      reject(new Error("no_pairing_code"));
      return;
    }
    connectionState = "connecting";
    broadcastStatus();

    const wsUrl = `${WS_ORIGIN}/api/ycm/ws-ext/${currentCode}`;
    console.log(`[YCM] Connecting to WebSocket: ${wsUrl}`);

    let settled = false; // يمنع استدعاء resolve/reject أكثر من مرة على نفس المحاولة

    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      console.error(`[YCM] WebSocket creation failed:`, e);
      connectionState = "disconnected";
      broadcastStatus();
      reject(e);
      return;
    }

    // مهلة 15 ثانية لفتح الاتصال قبل اعتباره فاشلاً
    connectTimeoutId = setTimeout(() => {
      if (settled) return;
      if (connectionState !== "connected") {
        settled = true;
        console.error(`[YCM] Connection timeout`);
        try { ws && ws.close(); } catch (e) {}
        reject(new Error("connect_timeout"));
      }
    }, 15000);

    ws.onopen = () => {
      if (connectTimeoutId) { clearTimeout(connectTimeoutId); connectTimeoutId = null; }
      console.log(`[YCM] WebSocket connected!`);
      connectionState = "connected";
      reconnectAttempts = 0; // اتصال ناجح يصفّر عدّاد محاولات إعادة الاتصال
      broadcastStatus();
      if (!settled) { settled = true; resolve(true); }
    };

    ws.onclose = () => {
      if (connectTimeoutId) { clearTimeout(connectTimeoutId); connectTimeoutId = null; }
      console.log(`[YCM] WebSocket closed`);
      const wasConnected = connectionState === "connected";
      connectionState = "disconnected";
      ws = null;
      broadcastStatus();
      if (!settled) { settled = true; reject(new Error("closed_before_open")); }
      // ── إصلاح: إعادة اتصال تلقائية بنفس currentCode، إلا إذا كان المستخدم
      // هو من طلب قطع الاتصال يدوياً. السيرفر يمنح نافذة سماح لإعادة الربط
      // على نفس الكود (لا يبدأ جلسة جديدة ولا يفقد حالة المهمة الجارية).
      if (!manualDisconnect && currentCode) {
        scheduleReconnect(wasConnected);
      }
    };

    ws.onerror = (event) => {
      console.error(`[YCM] WebSocket error:`, event);
      // onerror يليه دائماً onclose في مواصفة WebSocket، فمنطق إعادة الاتصال
      // موضوع في onclose فقط لتفادي جدولة محاولتين لنفس الانقطاع.
      if (!settled) {
        connectionState = "disconnected";
        broadcastStatus();
      }
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        console.error(`[YCM] Failed to parse message:`, e);
        return;
      }
      handleServerMessage(msg);
    };
  });
}

// ── جدولة إعادة اتصال تلقائية بتأخير متصاعد (exponential backoff) ─────────
function scheduleReconnect(wasConnected) {
  if (reconnectTimerId) return; // محاولة مجدولة بالفعل — لا نضاعفها
  if (reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
    console.warn(`[YCM] Reached max reconnect attempts (${RECONNECT_MAX_ATTEMPTS}) — giving up until user acts manually.`);
    return;
  }
  reconnectAttempts++;
  const delay = Math.min(RECONNECT_BASE_DELAY_MS * reconnectAttempts, RECONNECT_MAX_DELAY_MS);
  console.log(`[YCM] Scheduling reconnect attempt ${reconnectAttempts} in ${delay}ms (was connected: ${wasConnected})`);
  reconnectTimerId = setTimeout(async () => {
    reconnectTimerId = null;
    if (manualDisconnect || !currentCode) return;
    try {
      await connectWebSocket();
      console.log(`[YCM] Reconnect attempt ${reconnectAttempts} succeeded.`);
    } catch (e) {
      console.warn(`[YCM] Reconnect attempt ${reconnectAttempts} failed:`, e?.message || e);
      // onclose الخاص بهذه المحاولة الفاشلة سيُعيد جدولة المحاولة التالية بنفسه
    }
  }, delay);
}

function disconnectWebSocket() {
  manualDisconnect = true;
  if (reconnectTimerId) { clearTimeout(reconnectTimerId); reconnectTimerId = null; }
  if (connectTimeoutId) { clearTimeout(connectTimeoutId); connectTimeoutId = null; }
  reconnectAttempts = 0;
  if (ws) {
    try { ws.close(); } catch (e) {}
    ws = null;
  }
  connectionState = "disconnected";
  currentCode = null;
  broadcastStatus();
}

// ── يُبلّغ popup.html (إن كان مفتوحاً) بأي تغيير في الحالة ──
function broadcastStatus() {
  chrome.runtime.sendMessage({ type: "ycm_status", status: getStatus() }).catch(() => {});
}

function sendToServer(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

// ══════════════════════════════════════════════════════════════════════════
// ── تنفيذ الأوامر الفعلية على تبويب المستخدم ─────────────────────────────
// ══════════════════════════════════════════════════════════════════════════

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function captureScreenshot() {
  const tab = await getActiveTab();
  if (!tab) return null;
  try {
    // JPEG لتقليل الحجم المرسَل عبر WebSocket
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 70 });
    // نُرسل البيانات فقط (بدون بادئة data:image/jpeg;base64,) اتساقاً مع
    // ما يتوقعه السيرفر في _ycm_ask_agnes
    return dataUrl.split(",")[1] || null;
  } catch (e) {
    console.error(`[YCM] Screenshot capture failed:`, e);
    return null;
  }
}

async function doNavigate(url) {
  const tab = await getActiveTab();
  if (!tab || !url) return;
  await chrome.tabs.update(tab.id, { url });
  await waitForTabLoad(tab.id);
}

function waitForTabLoad(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs);
    function listener(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        // مهلة قصيرة إضافية بعد اكتمال التحميل حتى تستقر واجهة الصفحة بصرياً
        setTimeout(resolve, 400);
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// ينفّذ إجراء داخل الصفحة نفسها عبر chrome.scripting.executeScript.
// نمرّر الدالة والوسائط كـ func/args حتى لا نكتب كود كنص (أكثر أماناً وأوضح).
async function execInPage(func, args = []) {
  const tab = await getActiveTab();
  if (!tab) return;
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func,
    args,
  });
}

async function doClick(x, y) {
  await execInPage((cx, cy) => {
    const el = document.elementFromPoint(cx, cy);
    if (!el) return;
    const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy };
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
    if (typeof el.focus === "function") el.focus();
  }, [x, y]);
}

async function doType(text) {
  await execInPage((t) => {
    const el = document.activeElement;
    if (!el) return;
    if ("value" in el) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set
        || Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(el, (el.value || "") + t);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el.isContentEditable) {
      el.textContent += t;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }, [text]);
}

async function doKey(key) {
  await execInPage((k) => {
    const el = document.activeElement || document.body;
    const opts = { key: k, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent("keydown", opts));
    el.dispatchEvent(new KeyboardEvent("keyup", opts));
    if (k === "Enter" && el.form && typeof el.form.requestSubmit === "function") {
      // بعض الحقول تحتاج submit صريح لو keydown/keyup وحدهم لا يكفيان
    }
  }, [key]);
}

async function doScroll(dx, dy) {
  await execInPage((x, y) => window.scrollBy(x, y), [dx || 0, dy || 0]);
}

function doWait(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.min(ms || 500, 5000)));
}

// ── موجّه الأوامر الواردة من السيرفر ──
async function handleServerMessage(msg) {
  if (!msg || !msg.type && !msg.action) return;

  // ── إصلاح: الرد الفوري على heartbeat الخاص بالسيرفر ──
  // بدون هذا، كان السيرفر يعتبر أي جلسة منقطعة فعلياً بعد 3 نبضات ping
  // متتالية بلا رد (30 ثانية بالضبط)، حتى لو كان اتصال WebSocket نفسه
  // سليماً تماماً من ناحية الشبكة — لأن لا أحد كان يردّ على السؤال.
  if (msg.type === "ping") {
    sendToServer({ type: "pong", ts: msg.ts });
    return;
  }

  if (!msg.action) return;

  try {
    switch (msg.action) {
      case "screenshot": {
        const b64 = await captureScreenshot();
        sendToServer({ type: "screenshot", data: b64 || "" });
        break;
      }
      case "navigate":
        await doNavigate(msg.data?.url);
        break;
      case "click":
        await doClick(msg.data?.x || 0, msg.data?.y || 0);
        break;
      case "type":
        await doType(msg.data?.text || "");
        break;
      case "key":
        await doKey(msg.data?.key || "Enter");
        break;
      case "scroll":
        await doScroll(msg.data?.dx || 0, msg.data?.dy || 0);
        break;
      case "wait":
        await doWait(msg.data?.ms || 500);
        break;
      default:
        break;
    }
  } catch (e) {
    console.error(`[YCM] Action failed:`, e);
    sendToServer({ type: "log", message: "action_failed: " + (e?.message || String(e)) });
  }
}

// ══════════════════════════════════════════════════════════════════════════
// ── رسائل من popup.js ──────────────────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message.type === "ycm_get_status") {
      sendResponse(getStatus());
    } else if (message.type === "ycm_generate_code") {
      try {
        manualDisconnect = false;
        disconnectWebSocketSilently();
        const code = await requestPairingCode();
        await connectWebSocket();
        sendResponse({ ok: true, code });
      } catch (e) {
        console.error(`[YCM] Generate code failed:`, e);
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    } else if (message.type === "ycm_disconnect") {
      disconnectWebSocket();
      sendResponse({ ok: true });
    }
  })();
  return true; // نبقي القناة مفتوحة للرد غير المتزامن
});

// ── إصلاح: تنظيف اتصال سابق دون تفعيل علم manualDisconnect ──
// disconnectWebSocket() الأصلية تضبط manualDisconnect = true، وهذا صحيح فقط
// عندما يضغط المستخدم "قطع الاتصال" فعلياً. لكن ycm_generate_code كانت
// تستدعيها أيضاً لتنظيف أي اتصال قديم قبل توليد كود جديد — ما كان يُبقي
// manualDisconnect عالقاً على true فيمنع أي إعادة اتصال تلقائية لاحقة على
// الجلسة الجديدة. هذه نسخة صامتة لا تلمس ذلك العلم.
function disconnectWebSocketSilently() {
  if (reconnectTimerId) { clearTimeout(reconnectTimerId); reconnectTimerId = null; }
  if (connectTimeoutId) { clearTimeout(connectTimeoutId); connectTimeoutId = null; }
  reconnectAttempts = 0;
  if (ws) {
    try { ws.close(); } catch (e) {}
    ws = null;
  }
  connectionState = "disconnected";
  currentCode = null;
}
