/* Engine Killer – phone dashboard (PWA over MQTT/WSS).
 * Protocol (shared with ESP32 firmware), <id> = car id:
 *   car/<id>/status  retained "online" | "offline" (LWT)
 *   car/<id>/state   retained JSON {engine,immobilized,armed,lat,lon,speed_kmh,sats,batt_v,rssi,accel,driving,motion,fw,ts}
 *   car/<id>/event   JSON {type,lat,lon,ts}
 *   car/<id>/cmd     JSON {cmd,nonce,ts,pin_hash}  pin_hash = sha256hex(PIN + ":" + nonce)
 *   car/<id>/ack     JSON {nonce,ok,reason,state}
 */
'use strict';

const $ = (id) => document.getElementById(id);
const CFG_KEY = 'ek_cfg';
const STALE_SEC = 15 * 60;          // state older than this is shown as stale
const GPS_FRESH_SEC = 120;         // parked unit polls GPS every 30 s; older than this = signal lost
const CMD_TIMEOUT_MS = 45000;

const EVENT_TEXT = {
  engine_start: '🔑 הרכב הונע',
  engine_stop: '⏹️ המנוע כובה',
  driving: '🚙 הרכב נוסע',
  motion: '📳 רעידות ברכב החונה',
  moved: '📍 הרכב זז',
  geofence_exit: '🚨 הרכב יצא מהאזור',
  immobilized: '🛑 הרכב נוטרל',
  released: '✅ הנטרול בוטל',
  power_lost: '🔌 ניתוק מתח',
  armed: '🛡️ שמירה הופעלה',
  disarmed: '🔓 שמירה כובתה',
  low_battery: '🔋 מתח מצבר נמוך',
  aux_triggered: '🚪 דלת/מכסה מנוע נפתחו',
  immobilize_pending: '⏳ נטרול ממתין לעצירת הרכב',
};
const REASON_TEXT = {
  bad_pin: 'קוד PIN שגוי',
  pending_stop: 'הרכב בתנועה. הנטרול יבוצע כשהרכב יעצור',
  stale: 'הפקודה פגה תוקף (בדוק שעון בטלפון)',
  unknown_cmd: 'פקודה לא מוכרת',
  replay: 'פקודה כפולה נדחתה',
};

let cfg = JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
let client = null;
let state = null;
let deviceOnline = null;
let map, marker, trail;
const pendingCmds = new Map();

/* ---------- map ---------- */
function initMap() {
  map = L.map('map', { zoomControl: true }).setView([32.08, 34.78], 9);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© OpenStreetMap',
  }).addTo(map);
  trail = L.polyline([], { color: '#3b82f6', weight: 3 }).addTo(map);
}
function updateMap(lat, lon) {
  if (typeof lat !== 'number' || typeof lon !== 'number') return;
  const ll = [lat, lon];
  if (!marker) { marker = L.marker(ll).addTo(map); map.setView(ll, 16); }
  else marker.setLatLng(ll);
  trail.addLatLng(ll);
  const pts = trail.getLatLngs(); if (pts.length > 200) trail.setLatLngs(pts.slice(-200));
  $('lnkNav').href = `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`;
}

/* ---------- rendering ---------- */
function setCard(id, text, cls) {
  const c = $(id); c.className = 'card ' + (cls || '');
  c.querySelector('.val').textContent = text;
}
function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const ago = Math.round(Date.now() / 1000 - ts);
  let rel = ago < 60 ? `לפני ${Math.max(ago, 0)} שנ׳` : ago < 3600 ? `לפני ${Math.round(ago / 60)} דק׳` : `לפני ${Math.round(ago / 3600)} שע׳`;
  return `${d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })} (${rel})`;
}
function fmtAge(sec) {
  return sec < 60 ? `${Math.max(Math.round(sec), 0)} שנ׳` : sec < 3600 ? `${Math.round(sec / 60)} דק׳` : `${Math.round(sec / 3600)} שע׳`;
}
// The satellite count is not used: the unit reports 0 even with a good fix.
function renderGps(s) {
  let text = '—', cls = '', sub = '';
  if (state) {
    const hasPos = typeof s.lat === 'number' && typeof s.lon === 'number';
    const checked = s.ts ? `נכון ל-${fmtTime(s.ts)}` : '';
    if (!hasPos) {
      text = 'אין קליטה'; cls = 'bad';
      sub = marker ? 'במפה מוצג המיקום האחרון שהתקבל' : 'עדיין לא התקבל מיקום';
    } else if (s.fix_age_s > GPS_FRESH_SEC) {
      text = 'הקליטה אבדה'; cls = 'warn';
      sub = `במפה מוצג המיקום האחרון, מלפני ${fmtAge(s.fix_age_s)} בזמן הדיווח`;
    } else { text = 'יש קליטה'; cls = 'ok'; }
    if (deviceOnline === false) { cls = 'warn'; sub = 'היחידה לא מחוברת, זה הדיווח האחרון'; }
    else if (s.ts && Date.now() / 1000 - s.ts > STALE_SEC) { cls = 'warn'; sub = 'דיווח ישן. לחץ "רענן מיקום"'; }
    sub = [sub, checked].filter(Boolean).join(' · ');
  }
  setCard('cardGps', text, cls);
  $('vGpsSub').textContent = sub;
}
// Needs firmware 0.3.0 or later; older firmware does not send these fields.
function renderMotion(s) {
  let text = '—', cls = '';
  if (s.driving === true) { text = 'נוסע'; cls = 'warn'; }
  else if (s.accel === false) { text = 'חיישן לא מחובר'; cls = 'bad'; }
  else if (s.motion === true) { text = 'יש רעידות'; cls = 'warn'; }
  else if (s.accel === true) { text = 'עומד'; cls = 'ok'; }
  setCard('cardMotion', text, cls);
}
function render() {
  const s = state || {};
  renderMotion(s);
  const stale = s.ts && (Date.now() / 1000 - s.ts > STALE_SEC);
  setCard('cardEngine', s.engine === 'on' ? 'מונע' : s.engine === 'off' ? 'כבוי' : '—', s.engine === 'on' ? 'warn' : s.engine ? 'ok' : '');
  setCard('cardImmo', s.immobilized === true ? 'מנותקת (מושבת)' : s.pending_immobilize ? 'ממתין לעצירה' : s.immobilized === false ? 'פעילה' : '—',
    s.immobilized ? 'bad' : s.pending_immobilize ? 'warn' : s.immobilized === false ? 'ok' : '');
  if (s.pending_immobilize && !s.immobilized) showPending(REASON_TEXT.pending_stop);
  else if (![...pendingCmds.keys()].length) showPending(null);
  setCard('cardArmed', s.armed === true ? 'פעיל' : s.armed === false ? 'כבוי' : '—', s.armed ? 'ok' : s.armed === false ? 'warn' : '');
  setCard('cardDevice', deviceOnline === true ? (stale ? 'מחובר (ישן)' : 'מחובר') : deviceOnline === false ? 'לא מחובר' : '—',
    deviceOnline && !stale ? 'ok' : deviceOnline === false ? 'bad' : 'warn');
  renderGps(s);
  $('vUpdated').textContent = fmtTime(s.ts);
  $('vSpeed').textContent = s.speed_kmh != null ? `${Math.round(s.speed_kmh)} קמ״ש` : '—';
  $('vSats').textContent = s.sats || '—';
  $('vBatt').textContent = s.batt_v != null ? `${Number(s.batt_v).toFixed(1)}V${s.charging ? ' ⚡' : ''}` : '—';
  $('vAux').textContent = s.aux === true ? 'פתוחה' : s.aux === false ? 'סגורה' : '—';
  $('vRssi').textContent = s.rssi != null ? `${s.rssi}` : '—';

  const connected = client && client.connected;
  const bImmo = $('btnImmo');
  bImmo.disabled = !connected || !state;
  if (s.immobilized) { bImmo.textContent = '✅ שחרר נטרול'; bImmo.className = 'btn safe big'; }
  else { bImmo.textContent = '🛑 נטרל רכב'; bImmo.className = 'btn danger big'; }
  const bArm = $('btnArm');
  bArm.disabled = !connected || !state;
  bArm.textContent = s.armed ? '🔓 כבה שמירה' : '🛡️ הפעל שמירה';
  $('btnLocate').disabled = !connected;
}
setInterval(render, 30000); // refresh "x minutes ago"

function setConn(text, cls) { const c = $('conn'); c.textContent = text; c.className = 'pill ' + cls; }

function addEvent(text, ts) {
  const ul = $('events');
  if (ul.firstElementChild && ul.firstElementChild.classList.contains('muted')) ul.innerHTML = '';
  const li = document.createElement('li');
  const span = document.createElement('span'); span.textContent = text;
  const t = document.createElement('time'); t.textContent = fmtTime(ts || Date.now() / 1000).split(' (')[0];
  li.append(span, t); ul.prepend(li);
  while (ul.children.length > 30) ul.lastElementChild.remove();
}

function showPending(text) {
  const p = $('pending');
  if (!text) { p.classList.add('hidden'); return; }
  p.textContent = text; p.classList.remove('hidden');
}

/* ---------- MQTT ---------- */
// Accept a pasted address such as "mqtts://host:8883/" and correct the usual port mix-ups.
function normalizeCfg(c) {
  const host = c.host.trim().replace(/^[a-z]+:\/\//i, '').replace(/[:/].*$/, '');
  let port = c.port;
  if (/\.emqxsl\.(com|cn)$/i.test(host) && (port === 8883 || port === 8884)) port = 8084;
  return { ...c, host, port };
}
let lastConnError = '';
function reportConnError(text) {
  if (text === lastConnError) return; // retries repeat every few seconds
  lastConnError = text; addEvent('⚠️ ' + text);
}

const topic = (t) => `car/${cfg.car}/${t}`;

function connect() {
  if (client) { client.end(true); client = null; }
  demo = false; // leaving demo mode: commands must go to the real car
  if (!cfg) { $('dlgSettings').showModal(); return; }
  cfg = normalizeCfg(cfg);
  if (cfg.host === 'demo') return startDemo();
  lastConnError = '';
  let reachedServer = false;
  setConn('מתחבר…', 'wait');
  client = mqtt.connect(`wss://${cfg.host}:${cfg.port}/mqtt`, {
    username: cfg.user, password: cfg.pass,
    clientId: 'phone-' + Math.random().toString(16).slice(2, 10),
    reconnectPeriod: 4000, connectTimeout: 15000, clean: true,
  });
  client.on('connect', () => {
    reachedServer = true; lastConnError = '';
    setConn('מחובר', 'on');
    client.subscribe([topic('status'), topic('state'), topic('event'), topic('ack')], { qos: 1 });
    render();
  });
  client.on('reconnect', () => setConn('מתחבר…', 'wait'));
  client.on('offline', () => { setConn('מנותק', 'off'); render(); });
  client.on('error', (e) => {
    setConn('שגיאה', 'off'); console.warn(e);
    if (e.code === 4 || e.code === 5 || e.code === 134 || e.code === 135) {
      reachedServer = true;
      reportConnError('השרת דחה את שם המשתמש או הסיסמה');
    }
  });
  client.on('close', () => {
    if (!reachedServer) reportConnError(`אין חיבור לשרת ${cfg.host}:${cfg.port}. בדוק את הכתובת, הפורט והאינטרנט`);
  });
  client.on('message', (t, buf) => handleMessage(t.split('/').pop(), buf.toString()));
}

function handleMessage(kind, txt) {
  let msg = null;
  if (kind !== 'status') { try { msg = JSON.parse(txt); } catch { return; } }
  switch (kind) {
    case 'status': deviceOnline = txt === 'online'; break;
    case 'state':
      state = msg; updateMap(msg.lat, msg.lon); break;
    case 'event':
      addEvent(EVENT_TEXT[msg.type] || msg.type, msg.ts);
      notify(EVENT_TEXT[msg.type] || msg.type);
      if (typeof msg.lat === 'number') updateMap(msg.lat, msg.lon);
      break;
    case 'ack': {
      const p = pendingCmds.get(msg.nonce); if (!p) break;
      clearTimeout(p.timer); pendingCmds.delete(msg.nonce); showPending(null);
      if (msg.reason === 'pending_stop') { if (msg.state) state = msg.state; addEvent('⏳ ' + REASON_TEXT.pending_stop); showPending(REASON_TEXT.pending_stop); break; }
      if (msg.state) { state = msg.state; updateMap(state.lat, state.lon); }
      addEvent(msg.ok ? `✔️ הפקודה בוצעה: ${p.label}` : `❌ ${p.label} נכשל: ${REASON_TEXT[msg.reason] || msg.reason || ''}`);
      break;
    }
  }
  render();
}

async function sha256hex(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function sendCmd(cmd, label, pin) {
  const nonce = crypto.getRandomValues(new Uint32Array(2)).join('-');
  const payload = { cmd, nonce, ts: Math.floor(Date.now() / 1000) };
  if (pin != null) payload.pin_hash = await sha256hex(`${pin}:${nonce}`);
  const timer = setTimeout(() => {
    pendingCmds.delete(nonce); showPending(null);
    addEvent(`⌛ אין תשובה מהרכב: ${label}`);
  }, CMD_TIMEOUT_MS);
  pendingCmds.set(nonce, { label, timer });
  showPending(`שולח: ${label}…`);
  if (demo) return demoCmd(payload, pin);
  client.publish(topic('cmd'), JSON.stringify(payload), { qos: 1 });
}

/* ---------- confirm with PIN ---------- */
function confirmPin(title, text) {
  return new Promise((resolve) => {
    const d = $('dlgConfirm');
    $('cTitle').textContent = title; $('cText').textContent = text; $('cPin').value = '';
    d.onclose = () => resolve(d.returnValue === 'ok' ? $('cPin').value : null);
    d.showModal();
  });
}

$('btnImmo').onclick = async () => {
  const release = state && state.immobilized;
  const pin = await confirmPin(
    release ? 'שחרור נטרול' : 'נטרול הרכב',
    release ? 'משאבת הדלק תחובר מחדש והרכב יוכל להניע.' :
      'משאבת הדלק תנותק. אם הרכב בנסיעה, הנטרול יבוצע רק כשיעצור.');
  if (pin) sendCmd(release ? 'release' : 'immobilize', release ? 'שחרור נטרול' : 'נטרול רכב', pin);
};
$('btnArm').onclick = async () => {
  const off = state && state.armed;
  const pin = await confirmPin(off ? 'כיבוי שמירה' : 'הפעלת שמירה',
    off ? 'לא יישלחו התראות על התנעה ותזוזה.' : 'תקבל התראה על כל התנעה או תזוזה של הרכב.');
  if (pin) sendCmd(off ? 'disarm' : 'arm', off ? 'כיבוי שמירה' : 'הפעלת שמירה', pin);
};
$('btnLocate').onclick = () => sendCmd('locate', 'רענון מיקום', null);

/* ---------- settings ---------- */
$('btnSettings').onclick = () => {
  if (cfg) { $('sHost').value = cfg.host; $('sPort').value = cfg.port; $('sUser').value = cfg.user; $('sPass').value = cfg.pass; $('sCar').value = cfg.car; }
  $('dlgSettings').showModal();
};
$('dlgSettings').addEventListener('close', () => {
  if ($('dlgSettings').returnValue !== 'ok') return;
  cfg = normalizeCfg({ host: $('sHost').value, port: +$('sPort').value, user: $('sUser').value.trim(), pass: $('sPass').value, car: $('sCar').value.trim() });
  localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
  state = null; deviceOnline = null; connect();
});

/* ---------- local notifications (while app is open) ---------- */
function notify(text) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  navigator.serviceWorker?.ready.then((r) => r.showNotification('Engine Killer', { body: text, icon: 'icons/icon-192.png', tag: 'ek' }));
}
document.addEventListener('click', () => {
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
}, { once: true });

/* ---------- demo mode (host = "demo") ---------- */
let demo = false;
function startDemo() {
  demo = true; setConn('הדגמה', 'wait'); deviceOnline = true;
  state = { engine: 'off', immobilized: false, armed: true, lat: 32.0853, lon: 34.7818, speed_kmh: 0, sats: 9, fix_age_s: 3, batt_v: 12.6, rssi: 21, accel: true, driving: false, motion: false, ts: Math.floor(Date.now() / 1000) };
  client = { connected: true, end() {} };
  updateMap(state.lat, state.lon); render();
}
function demoCmd(p, pin) {
  setTimeout(() => {
    const ok = pin == null || pin === '1234';
    if (ok) {
      if (p.cmd === 'immobilize') state.immobilized = true;
      if (p.cmd === 'release') state.immobilized = false;
      if (p.cmd === 'arm') state.armed = true;
      if (p.cmd === 'disarm') state.armed = false;
      state.ts = Math.floor(Date.now() / 1000);
    }
    handleMessage('ack', JSON.stringify({ nonce: p.nonce, ok, reason: ok ? '' : 'bad_pin', state }));
  }, 800);
}

/* ---------- boot ---------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
initMap(); render(); connect();
