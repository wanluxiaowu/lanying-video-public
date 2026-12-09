// 身份认证：家庭账号（用户名+密码）为主，家庭口令（游客码）为辅
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const COOKIE = 'hs_auth'; // 游客码
const SESSION = 'hs_sess'; // 账号登录
// 浏览器的 Cookie 寿命上限就是 400 天（Chrome/Edge 从 104 起强制），做不到真正的"永久"。
// 所以：Cookie 给满 400 天，每次访问自动续期；服务端签名令牌本身有效期 10 年。
const MAX_AGE = 400 * 24 * 3600;
const TOKEN_DAYS = 3650;
const RENEW_AFTER_DAYS = 30; // 超过 30 天没登录过就换一张新票，滚动续期

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export class Auth {
  constructor(registry, { dataDir } = {}) {
    this.registry = registry;
    this.attempts = new Map(); // ip -> { n, reset }
    this.secret = this.loadSecret(dataDir);
  }

  loadSecret(dataDir) {
    const p = path.join(dataDir || '.', 'secret.key');
    try {
      const b = fs.readFileSync(p);
      if (b.length >= 16) return b;
    } catch {}
    const s = crypto.randomBytes(32);
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, s);
    } catch {}
    return s;
  }

  get key() {
    return String(this.registry.site.accessKey || '').trim();
  }

  get enabled() {
    return this.key.length > 0;
  }

  token() {
    return crypto.createHmac('sha256', this.key).update('haishi-auth-v1').digest('hex');
  }

  safeEqual(a, b) {
    const ba = Buffer.from(String(a || ''));
    const bb = Buffer.from(String(b || ''));
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  }

  isAuthed(req) {
    if (!this.enabled) return true;
    return this.safeEqual(parseCookies(req)[COOKIE], this.token());
  }

  checkKey(input) {
    return this.enabled && this.safeEqual(String(input || '').trim(), this.key);
  }

  cookieHeader() {
    return `${COOKIE}=${this.token()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}`;
  }

  clearHeader() {
    return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }

  /* ---------- 账号会话（HMAC 签名，无需服务端 session 表） ---------- */
  signSession(uid, days = TOKEN_DAYS) {
    const exp = Date.now() + days * 86400000;
    const payload = `${uid}.${exp}`;
    const sig = crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  verifySession(token) {
    if (!token) return null;
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    const [uid, exp, sig] = parts;
    const expect = crypto.createHmac('sha256', this.secret).update(`${uid}.${exp}`).digest('base64url');
    if (!this.safeEqual(sig, expect)) return null;
    if (!Number(exp) || Number(exp) < Date.now()) return null;
    return uid;
  }

  /** 会话剩余不足（10 年 - 30 天）就换一张新票，配合 400 天 Cookie 实现"永不掉线" */
  refreshCookie(req) {
    const c = parseCookies(req);
    const token = c[SESSION];
    if (!token) return null;
    const uid = this.verifySession(token);
    if (!uid) return null;
    const exp = Number(String(token).split('.')[1] || 0);
    if (exp - Date.now() > (TOKEN_DAYS - RENEW_AFTER_DAYS) * 86400000) return null;
    return this.sessionCookie(this.signSession(uid));
  }

  /** 游客码 Cookie 也一起续期 */
  refreshGuestCookie(req) {
    if (!this.enabled) return null;
    const c = parseCookies(req);
    if (!this.safeEqual(c[COOKIE], this.token())) return null;
    return this.cookieHeader();
  }

  sessionCookie(token) {
    return `${SESSION}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}`;
  }

  clearSessionHeader() {
    return `${SESSION}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }

  /** 从请求里解析身份：账号优先，其次游客码 */
  identify(req, users) {
    const c = parseCookies(req);
    const uid = this.verifySession(c[SESSION]);
    if (uid) {
      const u = users?.byId(uid);
      if (u) return { id: u.id, name: u.name, role: u.role, guest: false };
    }
    if (this.enabled && this.safeEqual(c[COOKIE], this.token())) {
      return { id: 'guest', name: '游客', role: 'guest', guest: true };
    }
    return null;
  }

  /** 登录频率限制：10 分钟内最多 10 次尝试 */
  rateOk(ip) {
    const now = Date.now();
    const rec = this.attempts.get(ip);
    if (!rec || rec.reset < now) {
      this.attempts.set(ip, { n: 1, reset: now + 600000 });
      return true;
    }
    rec.n++;
    return rec.n <= 10;
  }

  resetRate(ip) {
    this.attempts.delete(ip);
  }

  setKey(key) {
    this.registry.site.accessKey = String(key || '').trim();
    this.registry.save();
    this.attempts.clear();
  }
}

export function loginPage({ error = '', next = '/', siteName = '澜影', hasUsers = true, guestEnabled = true, asGuest = false } = {}) {
  const mode = !hasUsers ? 'setup' : 'login';
  const sub =
    mode === 'setup'
      ? '第一次使用：先创建一个管理员账号，之后再由管理员给家里人开各自的账号。'
      : '家庭专用片库 · 全部免费 · 每个账号的记录互相独立';
  const guestTip = asGuest
    ? `<p class="tip">你现在是<b>游客</b>身份（记录只存在这台设备）。创建/登录账号后，本机的观看记录和收藏会自动并入账号。</p>`
    : '';

  const accountForm = `
    <form id="f" autocomplete="on">
      <label for="n">账号</label>
      <input id="n" name="name" type="text" autocomplete="username" placeholder="你的账号名，比如 admin" ${mode === 'login' ? 'autofocus' : ''} />
      <label for="p" style="margin-top:12px">密码</label>
      <input id="p" name="pass" type="password" autocomplete="${mode === 'setup' ? 'new-password' : 'current-password'}" placeholder="${mode === 'setup' ? '设置密码（至少 4 位）' : '密码'}" />
      ${mode === 'setup' ? `<label for="p2" style="margin-top:12px">再输一次</label><input id="p2" type="password" autocomplete="new-password" placeholder="确认密码" />` : ''}
      <button type="submit">${mode === 'setup' ? '创建并进入' : '登录'}</button>
    </form>`;

  const guestForm = `
    <form id="g" style="display:none">
      <label for="k">家庭访问口令</label>
      <input id="k" type="password" autocomplete="off" placeholder="家人共用的口令（只在本机留记录）" />
      <button type="submit">以游客身份进入</button>
    </form>`;

  const tabs =
    mode === 'login' && guestEnabled
      ? `<div class="tabs">
           <button type="button" class="tab on" data-tab="account">账号登录</button>
           <button type="button" class="tab" data-tab="guest">游客码</button>
         </div>`
      : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(siteName)} · 登录</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:
    radial-gradient(900px 500px at 20% 0%,rgba(255,106,43,.18),transparent 60%),
    radial-gradient(800px 500px at 100% 10%,rgba(255,47,109,.14),transparent 55%),#080a0f;
    color:#e9edf5;font-family:"Microsoft YaHei","PingFang SC",system-ui,sans-serif}
  .card{width:min(400px,92vw);background:rgba(18,22,31,.92);border:1px solid rgba(255,255,255,.08);
    border-radius:18px;padding:28px 26px;box-shadow:0 30px 60px rgba(0,0,0,.5);backdrop-filter:blur(10px)}
  .brand{display:flex;align-items:center;gap:10px;font-size:20px;font-weight:800;letter-spacing:2px;margin-bottom:6px}
  .mark{width:34px;height:34px;border-radius:9px;display:block;box-shadow:0 8px 20px rgba(255,106,43,.32)}
  .brand span{background:linear-gradient(92deg,#fff,#ffcbb0);-webkit-background-clip:text;background-clip:text;color:transparent}
  .sub{color:#8b93a7;font-size:12.5px;line-height:1.7;margin:0 0 16px}
  .tip{color:#ffc9b0;background:rgba(255,106,43,.12);border:1px solid rgba(255,106,43,.3);
    border-radius:10px;padding:9px 11px;font-size:12px;line-height:1.7;margin:0 0 16px}
  .tip b{color:#fff}
  .tabs{display:flex;gap:4px;padding:4px;border-radius:11px;background:rgba(9,12,18,.7);border:1px solid rgba(255,255,255,.07);margin-bottom:16px}
  .tab{flex:1;padding:8px;border:0;border-radius:8px;background:transparent;color:#b6bfd0;font-size:13px;cursor:pointer;transition:.16s}
  .tab.on{color:#fff;background:linear-gradient(135deg,rgba(255,106,43,.92),rgba(255,47,109,.86));box-shadow:0 6px 16px rgba(255,80,60,.22)}
  label{display:block;font-size:12.5px;color:#b6bfd0;margin-bottom:7px}
  input{width:100%;padding:12px 13px;border-radius:11px;border:1px solid rgba(255,255,255,.12);
    background:#0d1017;color:#fff;outline:none;font-size:14px}
  input:focus{border-color:rgba(255,106,43,.6);box-shadow:0 0 0 3px rgba(255,106,43,.14)}
  button[type=submit]{width:100%;margin-top:16px;padding:12px;border:0;border-radius:11px;cursor:pointer;color:#fff;
    font-size:15px;font-weight:700;background:linear-gradient(135deg,#ff6a2b,#ff2f6d);
    box-shadow:0 12px 26px rgba(255,80,60,.28)}
  button[type=submit]:active{transform:translateY(1px)}
  .err{color:#ff8080;font-size:12.5px;margin-top:12px;min-height:17px;text-align:center}
  .foot{color:#5f6778;font-size:11.5px;margin-top:16px;text-align:center;line-height:1.8}
</style>
</head>
<body>
  <div class="card">
    <div class="brand"><img class="mark" src="/assets/img/logo.svg" alt="" /><span>${escapeHtml(siteName)}</span></div>
    <p class="sub">${sub}</p>
    ${guestTip}
    ${tabs}
    ${accountForm}
    ${mode === 'login' ? guestForm : ''}
    <div class="err" id="err">${error ? escapeHtml(error) : ''}</div>
    <div class="foot">${mode === 'setup' ? '这个账号就是管理员，之后可以给家人开账号' : '登录后这台设备 30 天内免输'}</div>
  </div>
<script>
  const next = ${JSON.stringify(next || '/')};
  const err = document.getElementById('err');
  const api = async (url, body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let j = {};
    try { j = await res.json(); } catch {}
    if (!res.ok || !j.ok) throw new Error(j.error || '请求失败');
    return j;
  };

  const tabs = document.querySelectorAll('.tab');
  const accForm = document.getElementById('f');
  const guestForm = document.getElementById('g');
  tabs.forEach((t) => t.addEventListener('click', () => {
    tabs.forEach((x) => x.classList.toggle('on', x === t));
    const guest = t.dataset.tab === 'guest';
    if (accForm) accForm.style.display = guest ? 'none' : '';
    if (guestForm) guestForm.style.display = guest ? '' : 'none';
    err.textContent = '';
    setTimeout(() => (guest ? document.getElementById('k') : document.getElementById('n'))?.focus(), 30);
  }));

  if (accForm) accForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const name = document.getElementById('n').value.trim();
    const pass = document.getElementById('p').value;
    if (!name || !pass) return (err.textContent = '账号和密码都要填');
    ${mode === 'setup'
      ? `const p2 = document.getElementById('p2').value;
    if (pass !== p2) return (err.textContent = '两次密码不一致');
    if (pass.length < 4) return (err.textContent = '密码至少 4 位');`
      : ''}
    try {
      await api('${mode === 'setup' ? '/api/setup' : '/api/login'}', { name, pass, next });
      location.replace(next);
    } catch (ex) { err.textContent = ex.message; }
  });

  if (guestForm) guestForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const key = document.getElementById('k').value.trim();
    if (!key) return (err.textContent = '请输入家庭口令');
    try {
      await api('/api/guest', { key, next });
      location.replace(next);
    } catch (ex) { err.textContent = ex.message; }
  });
</script>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
