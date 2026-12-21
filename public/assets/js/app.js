// 澜影 · 前端应用
const state = {
  boot: null,
  hls: null,
  route: 0,
  player: null,
};
// 展开状态：筛选行 / 超长剧集列表
const expandedRows = new Set();
const expandedEps = new Set();

/* ---------------- 基础工具 ---------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts * (ts > 1e12 ? 1 : 1000));
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function fmtDur(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

function toast(msg, isErr = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast on' + (isErr ? ' err' : '');
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.className = 'toast'), 2600);
}

async function api(path, params, signal) {
  const u = new URL(path, location.origin);
  if (params) for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  const res = await fetch(u.toString(), { signal, headers: { Accept: 'application/json' } });
  if (res.status === 401) {
    location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
    throw new Error('需要访问口令');
  }
  let j;
  try {
    j = await res.json();
  } catch {
    throw new Error('接口返回异常（HTTP ' + res.status + '）');
  }
  if (!j.ok) throw new Error(j.error || '请求失败');
  return j;
}

function imgOf(pic) {
  return pic && /^https?:\/\//i.test(pic) ? pic : '';
}

/** 品牌名：来自 config/sources.json 的 site.name，改一个字全站跟着换 */
function brand() {
  return state.boot?.site?.name || '澜影';
}

function nav(path, { replace = false } = {}) {
  if (replace) history.replaceState({}, '', path);
  else {
    history.pushState({}, '', path);
    state.navCount = (state.navCount || 0) + 1;
  }
  render();
}

/** 返回：优先回到上一页；直接刷新进来的则按层级退（播放→详情→上次所在的分类→首页） */
function smartBack() {
  if ((state.navCount || 0) > 0) {
    history.back();
    return;
  }
  const p = location.pathname;
  const play = p.match(/^\/play\/([^/]+)\/([^/]+)/);
  if (play) return nav(`/vod/${play[1]}/${play[2]}`, { replace: true });
  if (p.startsWith('/vod/')) {
    let last = '';
    try {
      last = sessionStorage.getItem('hs.lastList') || '';
    } catch {}
    return nav(last || '/', { replace: true });
  }
  nav('/', { replace: true });
}

function qs(params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) if (v !== '' && v != null) u.set(k, v);
  const s = u.toString();
  return s ? '?' + s : '';
}

/* ---------------- 一次性迁移：老版本"成员档案"数据 ---------------- */
function migrateOldProfiles() {
  try {
    const raw = localStorage.getItem('hs.profiles.v1');
    if (!raw) return;
    const p = JSON.parse(raw);
    const cur = p?.current || p?.list?.[0]?.id;
    if (cur) {
      for (const kind of ['history', 'fav', 'resume']) {
        const v = localStorage.getItem(`hs.${kind}.${cur}`);
        if (v && !localStorage.getItem(`hs.${kind}`)) localStorage.setItem(`hs.${kind}`, v);
      }
    }
    localStorage.removeItem('hs.profiles.v1');
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && /^hs\.(history|fav|resume)\./.test(k)) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
    console.log('[migrate] 旧的成员档案已并入本机记录');
  } catch {}
}

/* ---------------- 账号与个人数据 ----------------
   账号：历史/收藏存在服务器，换设备登录同一账号即可续上
   游客：只在本机 localStorage，不落服务器
-------------------------------------------------- */
function user() {
  return state.boot?.user || { id: 'guest', name: '游客', role: 'guest', guest: true };
}
function isGuest() {
  return !!user().guest;
}
function meName() {
  return isGuest() ? '游客' : user().name;
}

function localRead(kind, def) {
  try {
    return JSON.parse(localStorage.getItem(`hs.${kind}`)) ?? def;
  } catch {
    return def;
  }
}
function localWrite(kind, val) {
  try {
    localStorage.setItem(`hs.${kind}`, JSON.stringify(val));
  } catch {}
}

function getHistory() {
  if (isGuest()) return localRead('history', []);
  return state.me?.history || [];
}
function getFav() {
  if (isGuest()) return localRead('fav', []);
  return state.me?.fav || [];
}

let syncTimer = null;
function scheduleSync() {
  if (isGuest() || !state.me) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    try {
      await fetch('/api/me/data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: state.me.history, fav: state.me.fav }),
      });
    } catch {}
  }, 1200);
}

function setHistory(list) {
  if (isGuest()) return localWrite('history', list);
  state.me.history = list;
  scheduleSync();
}
function setFav(list) {
  if (isGuest()) return localWrite('fav', list);
  state.me.fav = list;
  scheduleSync();
}

function pushHistory(entry) {
  const list = getHistory().filter((x) => !(x.src === entry.src && x.id === entry.id));
  list.unshift({ ...entry, at: Date.now() });
  setHistory(list.slice(0, 60));
}
function toggleFav(item) {
  const list = getFav().slice();
  const i = list.findIndex((x) => x.key === item.key);
  if (i >= 0) list.splice(i, 1);
  else list.unshift({ key: item.key, name: item.name, pic: item.pic, src: item.src, id: item.id, at: Date.now() });
  setFav(list.slice(0, 200));
  return i < 0;
}

async function loadMe() {
  try {
    const res = await fetch('/api/me', { headers: { Accept: 'application/json' } });
    if (res.status === 401) {
      location.href = '/login';
      return;
    }
    const j = await res.json();
    state.me = { history: j.history || [], fav: j.fav || [] };
    if (j.user) state.boot.user = j.user;
    await migrateLocalToAccount();
  } catch {
    state.me = { history: [], fav: [] };
  }
}

/** 首次用账号登录时，把本机游客数据并入账号（账号已有数据就不动） */
async function migrateLocalToAccount() {
  if (isGuest() || !state.me) return;
  if (state.me.history.length || state.me.fav.length) return;
  const h = localRead('history', []);
  const f = localRead('fav', []);
  if (!h.length && !f.length) return;
  state.me.history = h;
  state.me.fav = f;
  try {
    await fetch('/api/me/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ history: h, fav: f }),
    });
    toast('已把本机的观看记录并入你的账号');
  } catch {}
}

/* ---------------- 账号菜单 ---------------- */
function renderAccountChip() {
  const btn = $('#profileBtn');
  btn.textContent = isGuest() ? '客' : meName().slice(0, 1);
  btn.setAttribute('aria-label', meName() + '的账号菜单');
  btn.title = meName();
}

function closeAccountMenu() {
  const m = $('#accountMenu');
  if (m) m.remove();
  $('#profileBtn').setAttribute('aria-expanded', 'false');
  document.removeEventListener('click', outsideAccountMenu, true);
}
function outsideAccountMenu(e) {
  const m = $('#accountMenu');
  if (m && !m.contains(e.target) && !e.target.closest('#profileBtn')) closeAccountMenu();
}

function openAccountMenu() {
  if ($('#accountMenu')) return closeAccountMenu();
  const u = user();
  $('#profileBtn').setAttribute('aria-expanded', 'true');
  const menu = document.createElement('div');
  menu.className = 'profile-menu';
  menu.id = 'accountMenu';
  menu.innerHTML = `
    <div class="pm-title">${u.guest ? '游客模式 · 记录只存在这台设备' : esc(u.name) + ' · 记录已关联账号'}</div>
    <a class="pm-item" href="/history" data-link><span class="pm-ava">${icon('history')}</span><span class="pm-name">观看记录</span></a>
    <a class="pm-item" href="/fav" data-link><span class="pm-ava">${icon('save')}</span><span class="pm-name">我的收藏</span></a>
    ${u.role === 'admin' ? `<a href="/sources" class="pm-item" data-link><span class="pm-ava">${icon('grid')}</span><span class="pm-name">片源管理</span><small id="sourceStatus"></small></a>` : ''}
    ${u.role === 'admin' ? '<a class="pm-item" href="/accounts" data-link><span class="pm-ava">👥</span><span class="pm-name">账号管理</span></a>' : ''}
    ${
      u.guest
        ? '<a class="pm-item" href="/login"><span class="pm-ava">🔑</span><span class="pm-name">用账号登录（记录可同步）</span></a>'
        : '<a class="pm-item" href="/api/logout"><span class="pm-ava">🚪</span><span class="pm-name">退出登录</span></a>'
    }`;
  document.body.appendChild(menu);
  renderTopStatus(state.boot?.sources);
  const btn = $('#profileBtn');
  const r = btn.getBoundingClientRect();
  menu.style.top = r.bottom + 8 + 'px';
  menu.style.right = Math.max(12, window.innerWidth - r.right) + 'px';
  setTimeout(() => document.addEventListener('click', outsideAccountMenu, true), 0);
}

/* ---------------- 通用组件 ---------------- */
function scoreText(it) {
  const s = Number(it.score) || 0;
  return s > 0 && s <= 10 ? '★ ' + s.toFixed(1) : '';
}

function qualityOf(it) {
  const t = `${it.remarks || ''} ${it.name || ''}`;
  if (/4k|2160/i.test(t)) return '4K';
  if (/蓝光|bluray|remux/i.test(t)) return '蓝光';
  if (/\bhd\b|高清|1080/i.test(t)) return 'HD';
  if (/\btc\b|抢先/i.test(t)) return 'TC';
  return '';
}

function postersBadges(it) {
  let h = '';
  if (it.lineCount > 1) h += `<span class="badge badge-lines">${it.lineCount} 线路</span>`;
  const q = qualityOf(it);
  if (q) h += `<span class="badge badge-quality">${q}</span>`;
  if (it.remarks) h += `<span class="badge badge-remark">${esc(it.remarks)}</span>`;
  return h;
}

function cardHTML(it, cls = '') {
  const pic = imgOf(it.pic);
  const href = `/vod/${encodeURIComponent(it.src)}/${encodeURIComponent(it.id)}`;
  const proxy = pic ? `/api/img?u=${encodeURIComponent(pic)}` : '';
  const sub = [it.year, it.area, it.type].filter(Boolean).join(' · ');
  return `<a class="card ${cls}" href="${href}" data-link title="${esc(it.name)}${it.remarks ? ' ' + esc(it.remarks) : ''}">
    <div class="poster ${pic ? 'loading' : ''}">
      ${pic
        ? `<img src="${esc(pic)}" data-proxy="${esc(proxy)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="${esc(it.name)}" />`
        : `<div class="poster-empty"></div>`}
      ${postersBadges(it)}
      <span class="play-hint"><i>▶</i></span>
    </div>
    <div class="card-title">${esc(it.name)}</div>
    <div class="card-sub">${esc(sub || ' ')}</div>
  </a>`;
}

const icons = {
  search:'<circle cx="10.8" cy="10.8" r="7.9"/><path d="m17 17 4.4 4.4"/>',
  save:'<path d="M6 3h12q1.2 0 1.2 1.5V21L12 16.3 4.8 21V4.5Q4.8 3 6 3Z"/>',
  history:'<path d="M3 10a9 9 0 1 1 1.5 7M2.8 4.5V10h5.5M12 7.5V12l3 2"/>',
  home:'<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z"/>',
  grid:'<rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/>',
  down:'<path d="m6 9 6 6 6-6"/>',
  left:'<path d="m15 5-7 7 7 7"/>',
  right:'<path d="m9 5 7 7-7 7"/>',
  close:'<path d="m6 6 12 12m0-12L6 18"/>',
  play:'<path d="M5.5 4Q5.5 1.8 7.7 3L21 11Q22.8 12 21 13L7.7 21Q5.5 22.2 5.5 20Z" fill="currentColor" stroke="none"/>',
  info:'<circle cx="12" cy="12" r="9.2"/><path d="M12 11v5m0-9v.4"/>',
  spark:'<path d="m10 3 2.2 6.8L19 12l-6.8 2.2L10 21l-2.2-6.8L1 12l6.8-2.2Z" fill="currentColor" stroke="none"/><path d="M19 2v5m-2.5-2.5h5"/>' ,
  shuffle: '<path d="M20 10a8 8 0 0 0-14-4L3 9m0-5v5h5m-4 5a8 8 0 0 0 14 4l3-3m0 5v-5h-5"/>',
};
const icon=(key,filled=false)=>`<svg aria-hidden="true" viewBox="0 0 24 24" fill="${filled?'currentColor':'none'}" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">${icons[key]}</svg>`;

/* ---------------- 顶栏与搜索 ---------------- */
function renderNav(active) {
  const cats = state.boot?.cats || [];
  const main = ['movie', 'tv', 'variety', 'anime', 'doc'];
  const link = ({ key, name }) => `<a href="${key === 'home' ? '/' : '/list/' + key}" data-link
    class="${key === 'doc' ? 'optional' : ''} ${active === key ? 'here' : ''}" ${active === key ? 'aria-current="page"' : ''}>${esc(key === 'tv' ? '剧集' : name)}</a>`;
  $('#nav').innerHTML = link({ key: 'home', name: '首页' }) + cats.filter((c) => main.includes(c.key)).map(link).join('') +
    `<button id="moreBtn" aria-controls="more" aria-expanded="false" class="${active && active !== 'home' && !main.includes(active) ? 'here' : ''}">更多${icon('down')}</button>`;
  $('#more').innerHTML = link({ key: 'all', name: '全部片库' }) + cats.filter((c) => !main.includes(c.key) || c.key === 'doc').map(link).join('') +
    '<a href="/list/all?sort=hits" data-link>热播榜</a>';
  $('#moreBtn').onclick = (e) => {
    const opened = $('#more').hidden;
    closeAccountMenu();
    $('#more').hidden = !opened;
    e.currentTarget.setAttribute('aria-expanded', opened);
    $('#more').style.right = Math.max(12, innerWidth - e.currentTarget.getBoundingClientRect().right - 22) + 'px';
  };
  for (const a of $$('.dock a, .tools a')) {
    const on = a.pathname === location.pathname || (a.pathname === '/list/all' && location.pathname.startsWith('/list/'));
    a.classList.toggle('here', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

function closeMore() {
  $('#more').hidden = true;
  $('#moreBtn')?.setAttribute('aria-expanded', 'false');
}

function renderTopStatus(sources) {
  const status = $('#sourceStatus');
  if (status && sources) status.textContent = `${sources.filter((s) => s.online).length}/${sources.length} 在线`;
}

function showSuggestions() {
  const q = $('#q').value.trim().toLowerCase();
  const picks = (state.suggestions || []).filter((it) => it.name.toLowerCase().includes(q)).slice(0, 5);
  $('#suggest').innerHTML = `<p class="muted">${picks.length ? (q ? '首页片单匹配' : '今日推荐') : '按回车搜索全部片源'}</p>` +
    picks.map((it) => `<a class="result" href="${filmPath(it)}" data-link>${filmImage(it)}<span>${esc(it.name)}<small>${esc([it.year, it.type].filter(Boolean).join(' · '))}</small></span>${icon('right')}</a>`).join('');
}

function openSearch() {
  closeAccountMenu();
  closeMore();
  $('#searchDialog').showModal();
  showSuggestions();
  $('#q').select();
}

async function ensureBoot() {
  if (state.bootPending) return state.bootPending;
  if (state.boot) return state.boot;
  state.bootPending = bootSession().finally(() => { state.bootPending = null; });
  return state.bootPending;
}

async function bootSession() {
  state.boot = await api('/api/bootstrap');
  applyBrand();
  renderNav();
  renderTopStatus(state.boot.sources);
  renderAccountChip();
  await loadMe();
  return state.boot;
}

/** 把配置里的站名刷到 logo、页脚和标题上 */
function applyBrand() {
  const name = brand();
  const logo = $('#brandText');
  const foot = $('#footBrand');
  if (logo) logo.textContent = name;
  if (foot) foot.textContent = name;
  if (!document.title || document.title.includes('正在聚合')) {
    document.title = `${name} · 免费高清影视聚合`;
  }
}

const letters=`<svg class="lettering" viewBox="0 0 228 96" aria-hidden="true"><defs><linearGradient id="sandInk" x1="0" x2="0.2" y2="1"><stop stop-color="#fffefa"/><stop offset=".5" stop-color="#fff4dc"/><stop offset="1" stop-color="#ffcd88"/></linearGradient></defs><g fill="url(#sandInk)">
<path d="M9 5Q26 8 30 15L26 26Q21 16 9 5ZM1 32Q15 32 24 42L19 51Q13 39 1 32ZM0 69Q8 72 13 66L35 29Q17 67 19 72L24 88L12 94L11 80Q10 75 0 69Z"/>
<path d="M59 3L73 6L70 10V61L59 67ZM44 22L55 28Q48 43 27 56Q39 42 44 22ZM78 20Q94 27 103 40L98 52Q89 32 78 20ZM87 45L100 51Q77 86 24 95Q72 77 87 45Z"/>
<path d="M132 11L143 15Q177 10 196 1L206 10L143 19V85H132ZM141 42H193L202 33L214 45H139ZM177 44H188V85H177ZM114 85H205L215 76L228 89H117Z"/>
</g></svg>`;
const dune=`<svg class="wordmark" viewBox="0 0 154 27" fill="none" stroke="currentColor" stroke-width="2.3" aria-label="DUNE"><path d="M1 2H13A11.5 11.5 0 0 1 13 25H1M44 1V13a12 12 0 0 0 24 0V1M87 26V14a12 12 0 0 1 24 0V26M130 2h23m-23 11.5h23M130 25h23"/></svg>`;

/* ---------------- 光影首页 ---------------- */
// 只保存选片文案与美术信息，播放、集数、收藏都取自当前站点的索引。
const features = [
  { name: '沙丘', year: '2021', genres: ['科幻', '冒险'], duration: '2小时35分', y: 32,
    wide: 'https://image.tmdb.org/t/p/original/jYEW5xZkZk2WTrdbMGAPFuBqbDc.jpg',
    text: '在厄拉科斯，香料比黄金更珍贵。家族遭到背叛后，保罗走进沙海，寻找梦中反复出现的女孩。' },
  { name: '云初令', year: '2026', genres: ['古装', '爱情'], y: 18,
    text: '曾为夫家倾尽一切的云初，重回那段婚姻的起点。这一次，她要为自己和家人改写结局。' },
  { name: '我们星球上的生命', year: '2023', genres: ['自然', '纪录片'], y: 31,
    text: '从最初的单细胞生物到冰原上的猛犸象，穿越数十亿年，见证地球上的生命如何在一次次剧变中幸存。' },
  { name: '牧神记', year: '2024', genres: ['国漫', '奇幻'], y: 21,
    text: '大墟有一句祖训：天黑，别出门。从残老村走出的少年秦牧，偏要看看黑暗里藏着怎样的世界。' },
];

function uniqueTitles(items) {
  const seen = new Set();
  return items.filter((it) => {
    if (!it || !it.pic || seen.has(it.name)) return false;
    seen.add(it.name);
    return true;
  });
}

async function featuredItems(pool) {
  // 慢查询不能拖住整页；保留已命中的精选，其他位置由首页片单补齐。
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2200);
  return Promise.all(features.map(async (feature, frame) => {
    const match = (it) => String(it.year) === feature.year &&
      (it.name === feature.name || it.name === feature.name + feature.year);
    let item = pool.find(match);
    if (!item) {
      // /list 只查站内索引，不触发在线跨源搜索。短暂复用命中项，避免返回首页时重复查库。
      if (feature.cached?.until > Date.now()) item = feature.cached.item;
      else {
        const result = await api('/api/list', { wd: feature.name, year: feature.year, limit: 12 }, controller.signal).catch(() => null);
        item = result?.items?.find(match);
        if (item) feature.cached = { item, until: Date.now() + 120000 };
      }
    }
    return item && { ...item, feature, frame };
  })).finally(() => clearTimeout(timeout));
}

function filmPath(it, play = false) {
  const id = `${encodeURIComponent(it.src)}/${encodeURIComponent(it.id)}`;
  return play ? `/play/${id}${qs({ ep: it.ep ?? 0, line: it.line ?? 0 })}` : `/vod/${id}`;
}

function filmImage(it, mode = 'poster') {
  const pic = imgOf(it.pic);
  const wide = mode !== 'poster' && it.feature?.wide;
  const proxy = pic ? `/api/img?u=${encodeURIComponent(pic)}` : '';
  // 精选海报多处复用。走站内图片缓存，失败再试原图；普通片单仍优先直连。
  const cached = !wide && it.feature && proxy;
  const src = wide || cached || pic;
  if (!src) return '';
  return `<img alt="" referrerpolicy="no-referrer" decoding="async" ${mode === 'hero' ? 'fetchpriority="high"' : 'loading="lazy"'}
    ${wide ? `class="wide" data-poster="${esc(pic)}"` : ''} data-proxy="${esc(cached ? pic : proxy)}" src="${esc(src)}" />`;
}

function tile(it, resume) {
  const pct = it.duration > 0 ? Math.min(100, Math.max(0, Math.round(100 * it.progress / it.duration) || 0)) : 0;
  const note = resume ? `第 ${Number(it.ep || 0) + 1} 集` : it.remarks?.match(/(?:更新至|第|全)\s*\d+集/)?.[0];
  const sub = resume ? `看到 ${fmtDur(it.progress)} · ${fmtWhen(it.at)}` : [it.year, it.type, it.area].filter(Boolean).join(' · ');
  return `<a class="tile${resume ? '' : ' card'}" href="${filmPath(it, resume)}" data-link title="${esc(it.name)}">
    <span class="cover"><span class="cue">${icon(resume ? 'play' : 'info')}</span>
      <span class="placeholder" aria-hidden="true">${esc(it.name)}</span>${filmImage(it)}
      ${resume ? `<span class="progress" style="--progress:${pct}%"></span>` : ''}
      ${note ? `<span class="note">${esc(note)}</span>` : ''}</span>
    <strong>${esc(it.name)}</strong><small>${esc(sub)}</small></a>`;
}

function shelf(title, items, path, kind = '') {
  if (!items.length) return '';
  const resume = kind === 'history';
  return `<section class="shelf ${kind}"><div class="shelfhead"><h2>${esc(title)}</h2>
    ${kind === 'tonight' ? `<button class="shuffle" data-shuffle>${icon('shuffle')}换一批</button>` : ''}
    <a class="link" href="${path}" data-link>查看全部${icon('right')}</a>
    <div class="switcher"><button aria-label="上一组${esc(title)}" class="round" data-shift="-1">${icon('left')}</button>
    <button aria-label="下一组${esc(title)}" class="round" data-shift="1">${icon('right')}</button></div></div>
    <div class="strip${resume ? '' : ' grid'}">${items.map((it) => tile(it, resume)).join('')}</div></section>`;
}

function initFeature(root, slides) {
  let current = 0;
  const art = $('.art', root);
  const copy = $('.copy', root);
  const controls = $('.hero-showcase', root);
  controls.innerHTML = slides.map((it, n) => `<button data-pick="${n}" data-caption="${esc(it.feature?.name || it.name)}" aria-label="切换到 ${esc(it.name)}" title="${esc(it.name)}">${filmImage(it, 'thumb')}</button>`).join('');
  $('.switch', root).hidden = slides.length < 2;
  const rand = (max) => (Math.random() * max).toFixed(1);
  $('.dust', art).innerHTML = Array.from({ length: 54 }, () =>
    `<i style="left:${rand(97)}%;top:${rand(85)}%;--d:${1 + Math.random()}px;--s:${6 + Math.random() * 5}s;--delay:-${rand(10)}s"></i>`).join('');

  function show(n) {
    current = (n + slides.length) % slides.length;
    const it = slides[current];
    const f = it.feature;
    const name = f?.name || it.name;
    const episode = it.remarks?.match(/(?:更新至|第|全)\s*\d+集/)?.[0] || (it.epCount > 1 ? it.epCount + '集' : '');
    const meta = [it.year, ...(f?.genres || [it.type, it.area]), f?.duration || episode].filter(Boolean);
    const last = getHistory().find((h) => h.src === it.src && h.id === it.id);
    art.style.setProperty('--y', (f?.y ?? 22) + '%');
    root.dataset.frame = it.frame ?? 2;
    $('img', art)?.remove();
    art.insertAdjacentHTML('afterbegin', filmImage(it, 'hero'));
    copy.innerHTML = `<div class="enter"><div class="eyebrow">${icon('spark')}今日精选</div>
      <div class="title"><h1 aria-label="${esc(name)}" class="${name.length > 3 ? 'long' : ''}">${f?.wide ? letters : esc(name)}</h1>${f?.wide ? dune : ''}</div>
      <div class="meta">${meta.map(esc).join('<i></i>')}</div><p>${esc(f?.text || it.blurb || it.remarks)}</p>
      <div class="actions"><a class="action primary" href="${filmPath(last || it, true)}" data-link>${icon('play')}${last ? '继续播放' : '立即播放'}</a>
      <button class="action save"></button><a class="round" aria-label="影片详情" title="影片详情" href="${filmPath(it)}" data-link>${icon('info')}</a></div></div>`;
    const save = $('.save', copy);
    function paint(on) {
      const label = on ? '已收藏' : '收藏';
      save.setAttribute('aria-label', on ? '取消收藏' : label);
      save.setAttribute('aria-pressed', on);
      save.innerHTML = `${icon('save', on)}<span>${label}</span>`;
    }
    paint(getFav().some((x) => x.key === it.key));
    save.onclick = () => {
      const on = toggleFav(it);
      paint(on);
      toast(on ? `已加入收藏（${meName()}）` : '已取消收藏');
    };
    $$('button', controls).forEach((b, i) => {
      b.classList.toggle('active', i === current);
      b.setAttribute('aria-pressed', i === current);
    });
  }
  $('#prev', root).onclick = () => show(current - 1);
  $('#next', root).onclick = () => show(current + 1);
  controls.onclick = (e) => {
    const pick = e.target.closest('[data-pick]');
    if (pick && +pick.dataset.pick !== current) show(+pick.dataset.pick);
  };
  let start;
  root.ontouchstart = (e) => { start = e.touches.length === 1 && e.touches[0]; };
  root.ontouchend = (e) => {
    if (!start || slides.length < 2) return;
    const end = e.changedTouches[0];
    const dx = end.clientX - start.clientX;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(end.clientY - start.clientY)) show(current + (dx < 0 ? 1 : -1));
    start = null;
  };
  show(0);
}

function bindShelves(root, pool, initial) {
  let previous = initial;
  const shuffle = $('[data-shuffle]', root);
  if (shuffle) {
    shuffle.hidden = pool.length < 2;
    shuffle.onclick = () => {
      const strip = $('.tonight .strip', root);
      const deck = pool.filter((it) => !previous.includes(it));
      if (deck.length < 12) deck.push(...previous);
      for (let j = deck.length - 1; j > 0; j--) {
        const k = Math.floor(Math.random() * (j + 1));
        [deck[j], deck[k]] = [deck[k], deck[j]];
      }
      previous = deck.slice(0, 12);
      strip.innerHTML = previous.map((it) => tile(it, false)).join('');
      strip.scrollLeft = 0;
    };
  }
  const observer = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      $('.switcher', target.parentElement).hidden = target.scrollWidth <= target.clientWidth + 1;
    }
  });
  state.shelves = observer;
  $$('.strip', root).forEach((el) => observer.observe(el));
  root.onclick = (e) => {
    const button = e.target.closest('[data-shift]');
    if (!button) return;
    const rail = $('.strip', button.closest('.shelf'));
    const end = rail.scrollWidth - rail.clientWidth;
    const dir = +button.dataset.shift;
    const left = dir > 0 && rail.scrollLeft >= end - 3 ? 0 : dir < 0 && rail.scrollLeft < 3 ? end : rail.scrollLeft + dir * rail.clientWidth;
    rail.scrollTo({ left, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  };
}

async function renderHome() {
  document.title = `${brand()} · 家庭影院`;
  renderNav('home');
  $('#app').innerHTML = `<div class="cinema" id="home"><div class="loading-hero"><div class="spinner"></div>正在准备片单…</div></div>`;
  const root = $('#home');
  const home = await api('/api/home');
  if (!root.isConnected) return;
  const sections = home.sections || [];
  const pool = uniqueTitles([...home.carousel, ...home.hot, ...sections.flatMap((s) => s.items)]);
  if (!pool.length) {
    $('.loading-hero', root).innerHTML = '<div class="spinner"></div>正在更新片库，稍后自动刷新…';
    state.retryHome = setTimeout(() => { if (root.isConnected) render(); }, 4000);
    return;
  }
  const featured = await featuredItems(pool);
  if (!root.isConnected) return;
  const slides = uniqueTitles([...featured, ...pool]).slice(0, 4);
  const cats = Object.fromEntries(sections.map((s) => [s.key, s.items]));
  const deck = uniqueTitles([...slides.slice(1), ...['movie', 'tv', 'doc', 'anime', 'variety'].flatMap((k) => cats[k]?.slice(0, 2) || []), ...pool]);
  const tonight = deck.filter((it) => it.name !== slides[0].name).slice(0, 12);
  state.suggestions = uniqueTitles([...slides, ...deck]);
  root.innerHTML = `<section class="hero hero-stage" aria-label="精选推荐"><div class="art" aria-hidden="true"><div class="haze"></div><svg class="sands" aria-hidden="true" viewBox="0 0 1500 240" preserveAspectRatio="none"><defs>
<linearGradient id="sand" x2=".14" y2="1"><stop stop-color="#e58941"/><stop offset=".35" stop-color="#b45122"/><stop offset="1" stop-color="#24181b"/></linearGradient>
<linearGradient id="ridge" x2=".06" y2="1"><stop stop-color="#ffbd68"/><stop offset=".25" stop-color="#b35121"/><stop offset="1" stop-color="#391e18"/></linearGradient>
<linearGradient id="lastDune" x2=".1" y2="1"><stop stop-color="#703619"/><stop offset=".37" stop-color="#341b13"/><stop offset="1" stop-color="#100e12"/></linearGradient>
<linearGradient id="rim" x2="1" y2=".01"><stop stop-color="#ffd78d" stop-opacity="0"/><stop offset=".48" stop-color="#ffd78d"/><stop offset=".62" stop-color="#ffbd56" stop-opacity="0"/></linearGradient>
</defs><path d="M0 36C270 13 439 75 636 98S784 104 896 117C1137 143 1313 31 1500 38V240H0Z" fill="url(#sand)"/><path d="M0 68C302 22 578 130 831 137C1154 146 1382 66 1500 42V240H0Z" fill="url(#lastDune)"/><path d="M0 72Q331 13 649 120T1500 91V240H0Z" fill="url(#ridge)"/><path d="M0 58C492 20 646 215 996 160S1326 66 1500 85V240H0Z" fill="url(#lastDune)"/><path d="M0 58C492 20 646 215 996 160S1326 66 1500 85" stroke="url(#rim)" fill="none" stroke-width="1.4"/></svg><div class="dust"></div></div><div class="copy" aria-live="polite"></div><div class="flex switch"><button class="round" id="prev" aria-label="上一部">${icon('left')}</button><div class="hero-showcase" id="heroShowcase" aria-label="推荐切换"></div><button class="round" id="next" aria-label="下一部">${icon('right')}</button></div></section>
    <div class="catalog">
      ${shelf('继续观看', getHistory().slice(0, 12), '/history', 'history')}
      ${shelf('今晚看什么', tonight, '/list/all', 'tonight')}
      ${sections.map((s) => shelf(({ movie: '电影精选', tv: '热播剧集', anime: '人气动漫', doc: '探索世界' })[s.key] || s.title, s.items, '/list/' + s.key)).join('')}
    </div>`;
  initFeature($('.hero', root), slides);
  bindShelves(root, deck, tonight);
  root.insertAdjacentHTML('afterend', `<section class="rank-panel"><div class="rank-head"><h2>片库榜单</h2>
    <div class="tabs" id="rankTabs">${[['hot','热播'], ['new','新上线'], ['score','高分'], ['lines','多线路']].map(([key, label]) =>
      `<button class="tab ${key === 'hot' ? 'on' : ''}" data-type="${key}">${label}</button>`).join('')}</div></div>
    <div class="rank-grid" id="rankBody">${rankRowsHTML(home.hot)}</div></section>`);
  const rows = $('#rankBody');
  const tabs = $$('#rankTabs button');
  for (const tab of tabs) tab.onclick = async () => {
    tabs.forEach((b) => b.classList.toggle('on', b === tab));
    try {
      const items = tab.dataset.type === 'hot' ? home.hot : (await api('/api/rank', { type: tab.dataset.type, limit: 12 })).items;
      if (tab.classList.contains('on')) rows.innerHTML = rankRowsHTML(items);
    } catch (e) { if (tab.classList.contains('on')) rows.textContent = e.message; }
  };
}

function rankRowsHTML(items) {
  if (!items || !items.length) return '<p class="desc">暂无数据</p>';
  return items
    .map((it) => {
      const pic = imgOf(it.pic);
      return `<a class="rank-row" href="/vod/${encodeURIComponent(it.src)}/${encodeURIComponent(it.id)}" data-link>
        <b class="rank-no">${it.rank || ''}</b>
        ${pic ? `<img class="rank-still" src="${esc(pic)}" data-proxy="/api/img?u=${encodeURIComponent(pic)}" loading="lazy" referrerpolicy="no-referrer" alt="" />` : '<div class="rank-still"></div>'}
        <div class="rank-info">
          <div class="rank-name">${esc(it.name)}</div>
          <div class="rank-sub">${esc([it.type, it.remarks || (it.epCount ? it.epCount + ' 集' : '')].filter(Boolean).join(' · '))}</div>
        </div>
        <span class="rank-meta">${it.lineCount > 1 ? it.lineCount + ' 线路' : scoreText(it)}</span>
      </a>`;
    })
    .join('');
}

/* ---------------- 列表页 ---------------- */
async function renderList(cat, sp) {
  const route = state.route;
  try {
    sessionStorage.setItem('hs.lastList', location.pathname + location.search);
  } catch {}
  const catName = cat === 'all' ? '全部影片' : (state.boot?.cats || []).find((c) => c.key === cat)?.name || cat;
  document.title = `${catName} - ${brand()}`;
  renderNav(cat);
  const page = Number(sp.get('page') || 1);
  const type = sp.get('type') || '';
  const area = sp.get('area') || '';
  const year = sp.get('year') || '';
  const sort = sp.get('sort') || 'time';

  $('#app').innerHTML = `<div class="wrap">
    <div class="loading-hero"><div class="spinner"></div><p>加载中…</p></div>
    <div class="skel-row">${Array.from({ length: 18 }, () => '<div class="skel-card"></div>').join('')}</div>
  </div>`;
  let data;
  try {
    data = await api('/api/list', { cat, page, type, area, year, sort, limit: 36 });
    if (route !== state.route) return;
  } catch (e) {
    if (route !== state.route) return;
    $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">⚠️</div><p>${esc(e.message)}</p></div></div>`;
    return;
  }

  const narrow = window.matchMedia('(max-width: 760px)').matches;
  const chipRow = (label, field, opts, active) => {
    if (!opts || !opts.length) return '';
    const key = cat + ':' + field;
    const isExp = expandedRows.has(key);
    const collapsedN = narrow ? 6 : 11; // 手机上少放几个，免得筛选面板占满屏
    const shown = isExp ? opts.slice(0, 40) : opts.slice(0, collapsedN);
    const all = `<a class="chip ${!active ? 'on' : ''}" href="${linkWith({ [field]: '', page: 1 })}" data-link>全部</a>`;
    const rest = shown
      .map((o) => `<a class="chip ${active === o.name ? 'on' : ''}" href="${linkWith({ [field]: o.name, page: 1 })}" data-link>${esc(o.name)}<em>${o.n}</em></a>`)
      .join('');
    const more =
      opts.length > collapsedN
        ? `<span class="chip chip-toggle" data-expand="${esc(key)}">${isExp ? '收起 ▴' : '全部 ' + opts.length + ' 项 ▾'}</span>`
        : '';
    return `<div class="filter-row"><div class="filter-label">${label}</div><div class="chips">${all}${rest}${more}</div></div>`;
  };

  function linkWith(patch) {
    const params = { type, area, year, sort, ...patch };
    for (const k of Object.keys(params)) if (!params[k] || params[k] === 'time') delete params[k];
    return `/list/${cat}${qs(params)}`;
  }

  const sortRow = `<div class="filter-row"><div class="filter-label">排序</div><div class="chips">
    ${[
      ['time', '最近更新'],
      ['hits', '最多播放'],
      ['score', '评分最高'],
      ['lines', '线路最多'],
    ]
      .map(([k, n]) => `<a class="chip ${sort === k ? 'on' : ''}" href="${linkWith({ sort: k, page: 1 })}" data-link>${n}</a>`)
      .join('')}
  </div></div>`;

  const items = data.items || [];
  const grid = items.length
    ? `<div class="grid">${items.map((it) => cardHTML(it)).join('')}</div>`
    : `<div class="empty"><div class="big">🍿</div><p>这个分类暂时没有内容，换一个筛选条件试试。</p></div>`;

  const pager = buildPager(data.page, data.pages, (p) => linkWith({ page: p }));

  const hasFilter = !!(type || area || year || sort !== 'time');
  $('#app').innerHTML = `<div class="wrap">
    <div class="page-title"><h1>${esc(catName)}</h1><span class="count">共 ${data.total} 部作品 · 第 ${data.page}/${data.pages} 页</span></div>
    <div class="filters${hasFilter ? ' open' : ''}" id="filters">
      ${chipRow('分类', 'type', data.facets?.type || [], type)}
      <div class="filters-more">
        ${chipRow('地区', 'area', data.facets?.area || [], area)}
        ${chipRow('年份', 'year', data.facets?.year || [], year)}
        ${sortRow}
      </div>
      <button class="filters-toggle" id="filtersToggle" type="button">${hasFilter ? '收起筛选 ▴' : '更多筛选（地区/年份/排序）▾'}</button>
    </div>
    ${grid}
    ${pager}
  </div>`;

  const fToggle = $('#filtersToggle');
  if (fToggle) {
    fToggle.onclick = () => {
      const on = $('#filters').classList.toggle('open');
      fToggle.textContent = on ? '收起筛选 ▴' : '更多筛选（地区/年份/排序）▾';
    };
  }
}

function buildPager(page, pages, hrefOf) {
  if (pages <= 1) return '';
  const out = [];
  const mk = (p, label, cls = '') => `<a class="${cls}" href="${hrefOf(p)}" data-link>${label}</a>`;
  out.push(page > 1 ? mk(page - 1, '上一页') : `<span class="disabled">上一页</span>`);
  const nums = new Set([1, pages, page, page - 1, page + 1, page - 2, page + 2]);
  const list = [...nums].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  let last = 0;
  for (const n of list) {
    if (n - last > 1) out.push('<span>…</span>');
    out.push(n === page ? `<span class="on">${n}</span>` : mk(n, n));
    last = n;
  }
  out.push(page < pages ? mk(page + 1, '下一页') : `<span class="disabled">下一页</span>`);
  return `<div class="pager">${out.join('')}</div>`;
}

/* ---------------- 搜索页 ---------------- */
async function renderSearch(sp) {
  const route = state.route;
  const wd = (sp.get('wd') || '').trim();
  document.title = wd ? `${wd} 的搜索结果 - ${brand()}` : `搜索 - ${brand()}`;
  renderNav();
  $('#q').value = wd;
  if (!wd) {
    $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">🔍</div><p>输入片名开始搜索，会同时检索本地索引和全部在线片源。</p></div></div>`;
    return;
  }
  $('#app').innerHTML = `<div class="wrap"><div class="loading-hero"><div class="spinner"></div><p>正在多源搜索「${esc(wd)}」…</p></div></div>`;
  let data;
  try {
    data = await api('/api/search', { wd, limit: 48 });
    if (route !== state.route) return;
  } catch (e) {
    if (route !== state.route) return;
    $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">⚠️</div><p>${esc(e.message)}</p></div></div>`;
    return;
  }
  const items = data.items || [];
  $('#app').innerHTML = `<div class="wrap">
    <div class="page-title"><h1>搜索：${esc(wd)}</h1><span class="count">找到 ${data.total} 部相关作品</span></div>
    ${items.length
      ? `<div class="grid">${items.map((it) => cardHTML(it)).join('')}</div>`
      : `<div class="empty"><div class="big">😶‍🌫️</div><p>没搜到「${esc(wd)}」。试试换个关键词，或去掉季数/副标题。</p></div>`}
  </div>`;
}

/* ---------------- 详情页 ---------------- */
async function renderDetail(src, id) {
  const route = state.route;
  renderNav();
  $('#app').innerHTML = `<div class="wrap"><div class="loading-hero"><div class="spinner"></div><p>正在汇总各站线路…</p></div></div>`;
  let data;
  try {
    data = await api('/api/detail', { src, id });
    if (route !== state.route) return;
  } catch (e) {
    if (route !== state.route) return;
    $('#app').innerHTML = /索引里没有|404/.test(e.message)
      ? notFoundHTML(e.message)
      : `<div class="wrap"><div class="empty"><div class="big">⚠️</div><p>${esc(e.message)}</p></div></div>`;
    return;
  }
  const it = data.item;
  document.title = `${it.name} - 免费在线观看 - ${brand()}`;
  data.lines.forEach((l, i) => (l._idx = i));
  const hist = getHistory().find((h) => h.src === it.src && h.id === it.id);
  const lastWatched = hist ? { line: hist.line ?? -1, ep: hist.ep ?? -1 } : null;
  const faved = getFav().some((x) => x.key === it.key);
  const pic = imgOf(it.pic);
  const tagList = [it.type, it.year, it.area, it.lang].filter(Boolean);

  const lineTabs = (data.lines || [])
    .map(
      (l, i) => `<button class="line-tab ${i === 0 ? 'on' : ''}" data-line="${i}">
        ${esc(l.srcName)} · ${esc(l.line)} <small>${l.epCount} 集</small>
      </button>`
    )
    .join('');

  $('#app').innerHTML = `<div class="wrap detail">
    <div class="detail-bg">${pic ? `<img src="${esc(pic)}" data-proxy="/api/img?u=${encodeURIComponent(pic)}" referrerpolicy="no-referrer" alt="" />` : ''}</div>
    <div class="breadcrumb"><a href="/" data-link>首页</a> / <a href="/list/${it.cat}" data-link>${esc((state.boot?.cats || []).find((c) => c.key === it.cat)?.name || '影片')}</a> / ${esc(it.name)}</div>
    <div class="detail-main">
      <div class="detail-poster">
        ${pic ? `<img src="${esc(pic)}" data-proxy="/api/img?u=${encodeURIComponent(pic)}" referrerpolicy="no-referrer" alt="${esc(it.name)}" />` : ''}
      </div>
      <div class="detail-info">
        <h1>${esc(it.name)}</h1>
        ${it.sub ? `<div class="detail-sub">${esc(it.sub)}</div>` : ''}
        <div class="tag-row">
          ${tagList.map((t, i) => `<span class="tag ${i === 0 ? 'accent' : ''}">${esc(t)}</span>`).join('')}
          ${it.remarks ? `<span class="tag">${esc(it.remarks)}</span>` : ''}
          <span class="tag accent">${data.lines.length} 条线路</span>
          ${scoreText(it) ? `<span class="tag">${scoreText(it)}</span>` : ''}
        </div>
        <div class="meta-grid">
          ${it.actor ? `<div><b>主演</b>${esc(it.actor)}</div>` : ''}
          ${it.director ? `<div><b>导演</b>${esc(it.director)}</div>` : ''}
          ${it.epCount ? `<div><b>集数</b>${it.epCount} 集</div>` : ''}
          ${it.time ? `<div><b>更新</b>${fmtTime(it.time)}</div>` : ''}
          <div><b>片源</b>${esc(data.sources.map((s) => (state.boot?.sources || []).find((x) => x.key === s)?.name || s).join('、'))}</div>
        </div>
        ${it.content ? `<p class="desc clamp" id="desc">${esc(it.content)}</p><span class="text-toggle" id="descToggle">展开</span>` : ''}
        <div class="hero-actions" style="margin-top:18px">
          <a class="btn btn-primary" id="playNow" href="/play/${encodeURIComponent(it.src)}/${encodeURIComponent(it.id)}?line=0&ep=0" data-link>▶ 立即播放</a>
          <button class="btn btn-ghost" id="favBtn">${faved ? '★ 已收藏' : '☆ 收藏'}</button>
          <button class="btn btn-ghost" id="copyBtn">复制链接</button>
        </div>
      </div>
    </div>

    <div class="lines-panel">
      <div class="section-head"><h2>播放线路</h2><span class="card-sub" id="lineHint">共 ${data.lines.length} 条${data.pending > 0 ? ' · 还有 ' + data.pending + ' 个源在加载…' : ''}，点击选集开播</span></div>
      <div class="line-tabs" id="lineTabs">${lineTabs}</div>
      <div class="eps" id="eps">${episodesHTML(data.lines[0], lastWatched)}</div>
    </div>

    ${(data.related || []).length
      ? `<section class="section" style="margin-top:34px">
          <div class="section-head"><h2>相关推荐</h2></div>
          <div class="grid">${data.related.map((r) => cardHTML(r)).join('')}</div>
        </section>`
      : ''}
  </div>`;

  // 线路切换（抽成函数，补齐线路后可以重绑）
  const bindLineTabs = () => {
    const tabsHtml = data.lines
      .map(
        (l, i) =>
          `<button class="line-tab" data-line="${i}" data-key="${esc(l.src + '|' + l.id + '|' + l.line)}">${esc(l.srcName)} · ${esc(l.line)} <small>${l.epCount} 集</small></button>`
      )
      .join('');
    $('#lineTabs').innerHTML = tabsHtml;
    const picked = Math.min(activeLine, data.lines.length - 1);
    selectLine(picked < 0 ? 0 : picked);
    $$('.line-tab').forEach((btn) => {
      btn.onclick = () => selectLine(Number(btn.dataset.line));
    });
  };
  const selectLine = (idx) => {
    activeLine = idx;
    $$('.line-tab').forEach((b) => b.classList.toggle('on', Number(b.dataset.line) === idx));
    $('#eps').innerHTML = episodesHTML(data.lines[idx], lastWatched);
  };
  let activeLine = 0;
  bindLineTabs(); // 首屏就绑好点击事件
  // 线路测速（后台进行，不阻塞渲染）：最快的打 ⚡，「立即播放」也指向它
  if (data.lines.length > 1) {
    api('/api/probe', { src: it.src, id: it.id })
      .then((p) => {
        if (!p || !p.fastest) return;
        const idx = data.lines.findIndex(
          (l) => l.src === p.fastest.src && l.id === p.fastest.id && l.line === p.fastest.line
        );
        if (idx < 0) return;
        $$('.line-tab').forEach((t, i) => {
          if (i === idx && !t.querySelector('.fast-tag')) {
            t.insertAdjacentHTML('beforeend', '<span class="fast-tag">⚡ 最快</span>');
          }
        });
        const btn = $('#playNow');
        if (btn) {
          const best = data.lines[idx];
          btn.href = `/play/${encodeURIComponent(best.src)}/${encodeURIComponent(best.id)}?line=${idx}&ln=${encodeURIComponent(best.line)}&ep=0`;
        }
        const hint = $('#lineHint');
        if (hint) hint.textContent = `共 ${data.lines.length} 条 · 已测速，⚡ 是当前最快的线路`;
      })
      .catch(() => {});
  }

  // 首屏只给了前几条线路，其余的异步补齐
  if (data.pending > 0) {
    api('/api/detail/lines', { src: it.src, id: it.id })
      .then((r) => {
        if (!r.lines || r.lines.length <= data.lines.length) {
          const hint = $('#lineHint');
          if (hint) hint.textContent = `共 ${data.lines.length} 条，点击选集开播`;
          return;
        }
        const cur = data.lines[activeLine];
        data.lines = r.lines;
        data.lines.forEach((l, i) => (l._idx = i));
        const keep = data.lines.findIndex((l) => cur && l.src === cur.src && l.id === cur.id && l.line === cur.line);
        activeLine = keep >= 0 ? keep : 0;
        bindLineTabs();
        const hint = $('#lineHint');
        if (hint) hint.textContent = `共 ${data.lines.length} 条，点击选集开播`;
      })
      .catch(() => {});
  }

  // 超长剧集：展开 / 收起
  $('#eps').addEventListener('click', (e) => {
    const t = e.target.closest('[data-eps]');
    if (!t) return;
    e.preventDefault();
    const k = t.dataset.eps;
    if (expandedEps.has(k)) expandedEps.delete(k);
    else expandedEps.add(k);
    $('#eps').innerHTML = episodesHTML(data.lines[activeLine], lastWatched);
  });

  // 展开简介
  const toggle = $('#descToggle');
  if (toggle) toggle.onclick = () => {
    const d = $('#desc');
    const on = d.classList.toggle('clamp');
    toggle.textContent = on ? '展开' : '收起';
  };

  $('#favBtn').onclick = () => {
    const added = toggleFav(it);
    $('#favBtn').textContent = added ? '★ 已收藏' : '☆ 收藏';
    $('#favBtn').classList.toggle('is-fav', added);
    toast(added ? '已加入收藏' : '已取消收藏');
  };
  $('#copyBtn').onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      toast('链接已复制');
    } catch {
      toast('复制失败，请手动复制地址栏', true);
    }
  };
}

function episodesHTML(line, lastWatched) {
  if (!line) return '<p class="ep-note">这部片子暂时没有可播放的线路。</p>';
  const eps = line.episodes || [];
  const key = `${line.src}:${line.id}:${line._idx ?? 0}`;
  const expanded = expandedEps.has(key);
  const limit = expanded || eps.length <= 60 ? eps.length : 60;
  const lw = lastWatched && lastWatched.line === (line._idx ?? 0) ? lastWatched.ep : -1;
  const html = eps
    .slice(0, limit)
    .map(
      (e, i) => `<a class="ep ${i === lw ? 'last-watched' : ''}" href="/play/${encodeURIComponent(line.src)}/${encodeURIComponent(line.id)}?line=${line._idx ?? 0}&ln=${encodeURIComponent(line.line)}&ep=${i}" data-link title="${esc(e.name)}">${esc(e.name)}</a>`
    )
    .join('');
  const more = eps.length > 60
    ? `<span class="ep ep-toggle" data-eps="${esc(key)}">${expanded ? '收起 ▴' : `全部 ${eps.length} 集 ▾`}</span>`
    : '';
  return html + more;
}

/* ---------------- 下载弹窗 ---------------- */
async function openDownloadModal({ it, line, lineName, ep, epName }) {
  const q = `src=${encodeURIComponent(it.src)}&id=${encodeURIComponent(it.id)}&line=${line}&ep=${ep}`;
  let caps = { ffmpeg: false };
  try {
    caps = await api('/api/caps');
  } catch {}

  const ov = document.createElement('div');
  ov.className = 'modal-mask';
  ov.innerHTML = `<div class="modal dl-modal">
    <h3>下载到设备</h3>
    <p class="desc" style="margin:0 0 14px">
      ${esc(it.name)} · ${esc(epName)}<br />
      <span class="card-sub">${esc(lineName || '')} 线路</span>
    </p>
    <a class="btn btn-primary dl-main" href="/api/dl?${q}${caps.ffmpeg ? '' : '&fmt=ts'}" download>
      ⬇ 下载这一集${caps.ffmpeg ? '（MP4）' : '（.ts）'}
    </a>
    <p class="desc dl-hint">
      点一下就开始下载，完成后在浏览器的「下载」里可以找到，<b>双击就能播放</b>；
      手机上下载完会进「文件 / 下载」目录，用系统播放器打开即可。
    </p>

    <details class="dl-more">
      <summary>其他方式 / 说明</summary>
      <div class="dl-actions">
        <button class="btn btn-ghost btn-sm" data-copy="m3u8">复制 m3u8 直链（给下载器）</button>
        <button class="btn btn-ghost btn-sm" data-copy="ffmpeg">复制 ffmpeg 命令</button>
      </div>
      <p class="desc dl-tip">
        · 走服务器下载，几百 MB 一集，会占用你这边的带宽。<br />
        · ${caps.ffmpeg ? '服务器已装 ffmpeg，下载即 MP4（原画质转封装，不重新编码）。' : '<b>服务器没找到 ffmpeg</b>，只能下 .ts；播放器打不开的话用 VLC / PotPlayer，或者装上 ffmpeg 后重启。'}<br />
        · 1 个 IP 同时最多 3 个下载任务，断了重新点即可。
      </p>
    </details>

    <div class="modal-actions"><button class="btn btn-ghost btn-sm" id="dlClose">关闭</button></div>
  </div>`;
  document.body.appendChild(ov);
  const close = () => ov.remove();
  $('#dlClose').onclick = close;
  ov.onclick = (e) => {
    if (e.target === ov) close();
  };

  ov.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const r = await api('/api/playurl', { src: it.src, id: it.id, line, ep });
        if (btn.dataset.copy === 'm3u8') {
          await navigator.clipboard.writeText(r.url);
          toast('m3u8 直链已复制');
        } else {
          const cmd = `ffmpeg -i "${r.url}" -c copy "${safeFile(`${it.name} ${epName}`)}.mp4"`;
          await navigator.clipboard.writeText(cmd);
          toast('ffmpeg 命令已复制');
        }
      } catch (e) {
        toast('复制失败：' + e.message, true);
      }
    };
  });
}

function safeFile(s) {
  return String(s || 'video').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 60) || 'video';
}

/* ---------------- 播放页 ---------------- */
/* hls.js 按需加载：只有播放页才需要它，405KB 不该拖累首屏 */
let hlsLoading = null;
function ensureHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsLoading) return hlsLoading;
  hlsLoading = new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = '/assets/vendor/hls.min.js';
    s.onload = () => resolve(window.Hls || null);
    s.onerror = () => resolve(null);
    document.head.appendChild(s);
  });
  return hlsLoading;
}

async function renderPlay(src, id, sp) {
  const route = state.route;
  renderNav();
  $('#app').innerHTML = '<div class="loading-hero"><div class="spinner"></div>正在准备播放线路…</div>';
  let data;
  try {
    // 播放页需要完整线路表（URL 里的 line 序号要对得上），所以拿全量
    data = await api('/api/detail', { src, id, full: 1 });
    if (route !== state.route) return;
  } catch (e) {
    if (route !== state.route) return;
    $('#app').innerHTML = /索引里没有|404/.test(e.message)
      ? notFoundHTML(e.message)
      : `<div class="wrap"><div class="empty"><div class="big">⚠️</div><p>${esc(e.message)}</p></div></div>`;
    return;
  }
  const it = data.item;
  const lines = data.lines || [];
  if (!lines.length) {
    $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">😵</div><p>没有可用线路。</p><p><a class="text-toggle" href="/vod/${esc(it.src)}/${esc(it.id)}" data-link>返回详情页</a></p></div></div>`;
    return;
  }
  // 优先用线路名（ln）定位，避免线路顺序变化导致放错集；老链接退回用序号
  const wantLn = sp.get('ln') || '';
  let lineIdx = Number(sp.get('line') || 0);
  if (wantLn) {
    const byName = lines.findIndex((l) => l.line === wantLn);
    if (byName >= 0) lineIdx = byName;
  }
  lineIdx = Math.min(lines.length - 1, Math.max(0, lineIdx));
  let epIdx = Math.max(0, Number(sp.get('ep') || 0));
  lines.forEach((l, i) => (l._idx = i));
  epIdx = Math.min(lines[lineIdx].episodes.length - 1, epIdx);
  const resumeKey = it.key || it.src + ':' + it.id;
  const lastEp = localRead('resume', {})[resumeKey]?.ep ?? -1;

  document.title = `${it.name} ${lines[lineIdx].episodes[epIdx].name} - 在线播放 - ${brand()}`;
  const pic = imgOf(it.pic);

  $('#app').innerHTML = `<div class="wrap">
    <div class="breadcrumb"><a href="/" data-link>首页</a> / <a href="/vod/${encodeURIComponent(it.src)}/${encodeURIComponent(it.id)}" data-link>${esc(it.name)}</a> / 第 ${epIdx + 1} 集</div>
    <div class="player-page">
      <div>
        <div class="player-wrap" id="playerWrap">
          <video id="video" controls playsinline preload="metadata" poster="${esc(pic)}"></video>
          <div class="hud" id="hud"></div>
          <div class="player-overlay" id="overlay">
            <div>
              <div class="player-loading" id="ovSpin"></div>
              <div class="ov-title" id="ovTitle">正在连接片源…</div>
              <div class="ov-desc" id="ovDesc">当前线路：${esc(lines[lineIdx].srcName)} · ${esc(lines[lineIdx].line)}</div>
              <button class="btn btn-primary btn-sm" id="ovRetry" style="display:none">重新加载</button>
            </div>
          </div>
        </div>
        <div class="player-head">
          <div>
            <h1>${esc(it.name)} <span style="color:var(--muted);font-size:14px">· ${esc(lines[lineIdx].episodes[epIdx].name)}</span></h1>
            <div class="sub">${esc([it.type, it.year, it.area].filter(Boolean).join(' · '))} · ${lines.length} 条线路可选</div>
          </div>
          <div class="player-tools">
            <select class="select" id="lineSel">
              ${lines.map((l, i) => `<option value="${i}" ${i === lineIdx ? 'selected' : ''}>${esc(l.srcName)} · ${esc(l.line)}（${l.epCount}集）</option>`).join('')}
            </select>
            <button class="btn btn-ghost btn-sm" id="nextEp">下一集 ›</button>
            <button class="btn btn-ghost btn-sm" id="favBtn">☆ 收藏</button>
            <button class="btn btn-ghost btn-sm" id="dlBtn">⬇ 下载</button>
            <button class="btn btn-ghost btn-sm" id="fsBtn">全屏</button>
            <a class="btn btn-ghost btn-sm" href="/vod/${encodeURIComponent(it.src)}/${encodeURIComponent(it.id)}" data-link>详情</a>
          </div>
        </div>
        <div class="keyhint">快捷键：<kbd>空格</kbd> 暂停/播放 · <kbd>←</kbd><kbd>→</kbd> 快退/快进 10s（<b>长按 →</b> 3× 倍速，<b>长按 ←</b> 连续后退）· <kbd>↑</kbd><kbd>↓</kbd> 音量 · <kbd>F</kbd> 全屏 · <kbd>N</kbd> 下一集　｜　手机：长按屏幕 2× 倍速，左右滑动快进快退，轻点暂停</div>
      </div>
      <aside class="ep-side">
        <div class="side-head"><h3>选集</h3><span id="epCount">${lines[lineIdx].epCount} 集</span></div>
        <div class="ep-list" id="epList">${epSideHTML(lines[lineIdx], epIdx, lastEp)}</div>
      </aside>
    </div>

    ${it.content ? `<div class="card-box" style="margin-top:22px">
      <div class="panel-head"><h3>剧情简介</h3><span class="card-sub">${esc([it.type, it.year, it.area, it.remarks].filter(Boolean).join(' · '))}</span></div>
      <p class="desc" style="margin:0">${esc(it.content)}</p>
    </div>` : ''}

    ${(data.related || []).length
      ? `<section class="section" style="margin-top:26px">
          <div class="section-head"><h2>看完这部，再看这些</h2><a class="more" href="/list/${it.cat}" data-link>更多 ›</a></div>
          <div class="grid">${data.related.slice(0, 12).map((r) => cardHTML(r)).join('')}</div>
        </section>`
      : ''}
  </div>`;

  await ensureHls(); // 播放器内核按需加载（首屏不加载），加载完再初始化
  initPlayer({ video: $('#video'), overlay: $('#overlay'), it, line: lines[lineIdx], epIdx });
  // 播放页标出最快线路；若是从首页「立即播放 / 继续播放」这类默认入口进来的（URL 没带 ln=），
  // 直接自动切到测速最快的那条（v38 首页改成直链播放后，这条路绕开了详情页的自动选线）
  if (lines.length > 1) {
    api('/api/probe', { src: it.src, id: it.id })
      .then((p) => {
        if (!p || !p.fastest) return;
        const idx = lines.findIndex(
          (l) => l.src === p.fastest.src && l.id === p.fastest.id && l.line === p.fastest.line
        );
        const sel = $('#lineSel');
        if (idx >= 0 && sel) {
          const opt = sel.options[idx];
          if (opt && !opt.textContent.includes('⚡')) opt.textContent += ' ⚡最快';
        }
        if (!wantLn && idx >= 0 && idx !== lineIdx) {
          const best = lines[idx];
          toast(`已自动切到最快线路：${best.srcName}`);
          nav(`/play/${encodeURIComponent(best.src)}/${encodeURIComponent(best.id)}?line=${idx}&ln=${encodeURIComponent(best.line)}&ep=${epIdx}`, { replace: true });
        }
      })
      .catch(() => {});
  }

  const activeRow = $('#epList .ep-row.on');  if (activeRow) activeRow.scrollIntoView({ block: 'center' });

  const go = (l, e) => {
    // 带上线路名 ln：之后刷新/前进后退都能定位到同一条线路，也不会被"自动选最快"覆盖掉用户的手动选择
    nav(`/play/${encodeURIComponent(it.src)}/${encodeURIComponent(it.id)}?line=${l}&ln=${encodeURIComponent(lines[l]?.line || '')}&ep=${e}`);
  };

  $('#lineSel').onchange = (e) => go(Number(e.target.value), 0);

  // 收藏（播放页）
  const favBtn = $('#favBtn');
  const favItem = { key: it.key || `${it.src}:${it.id}`, name: it.name, pic: it.pic, src: it.src, id: it.id };
  const paintFav = () => {
    const on = getFav().some((x) => x.key === favItem.key);
    favBtn.textContent = on ? '★ 已收藏' : '☆ 收藏';
    favBtn.classList.toggle('is-fav', on);
  };
  paintFav();
  favBtn.onclick = () => {
    const added = toggleFav(favItem);
    paintFav();
    toast(added ? `已加入收藏（${meName()}）` : '已取消收藏');
  };

  // 下载
  $('#dlBtn').onclick = () =>
    openDownloadModal({
      it,
      line: lineIdx,
      lineName: `${lines[lineIdx].srcName} · ${lines[lineIdx].line}`,
      ep: epIdx,
      epName: lines[lineIdx].episodes[epIdx].name,
    });
  $('#nextEp').onclick = () => {
    if (epIdx + 1 < lines[lineIdx].episodes.length) go(lineIdx, epIdx + 1);
    else toast('已经是最后一集了');
  };
  $('#fsBtn').onclick = () => {
    const w = $('#playerWrap');
    if (document.fullscreenElement) document.exitFullscreen();
    else w.requestFullscreen?.();
  };
  $('#epList').onclick = (e) => {
    const row = e.target.closest('.ep-row');
    if (row) go(lineIdx, Number(row.dataset.ep));
  };

  // 用 window 的「捕获阶段」监听：比 <video controls> 内部的原生控件先拿到方向键，
  // 并 stopPropagation，避免原生控件把 ← → 解释成"快进/快退"，出现"突然暴快"。
  const onKeyDown = (e) => {
    const v = $('#video');
    if (!v) return;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;

    // 长按 ← → ：右=倍速，左=连续回退；短按仍是 ±10s
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation(); // 别让原生控件也处理
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      // 用"按下的键"集合判断，重复 keydown（系统自动重复 / 不标 repeat 的键盘 / 远程桌面）一律忽略
      if (heldKeys.has(e.key)) return;
      heldKeys.add(e.key);
      holdDir = dir;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => startHold(dir), 220);
      return;
    }

    if (e.code === 'Space') { e.preventDefault(); e.stopPropagation(); v.paused ? v.play() : v.pause(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); v.volume = Math.min(1, v.volume + 0.1); hud(`🔊 ${Math.round(v.volume * 100)}%`); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); v.volume = Math.max(0, v.volume - 0.1); hud(`🔉 ${Math.round(v.volume * 100)}%`); }
    else if (e.key.toLowerCase() === 'f') { $('#fsBtn').click(); }
    else if (e.key.toLowerCase() === 'n') { $('#nextEp').click(); }
  };

  const onKeyUp = (e) => {
    const v = $('#video');
    if (!v) return;
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    // 没记录过"按下"的 keyup（重复事件、窗口失焦后回来）直接丢弃，避免又补一次 ±10s
    if (!heldKeys.has(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    heldKeys.delete(e.key);
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    clearTimeout(holdTimer);
    holdTimer = null;
    holdDir = 0;

    if (holdActive) { stopHold(); return; } // 长按结束：只恢复速度，不跳转
    stopHold(true);

    // 短按：±10 秒（加个节流，避免事件连发时叠加成大跳）
    const now = Date.now();
    if (now - lastSeekAt < 120) return;
    lastSeekAt = now;
    if (dir > 0) {
      v.currentTime = Math.min(v.duration || 1e9, v.currentTime + 10);
      hud('⏩ +10 秒');
    } else {
      v.currentTime = Math.max(0, v.currentTime - 10);
      hud('⏪ -10 秒');
    }
  };

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);

  /* ---- 长按加速：右键倍速、左键连续回退 ---- */
  const hudEl = $('#hud');
  let hudTimer = null;
  function hud(text) {
    if (!hudEl) return;
    clearTimeout(hudTimer);
    if (!text) {
      hudEl.classList.remove('on');
      hudTimer = setTimeout(() => { hudEl.textContent = ''; }, 200);
      return;
    }
    hudEl.textContent = text;
    hudEl.classList.add('on');
    hudTimer = setTimeout(() => hudEl.classList.remove('on'), 1400);
  }

  const heldKeys = new Set();
  let holdTimer = null;
  let holdDir = 0;
  let holdActive = false;
  let rewinding = false;
  let wasPlaying = false;
  let rewindTimer = null;
  let lastSeekAt = 0;
  const HOLD_RATE = 3;

  function startHold(dir) {
    const v = $('#video');
    if (!v) return;
    if (v.playbackRate > 1.2) v.playbackRate = 1; // 上次没收干净先归位，避免越叠越快
    holdActive = true;
    if (dir > 0) {
      v.playbackRate = HOLD_RATE;
      if (v.paused) v.play().catch(() => {});
      hud(`▶▶ ${HOLD_RATE}× 倍速播放（松开恢复）`);
    } else {
      wasPlaying = !v.paused;
      if (!v.paused) v.pause();
      hud('◀◀ 连续后退（松开停止）');
      rewinding = true;
      rewindLoop();
    }
  }

  /** 逐段回退：等上一次 seek 完成再跳，避免请求被丢弃导致"退不动" */
  async function rewindLoop() {
    while (rewinding) {
      const v = $('#video');
      if (!v) break;
      v.currentTime = Math.max(0, v.currentTime - 1.5);
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 400);
        v.addEventListener('seeked', () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
  }

  function stopHold(quiet) {
    const v = $('#video');
    rewinding = false;
    clearTimeout(rewindTimer);
    rewindTimer = null;
    if (v) {
      v.playbackRate = 1; // 永远回到 1 倍，绝不叠加
      if (wasPlaying) v.play().catch(() => {});
    }
    wasPlaying = false;
    holdActive = false;
    if (!quiet) hud('');
  }

  // 窗口失焦 / 切后台：万一漏了 keyup，别让视频一直 3 倍速跑
  const onBlur = () => {
    if (holdActive) stopHold(true);
    clearTimeout(holdTimer);
    holdDir = 0;
    heldKeys.clear(); // 失焦后收不到 keyup，清掉状态，避免下次误判
  };
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) onBlur();
  });
  state.playerCleanups = state.playerCleanups || [];
  state.playerCleanups.push(() => window.removeEventListener('blur', onBlur));
  state.playerCleanups.push(() => window.removeEventListener('keydown', onKeyDown, true));
  state.playerCleanups.push(() => window.removeEventListener('keyup', onKeyUp, true));

  /* ---- 触屏 / 鼠标：长按倍速、左右拖动快进快退、轻点暂停 ---- */
  const wrapEl = $('#playerWrap');
  let pStartX = 0;
  let pStartY = 0;
  let pStartAt = 0;
  let pMode = '';
  let pTimer = null;
  let pSeekTo = 0;
  let pSeekBase = 0;
  let pRate = 1;

  wrapEl.addEventListener('pointerdown', (e) => {
    const v = $('#video');
    if (!v) return;
    if (e.target.closest('button, select, a, input')) return;
    const rect = wrapEl.getBoundingClientRect();
    if (e.clientY > rect.bottom - 62) return; // 别抢原生控制条
    pStartX = e.clientX;
    pStartY = e.clientY;
    pStartAt = Date.now();
    pMode = '';
    pRate = v.playbackRate || 1;
    clearTimeout(pTimer);
    pTimer = setTimeout(() => {
      const vid = $('#video');
      if (!vid || Date.now() - pStartAt < 360) return;
      pMode = 'speed';
      vid.playbackRate = 2;
      if (vid.paused) vid.play().catch(() => {});
      hud('▶▶ 2× 倍速（松手恢复）');
    }, 380);
  });

  wrapEl.addEventListener('pointermove', (e) => {
    const v = $('#video');
    if (!v || !pStartAt) return;
    const dx = e.clientX - pStartX;
    if (!pMode && Math.abs(dx) > 24) {
      clearTimeout(pTimer);
      pMode = 'seek';
      pSeekBase = v.currentTime;
    }
    if (pMode === 'seek') {
      if (e.cancelable) e.preventDefault();
      const span = Math.max(240, window.innerWidth * 0.85);
      const delta = Math.round((dx / span) * 120); // 划满一屏 ≈ 120 秒
      pSeekTo = Math.max(0, Math.min(v.duration || 1e9, (pSeekBase || v.currentTime) + delta));
      hud(`${delta >= 0 ? '⏩ 快进' : '⏪ 快退'} ${fmtDur(pSeekTo)}（${delta > 0 ? '+' : ''}${delta}s）`);
    }
  }, { passive: false });

  wrapEl.addEventListener('pointerup', (e) => {
    const v = $('#video');
    clearTimeout(pTimer);
    if (!v) return;
    if (pMode === 'speed') {
      v.playbackRate = pRate || 1;
      hud('');
    } else if (pMode === 'seek') {
      v.currentTime = pSeekTo;
      hud('');
    } else if (Date.now() - pStartAt < 320 && Math.abs(e.clientX - pStartX) < 16) {
      // 轻点：播放 / 暂停
      if (v.paused) v.play().catch(() => {});
      else v.pause();
    }
    pMode = '';
    pStartAt = 0;
  });

  const cancelPointer = () => {
    clearTimeout(pTimer);
    if (pMode === 'speed' || pMode === 'seek') {
      const v = $('#video');
      if (v) v.playbackRate = pRate || 1;
      hud('');
    }
    pMode = '';
    pStartAt = 0;
  };
  wrapEl.addEventListener('pointercancel', cancelPointer);
  wrapEl.addEventListener('pointerleave', cancelPointer);
}

function epSideHTML(line, activeIdx, lastEp = -1) {
  return (line.episodes || [])
    .map(
      (e, i) => `<div class="ep-row ${i === activeIdx ? 'on' : ''} ${i < lastEp ? 'watched' : ''} ${i === lastEp ? 'last' : ''}" data-ep="${i}">
        <span class="dot"></span>
        <span class="idx">${i + 1}</span><span class="nm">${esc(e.name)}</span>
      </div>`
    )
    .join('');
}

/* ---------------- 播放器生命周期 ---------------- */
/** 离开播放页时清掉定时器和事件，避免旧播放器继续写历史 / 泄漏 */
function cleanupPlayer() {
  (state.playerTimers || []).forEach((t) => clearInterval(t));
  state.playerTimers = [];
  (state.playerCleanups || []).forEach((fn) => {
    try {
      fn();
    } catch {}
  });
  state.playerCleanups = [];
}

/* ---------------- 播放器内核 ---------------- */
function initPlayer({ video, overlay, it, line, epIdx }) {
  const ep = line.episodes[epIdx];
  const wrapProxy = (u) => `/api/hls?u=${encodeURIComponent(u)}`;
  const overlayTitle = $('#ovTitle');
  const overlayDesc = $('#ovDesc');
  const retryBtn = $('#ovRetry');
  const spin = $('#ovSpin');

  let destroyed = false;
  let hls = null;
  let attempt = 0;
  let stallTimer = null; // 卡住自动换线用
  let everPlayed = false; // 是否真的播起来过（播过就不再自动换线）
  video.addEventListener('playing', () => {
    everPlayed = true;
    clearTimeout(stallTimer);
  }, { once: false });
  const attempts = [{ url: ep.url, proxied: false }, { url: wrapProxy(ep.url), proxied: true }];

  const showOverlay = (title, desc, retry = false) => {
    overlay.classList.remove('hide');
    spin.style.display = retry ? 'none' : 'block';
    overlayTitle.textContent = title;
    overlayDesc.textContent = desc || '';
    retryBtn.style.display = retry ? 'inline-flex' : 'none';
  };
  const hideOverlay = () => overlay.classList.add('hide');

  // 记录观看历史：开播 1 秒就记一条，之后每 10 秒刷新进度；退出/切后台时用 sendBeacon 兜底
  const save = (force = false) => {
    const t = video.currentTime || 0;
    if (!force && (!video.duration || t < 3)) return;
    if (!video.duration && t <= 0) return;
    pushHistory({
      src: it.src,
      id: it.id,
      name: it.name,
      pic: it.pic,
      line: line._idx ?? 0,
      ep: epIdx,
      progress: Math.floor(t),
      duration: Math.floor(video.duration || 0),
    });
  };

  /** 页面要走了：把账号数据用 sendBeacon 发出去（普通 fetch 会随页面卸载被中断） */
  const flushBeacon = () => {
    if (isGuest() || !state.me) return;
    try {
      const body = JSON.stringify({ history: state.me.history, fav: state.me.fav });
      navigator.sendBeacon('/api/me/data', new Blob([body], { type: 'application/json' }));
    } catch {}
  };

  const onLeave = () => {
    save(true);
    flushBeacon();
  };
  const onVisibility = () => {
    if (document.hidden) onLeave();
  };
  video.addEventListener('playing', function firstPlay() {
    setTimeout(() => save(true), 900);
  }, { once: true });
  video.addEventListener('pause', () => save(true));
  video.addEventListener('ended', () => save(true));

  state.playerTimers = state.playerTimers || [];
  state.playerTimers.push(setInterval(() => { if (!video.paused) save(true); }, 10000));

  state.playerCleanups = state.playerCleanups || [];
  window.addEventListener('pagehide', onLeave);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('beforeunload', onLeave);
  state.playerCleanups.push(() => window.removeEventListener('pagehide', onLeave));
  state.playerCleanups.push(() => document.removeEventListener('visibilitychange', onVisibility));
  state.playerCleanups.push(() => window.removeEventListener('beforeunload', onLeave));
  state.playerCleanups.push(() => {
    destroyed = true;
    clearTimeout(stallTimer);
  });

  const start = (idx) => {
    attempt = idx;
    const a = attempts[idx];
    if (!a) {
      showOverlay('这条线路播不了', '可以切换到别家片源试试，通常还有 2~4 条备用线路。', true);
      return;
    }
    showOverlay('正在连接片源…', a.proxied ? '直连失败，正在走本地代理中转' : '当前：' + line.srcName + ' · ' + line.line);
    if (hls) { hls.destroy(); hls = null; }
    const isHls = /\.m3u8(\?|$)/i.test(a.url) || a.proxied;

    const onFatal = (detail) => {
      if (destroyed) return;
      if (attempt + 1 < attempts.length) start(attempt + 1);
      else showOverlay('播放失败', (detail || '片源无响应') + ' —— 换个线路试试。', true);
    };

    // 卡住自动换线：10 秒内一直没真正播起来，就自动试下一条线路
    clearTimeout(stallTimer);
    if (attempts.length > 1 && !everPlayed) {
      stallTimer = setTimeout(() => {
        if (destroyed || everPlayed) return;
        if (attempt + 1 < attempts.length) {
          toast(`这条线路有点慢，自动切换到第 ${attempt + 2} 条`);
          start(attempt + 1);
        }
      }, 10000);
    }

    if (isHls && window.Hls && window.Hls.isSupported()) {
      hls = new Hls({
        // 缓冲策略：向前多留一些，抖动时不容易断粮
        maxBufferLength: 90,          // 目标缓冲 90 秒（原来 30 秒，稍一抖动就卡）
        maxMaxBufferLength: 180,
        maxBufferSize: 80 * 1000 * 1000,
        backBufferLength: 30,         // 已播过的只留 30 秒，省内存
        startFragPrefetch: true,      // 起播时预取第一个分片
        abrEwmaDefaultEstimate: 2e6,  // 初始带宽估计抬高一点，起播更快选中清晰档
        capLevelToPlayerSize: true,   // 手机小屏不拉 1080p，省流量也更顺
        maxBufferHole: 0.5,           // 分片间小缝隙直接跳过，不因几十毫秒空洞卡住
        maxFragLookUpTolerance: 0.4,  // 拖动定位时容忍度放大，落点更快
        highBufferWatchdogPeriod: 1,  // 缓冲卡死检测从 2 秒缩到 1 秒
        nudgeMaxRetry: 8,
        lowLatencyMode: false,
        enableWorker: true,
        manifestLoadingTimeOut: 12000,
        manifestLoadingMaxRetry: 3,
        levelLoadingTimeOut: 12000,
        fragLoadingTimeOut: 25000,
        fragLoadingMaxRetry: 4,
      });
      hls.loadSource(a.url);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        hideOverlay();
        video.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) onFatal(d.details); });
    } else if (isHls && video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = a.url;
      video.addEventListener('loadedmetadata', () => { hideOverlay(); video.play().catch(() => {}); }, { once: true });
      video.addEventListener('error', () => onFatal('原生 HLS 解码失败'), { once: true });
    } else if (/\.mp4(\?|$)/i.test(a.url)) {
      video.src = a.url;
      video.addEventListener('loadedmetadata', () => { hideOverlay(); video.play().catch(() => {}); }, { once: true });
      video.addEventListener('error', () => onFatal('视频加载失败'), { once: true });
    } else {
      onFatal('不支持的播放格式');
    }
  };

  // 继续上次进度
  const resume = localRead('resume', {});
  const key = it.key || it.src + ':' + it.id;
  let lastResumeSave = 0;
  video.addEventListener('loadedmetadata', () => {
    const r = resume[key];
    if (r && r.ep === epIdx && r.t > 20 && Math.abs((video.duration || 0) - r.t) > 30) {
      video.currentTime = r.t;
      toast('已续播至 ' + fmtDur(r.t));
    }
  }, { once: true });

  video.addEventListener('timeupdate', () => {
    if (video.paused) return;
    // 原来每次 timeupdate（约每秒 4 次）都 JSON.stringify 写 localStorage，低端机上会掉帧；改成 5 秒一次
    const now = Date.now();
    if (now - lastResumeSave < 5000) return;
    lastResumeSave = now;
    const store = localRead('resume', {});
    store[key] = { ep: epIdx, t: Math.floor(video.currentTime), at: now };
    localWrite('resume', store);
  });

  video.addEventListener('ended', () => {
    save();
    const next = $('#nextEp');
    if (next) next.click();
  });

  /* ---------- 缓冲 / 拖动 的即时反馈（不要在每次短暂卡顿时盖满屏） ---------- */
  const hudEl2 = $('#hud');
  let hud2Timer = null;
  const showHud2 = (text, ms = 0) => {
    if (!hudEl2) return;
    clearTimeout(hud2Timer);
    hudEl2.textContent = text;
    hudEl2.classList.add('on');
    if (ms) hud2Timer = setTimeout(() => hudEl2.classList.remove('on'), ms);
  };
  const hideHud2 = () => {
    if (!hudEl2) return;
    clearTimeout(hud2Timer);
    hudEl2.classList.remove('on');
    hud2Timer = setTimeout(() => { if (hudEl2 && !hudEl2.classList.contains('on')) hudEl2.textContent = ''; }, 200);
  };

  let bufTimer = null;      // 缓冲遮罩防抖
  let waitingNow = false;   // 当前是否处于等待数据状态
  let overlayLocked = false; // 出错/重试遮罩，别被自动 hide 掉

  const armBuffering = () => {
    waitingNow = true;
    if (bufTimer) return;
    // 600ms 内恢复就不打扰；超过才显示"缓冲中"
    bufTimer = setTimeout(() => {
      bufTimer = null;
      if (!waitingNow || destroyed || overlayLocked) return;
      showOverlay('缓冲中…', '网络抖动，正在等数据；如果一直这样，换一条线路试试');
    }, 600);
  };
  const clearBuffering = () => {
    waitingNow = false;
    if (bufTimer) { clearTimeout(bufTimer); bufTimer = null; }
    if (!overlayLocked) hideOverlay();
  };

  video.addEventListener('waiting', armBuffering);
  video.addEventListener('stalled', armBuffering);
  video.addEventListener('playing', () => { clearBuffering(); hideHud2(); });
  video.addEventListener('canplay', () => { if (!video.seeking) clearBuffering(); });

  // 拖动进度条：立刻显示目标时间，1 秒内没就绪就提示"正在缓冲"
  let seekTimer = null;
  video.addEventListener('seeking', () => {
    const t = video.currentTime || 0;
    showHud2(`⏩ 跳转到 ${fmtDur(t)}`);
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => {
      if (!video.seeking || destroyed) return;
      showHud2(`⏳ 正在缓冲 ${fmtDur(video.currentTime || 0)}…`);
    }, 900);
  });
  video.addEventListener('seeked', () => {
    clearTimeout(seekTimer);
    if (video.readyState >= 3) { hideHud2(); if (!overlayLocked) hideOverlay(); }
    // readyState 不足时交给 waiting/缓冲防抖处理
  });

  // 出错遮罩要锁住，不能被 canplay 等自动隐藏
  const origShowOverlay = showOverlay;
  const lockedShow = (title, desc, retry = false) => {
    overlayLocked = true;
    origShowOverlay(title, desc, retry);
  };
  const lockedHide = () => {
    overlayLocked = false;
    hideOverlay();
  };
  // 把 start() 里的出错路径接到加锁版本
  retryBtn.onclick = () => { overlayLocked = false; start(0); };

  video.addEventListener('error', () => {
    if (attempt + 1 < attempts.length) start(attempt + 1);
    else lockedShow('播放失败', '换条线路吧。', true);
  });

  start(0);
}

/* ---------------- 片源管理页 ---------------- */
async function renderSources() {
  const route = state.route;
  document.title = `片源管理 - ${brand()}`;
  renderNav();
  // 只有管理员能进；游客 / 普通成员直接给锁定页（服务端同样会 403）
  if (user()?.role !== 'admin') {
    $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">🔒</div><p>只有管理员能管理片源。</p></div></div>`;
    return;
  }
  $('#app').innerHTML = `<div class="wrap"><div class="loading-hero"><div class="spinner"></div><p>读取片源状态…</p></div></div>`;
  let data;
  try {
    data = await api('/api/sources');
    if (route !== state.route) return;
  } catch (e) {
    if (route !== state.route) return;
    $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">⚠️</div><p>${esc(e.message)}</p></div></div>`;
    return;
  }
  const st = data.stats || {};
  const sources = data.sources || [];
  const online = sources.filter((s) => s.online).length;
  const authOn = !!(data.authEnabled ?? state.boot?.site?.authEnabled);

  const rows = sources
    .map(
      (s) => `<tr data-key="${esc(s.key)}">
        <td><b>${esc(s.name)}</b><div class="card-sub mono">${esc(s.key)}</div></td>
        <td><span class="state ${s.online ? 'ok' : 'bad'}"><i></i>${s.online ? '在线' : s.fails > 0 ? '异常' : '待探测'}</span>
          <div class="card-sub">${s.ms ? s.ms + ' ms' : ''}${s.error ? ' · ' + esc(s.error) : ''}</div></td>
        <td>${s.remoteTotal ? (s.remoteTotal / 10000).toFixed(1) + ' 万' : '—'}</td>
        <td>${s.enabled ? '启用' : '停用'}<div class="card-sub">权重 ${s.weight}</div></td>
        <td class="mono" style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.api)}</td>
        <td style="white-space:nowrap">
          <button class="btn btn-ghost btn-sm" data-act="test">测试</button>
          <button class="btn btn-ghost btn-sm" data-act="toggle">${s.enabled ? '停用' : '启用'}</button>
          <button class="btn btn-ghost btn-sm" data-act="del">删除</button>
        </td>
      </tr>`
    )
    .join('');

  $('#app').innerHTML = `<div class="wrap">
    <div class="page-title"><h1>片源管理</h1><span class="count">当前 ${sources.length} 个采集源 · ${online} 个在线</span></div>
    <div class="stat-cards">
      <div class="stat-card"><b>${st.titles || 0}</b><span>索引作品数</span></div>
      <div class="stat-card"><b>${st.items || 0}</b><span>片源记录数</span></div>
      <div class="stat-card"><b>${online}/${sources.length}</b><span>在线片源</span></div>
      <div class="stat-card"><b>${st.updatedAt ? new Date(st.updatedAt).toLocaleTimeString('zh-CN') : '—'}</b><span>最近索引时间</span></div>
    </div>

    <div class="notice">
      索引阶段：${esc(data.indexer?.phase || 'idle')} · ${esc(data.indexer?.message || '')}
      ${data.indexer?.queue?.total ? `　分类队列 ${data.indexer.queue.done}/${data.indexer.queue.total}` : ''}
      ${(data.indexer?.errors || []).length ? `<div class="mono" style="margin-top:6px;opacity:.8">${data.indexer.errors.map(esc).join('<br>')}</div>` : ''}
    </div>

    <div class="card-box">
      <div class="panel-head">
        <h3>家庭访问口令</h3>
        <span class="state ${authOn ? 'ok' : 'bad'}"><i></i>${authOn ? '已开启' : '未开启（谁拿到地址都能看）'}</span>
      </div>
      <p class="desc" style="margin-top:0">
        开启后，任何设备进站都要先输一次口令，之后 30 天免输。异地家人通过公网隧道访问时，请务必保持开启——
        它是"只有我和家里人能用"的唯一屏障。
      </p>
      <div class="inline-form">
        <input class="input" id="keyInput" placeholder="设置新口令（至少 4 位）" style="flex:1 1 260px" />
        <button class="btn btn-primary btn-sm" id="keySave">更新口令</button>
        ${authOn ? '<button class="btn btn-ghost btn-sm" id="keyClear">关闭口令</button>' : ''}
        ${authOn ? '<a class="btn btn-ghost btn-sm" href="/api/logout">退出这台设备</a>' : ''}
      </div>
      ${authOn ? `<p class="desc" style="margin:10px 0 0">游客码链接格式：<span class="mono">https://你的隧道域名/?k=当前口令</span></p>` : ''}
    </div>

    <div class="card-box">
      <div class="panel-head"><h3>采集源列表</h3><button class="btn btn-ghost btn-sm" id="reindex">重建索引</button></div>
      <table class="src-table">
        <thead><tr><th>片源</th><th>状态</th><th>远端片库</th><th>开关</th><th>接口地址</th><th>操作</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6">还没有配置采集源</td></tr>'}</tbody>
      </table>
    </div>

    <div class="card-box">
      <div class="panel-head"><h3>新增采集源</h3></div>
      <p class="desc" style="margin-top:0">只要是苹果CMS/海洋CMS V10 标准接口（<span class="mono">…/api.php/provide/vod/</span>），加进来就能自动聚合。
      片源越多，同一部片子的备用线路越多。</p>
      <div class="inline-form">
        <input class="input" id="nsKey" placeholder="标识（英文，如 abc）" />
        <input class="input" id="nsName" placeholder="显示名称" />
        <input class="input" id="nsApi" placeholder="接口地址 https://…/api.php/provide/vod/" style="flex:1 1 320px" />
        <input class="input" id="nsWeight" type="number" placeholder="权重 1-100" value="50" style="width:120px" />
        <button class="btn btn-primary btn-sm" id="nsAdd">添加并测试</button>
      </div>
    </div>

    <div class="card-box">
      <div class="panel-head"><h3>抓取设置</h3></div>
      <p class="desc" style="margin-top:0">数字越大，收录的片子越多，首轮预热与后台补全也越久。改完点保存，<b>下一次抓取起自动生效</b>，不用重启。</p>
      <div class="inline-form" style="align-items:center">
        <label class="desc" style="margin:0;display:flex;align-items:center;gap:8px;white-space:nowrap">首轮深度
          <input class="input" id="stDepth" type="number" min="1" max="50" value="${data.crawl?.indexDepth || 10}" style="width:86px" /> 页 / 每个源</label>
        <label class="desc" style="margin:0;display:flex;align-items:center;gap:8px;white-space:nowrap">分类深度
          <input class="input" id="stPages" type="number" min="1" max="10" value="${data.crawl?.crawlPages || 2}" style="width:86px" /> 页 / 每个分类</label>
        <button class="btn btn-primary btn-sm" id="stSave">保存设置</button>
      </div>
      <p class="desc" style="margin:10px 0 0">提示：首轮深度只影响启动/重建时抓“最新”列表的页数；日常增长主要靠「分类深度」——后台队列会按 电影 / 剧集 / 综艺 … 逐个分类往下翻。</p>
    </div>

    <div class="card-box">
      <div class="panel-head"><h3>使用说明</h3></div>
      <div class="desc">
        <p style="margin:0 0 8px">· 全部内容免费，不需要注册、没有会员、没有付费解锁，也没有贴片广告。</p>
        <p style="margin:0 0 8px">· 播放走 m3u8（HLS）直链；若浏览器直连被片源限制，会自动切到本地代理（<span class="mono">/api/hls</span>）中转。</p>
        <p style="margin:0 0 8px">· 索引是滚雪球式增长的：启动时每个源先抓最新 ${data.crawl?.indexDepth || 10} 页打底，之后后台按分类逐类补全（每个分类每轮 ${data.crawl?.crawlPages || 2} 页）。想收录更多，直接在上面「抓取设置」里把数字调大保存即可。</p>
        <p style="margin:0">· 本页面数据实时来自各采集站接口，条目可用性取决于对方；失效线路可在播放页换线路。</p>
      </div>
    </div>
  </div>`;

  const post = async (body) => {
    const res = await fetch('/api/sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await res.json();
    if (!j.ok) throw new Error(j.error || '操作失败');
    return j;
  };

  $$('.src-table [data-act]').forEach((btn) => {
    const tr = btn.closest('tr');
    const key = tr.dataset.key;
    const src = sources.find((s) => s.key === key);
    btn.onclick = async () => {
      try {
        if (btn.dataset.act === 'test') {
          btn.textContent = '测试中';
          await post({ action: 'test', key });
          toast('测试完成');
        } else if (btn.dataset.act === 'toggle') {
          await post({ action: 'update', key, enabled: !src.enabled });
          toast('已' + (src.enabled ? '停用' : '启用'));
        } else if (btn.dataset.act === 'del') {
          if (!confirm(`确定删除片源「${src.name}」？`)) return;
          await post({ action: 'delete', key });
          toast('已删除');
        }
        renderSources();
      } catch (e) {
        toast(e.message, true);
        btn.textContent = '重试';
      }
    };
  });

  $('#reindex').onclick = async () => {
    try {
      await post({ action: 'reindex' });
      toast('重建索引中…');
      setTimeout(renderSources, 3000);
    } catch (e) {
      toast(e.message, true);
    }
  };

  // 抓取设置：首轮深度 / 分类深度，保存即写入 config，下一次抓取生效
  const stSave = $('#stSave');
  if (stSave) {
    stSave.onclick = async () => {
      const d = Number($('#stDepth').value);
      const p = Number($('#stPages').value);
      if (!Number.isFinite(d) || d < 1 || d > 50) return toast('首轮深度请填 1~50', true);
      if (!Number.isFinite(p) || p < 1 || p > 10) return toast('分类深度请填 1~10', true);
      try {
        const r = await post({ action: 'settings', indexDepth: d, crawlPages: p });
        toast(`已保存：首轮 ${r.crawl.indexDepth} 页/源，分类 ${r.crawl.crawlPages} 页/分类`);
        renderSources();
      } catch (e) {
        toast(e.message, true);
      }
    };
  }

  $('#nsAdd').onclick = async () => {
    const key = $('#nsKey').value.trim();
    const name = $('#nsName').value.trim();
    const apiUrl = $('#nsApi').value.trim();
    const weight = Number($('#nsWeight').value || 50);
    if (!key || !name || !apiUrl) return toast('三个字段都要填', true);
    try {
      await post({ action: 'add', key, name, api: apiUrl, weight });
      toast('已添加，正在抓取');
      renderSources();
    } catch (e) {
      toast(e.message, true);
    }
  };

  const keySave = $('#keySave');
  if (keySave) keySave.onclick = async () => {
    const k = $('#keyInput').value.trim();
    if (k.length < 4) return toast('口令至少 4 位', true);
    try {
      await post({ action: 'setkey', key: k });
      toast('口令已更新，其它设备需重新输入');
      if (state.boot?.site) state.boot.site.authEnabled = true;
      renderSources();
    } catch (e) {
      toast(e.message, true);
    }
  };
  const keyClear = $('#keyClear');
  if (keyClear) keyClear.onclick = async () => {
    if (!confirm('关闭口令后，任何人拿到链接都能看，确定？')) return;
    try {
      await post({ action: 'clearkey' });
      toast('口令已关闭');
      if (state.boot?.site) state.boot.site.authEnabled = false;
      renderSources();
    } catch (e) {
      toast(e.message, true);
    }
  };
}

/* ---------------- 我的收藏 / 观看记录 ---------------- */
function fmtWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨天 ' + hm;
  if (d.getFullYear() === now.getFullYear()) return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function favGridHTML(favs) {
  return favs.length
    ? `<div class="grid">${favs
        .map((f) => {
          const pic = imgOf(f.pic);
          return `<div class="fav-item">
            <a class="card" href="/vod/${encodeURIComponent(f.src)}/${encodeURIComponent(f.id)}" data-link title="${esc(f.name)}">
              <div class="poster">
                ${pic ? `<img src="${esc(pic)}" data-proxy="/api/img?u=${encodeURIComponent(pic)}" referrerpolicy="no-referrer" loading="lazy" alt="" />` : '<div class="poster-empty"></div>'}
                <span class="badge badge-lines">已收藏</span>
                <span class="play-hint"><i>▶</i></span>
              </div>
              <div class="card-title">${esc(f.name)}</div>
              <div class="card-sub">收藏于 ${fmtWhen(f.at)}</div>
            </a>
            <button class="item-del" data-del="fav" data-key="${esc(f.key)}" title="取消收藏">×</button>
          </div>`;
        })
        .join('')}</div>`
    : `<div class="empty"><div class="big">☆</div><p>还没有收藏。在详情页或播放页点「收藏」即可，数据只存在本机浏览器里。</p></div>`;
}

function historyListHTML(history) {
  return history.length
    ? history
        .map((h) => {
          const pic = imgOf(h.pic);
          const pct = h.duration ? Math.min(100, Math.round((h.progress / h.duration) * 100)) : 0;
          const key = `${h.src}:${h.id}`;
          return `<div class="hist-item">
            <a class="ep-row" style="padding:10px" href="/play/${encodeURIComponent(h.src)}/${encodeURIComponent(h.id)}?ep=${h.ep || 0}${h.line != null ? '&line=' + h.line : ''}" data-link>
              ${pic ? `<img src="${esc(pic)}" data-proxy="/api/img?u=${encodeURIComponent(pic)}" referrerpolicy="no-referrer" style="width:38px;height:52px;border-radius:6px;object-fit:cover" alt="" />` : ''}
              <span class="nm">${esc(h.name)}
                <span class="card-sub" style="display:block">第 ${(h.ep || 0) + 1} 集 · 看到 ${fmtDur(h.progress || 0)} / ${fmtDur(h.duration || 0)}</span>
              </span>
              <span class="hist-when">${fmtWhen(h.at)}</span>
              <span class="hist-pct">${pct}%</span>
            </a>
            <button class="item-del" data-del="hist" data-key="${esc(key)}" title="删除这条记录">×</button>
          </div>`;
        })
        .join('')
    : `<p class="desc" style="padding:10px 4px">还没有观看记录。开始看片后这里会自动记下来。</p>`;
}

function profileBadge() {
  const u = user();
  return u.guest ? '游客（记录只在本机）' : `${esc(u.name)}${u.role === 'admin' ? ' · 管理员' : ''}`;
}

function renderFav() {
  document.title = `我的收藏 - ${brand()}`;
  renderNav();
  const favs = getFav();
  const history = getHistory();

  $('#app').innerHTML = `<div class="wrap">
    <div class="page-title">
      <h1>我的收藏</h1>
      <span class="count">${profileBadge()} · 共 ${favs.length} 部</span>
    </div>

    <div class="fav-toolbar">
      <a href="/history" class="btn btn-ghost btn-sm" data-link>观看记录（${history.length}）</a>
      <a href="/" class="btn btn-ghost btn-sm" data-link>回首页</a>
      <a href="/list/all" class="btn btn-ghost btn-sm" data-link>去逛逛</a>
      <span class="spacer"></span>
      ${favs.length ? '<button class="btn btn-ghost btn-sm" data-del="allfav">清空收藏</button>' : ''}
    </div>

    ${favGridHTML(favs)}
  </div>`;
}

function renderHistory() {
  document.title = `观看记录 - ${brand()}`;
  renderNav();
  const history = getHistory();
  const favs = getFav();

  $('#app').innerHTML = `<div class="wrap">
    <div class="page-title">
      <h1>观看记录</h1>
      <span class="count">${profileBadge()} · 共 ${history.length} 条</span>
    </div>

    <div class="fav-toolbar">
      <a href="/fav" class="btn btn-ghost btn-sm" data-link>我的收藏（${favs.length}）</a>
      <a href="/" class="btn btn-ghost btn-sm" data-link>回首页</a>
      <span class="spacer"></span>
      ${history.length ? '<button class="btn btn-ghost btn-sm" data-del="allhist">清空观看记录</button>' : ''}
    </div>

    <div class="card-box">
      <div class="panel-head"><h3>最近观看</h3><span class="card-sub">按时间倒序 · 点 × 可删单条</span></div>
      <div class="ep-list">${historyListHTML(history)}</div>
    </div>
  </div>`;
}

/* ---------------- 家庭成员管理页 ---------------- */
function renderAccounts() {
  const route = state.route;
  document.title = `账号管理 - ${brand()}`;
  renderNav();
  const u = user();
  if (u.role !== 'admin') {
    $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">🔒</div><p>只有管理员能管理账号。</p></div></div>`;
    return;
  }
  $('#app').innerHTML = `<div class="wrap"><div class="loading-hero"><div class="spinner"></div><p>读取账号…</p></div></div>`;

  const load = async () => {
    let data;
    try {
      data = await api('/api/users');
      if (route !== state.route) return;
    } catch (e) {
      if (route !== state.route) return;
      $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">⚠️</div><p>${esc(e.message)}</p></div></div>`;
      return;
    }
    const list = data.users || [];
    const rows = list
      .map((x) => {
        const isMe = x.id === u.id;
        return `<div class="member-card ${isMe ? 'on' : ''}">
          <div class="mc-ava" style="background:linear-gradient(140deg,var(--accent),var(--accent-2))">${esc((x.name || '我').slice(0, 1))}</div>
          <div class="mc-main">
            <div class="mc-name">${esc(x.name)}
              ${x.role === 'admin' ? '<span class="mc-tag">管理员</span>' : ''}
              ${isMe ? '<span class="mc-tag">就是你</span>' : ''}
            </div>
            <div class="mc-stats">观看记录 ${x.history} 条 · 收藏 ${x.fav} 部${x.lastLoginAt ? ' · 上次登录 ' + fmtWhen(x.lastLoginAt) : ' · 还没登录过'}</div>
          </div>
          <div class="mc-actions">
            <button class="btn btn-ghost btn-sm" data-act="reset" data-uid="${esc(x.id)}">重置密码</button>
            <button class="btn btn-ghost btn-sm" data-act="rename" data-uid="${esc(x.id)}" data-name="${esc(x.name)}">改名</button>
            ${isMe ? '' : `<button class="btn btn-ghost btn-sm" data-act="del" data-uid="${esc(x.id)}" data-name="${esc(x.name)}">删除</button>`}
          </div>
        </div>`;
      })
      .join('');

    $('#app').innerHTML = `<div class="wrap">
      <div class="page-title"><h1>账号管理</h1><span class="count">${list.length} 个账号</span></div>
      <div class="notice">
        每个账号有独立的观看记录和收藏，存在这台服务器上——手机、电视、平板用同一个账号登录就能接着看。
        游客码只在本机留记录，不落服务器。
      </div>

      <div class="member-list">
        ${rows}
        <div class="member-card" style="align-items:flex-start;flex-direction:column;gap:12px">
          <div class="mc-name" style="font-size:14px">＋ 新增家庭成员</div>
          <div class="inline-form" style="margin:0;width:100%">
            <input class="input" id="nuName" placeholder="账号名（比如 妈妈）" style="flex:1 1 160px" />
            <input class="input" id="nuPass" type="text" placeholder="初始密码（至少 4 位）" style="flex:1 1 160px" />
            <button class="btn btn-primary btn-sm" id="nuAdd">创建账号</button>
          </div>
          <p class="desc" style="margin:0;font-size:12px">创建后把账号密码告诉家人，让 TA 在登录页输入即可；忘记密码就在这里重置。</p>
        </div>
      </div>

      <div class="card-box">
        <div class="panel-head"><h3>游客码</h3><span class="state ${data.guestEnabled ? 'ok' : 'bad'}"><i></i>${data.guestEnabled ? '已开启' : '已关闭'}</span></div>
        <p class="desc" style="margin:0 0 12px">给临时来客/不想注册的人用：输这个口令就能进，但记录只存在 TA 那台设备上，不跨设备同步。</p>
        <div class="inline-form" style="margin:0">
          <input class="input" id="gkInput" value="${esc(data.guestKey || '')}" placeholder="游客码（留空=关闭）" style="flex:1 1 240px" />
          <button class="btn btn-ghost btn-sm" id="gkSave">保存游客码</button>
        </div>
      </div>

      <div class="card-box">
        <div class="panel-head"><h3>说明</h3></div>
        <p class="desc" style="margin:0 0 8px">· 账号密码存在服务器上（scrypt 加盐哈希），登录状态 30 天有效。</p>
        <p class="desc" style="margin:0 0 8px">· 换了设备，用同一个账号登录，观看记录和收藏会自动接上。</p>
        <p class="desc" style="margin:0">· 游客码一旦泄露，任何人都能进站（只能看，记录在他自己设备上）；不需要时把上面留空保存即可关闭。</p>
      </div>
    </div>`;

    const post = async (body) => {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await res.json();
      if (!j.ok) throw new Error(j.error || '操作失败');
      return j;
    };

    $('#nuAdd').onclick = async () => {
      const name = $('#nuName').value.trim();
      const pass = $('#nuPass').value.trim();
      if (!name || !pass) return toast('账号名和初始密码都要填', true);
      try {
        await post({ action: 'add', name, pass });
        toast(`已创建账号「${name}」`);
        load();
      } catch (e) {
        toast(e.message, true);
      }
    };
    $('#gkSave').onclick = async () => {
      try {
        await post({ action: 'guestkey', key: $('#gkInput').value.trim() });
        toast('游客码已保存');
        load();
      } catch (e) {
        toast(e.message, true);
      }
    };
    $$('[data-act][data-uid]').forEach((btn) => {
      btn.onclick = async () => {
        const uid = btn.dataset.uid;
        const act = btn.dataset.act;
        try {
          if (act === 'reset') {
            const pass = prompt('给这个账号设置新密码（至少 4 位）', '');
            if (!pass) return;
            await post({ action: 'reset', id: uid, pass: pass.trim() });
            toast('密码已重置');
          } else if (act === 'rename') {
            const name = prompt('新的账号名', btn.dataset.name || '');
            if (!name || !name.trim()) return;
            await post({ action: 'rename', id: uid, name: name.trim() });
            toast('已改名');
            if (uid === u.id) {
              state.boot.user.name = name.trim();
              renderAccountChip();
            }
          } else if (act === 'del') {
            if (!confirm(`删除账号「${btn.dataset.name}」？它的记录和收藏会一起删除。`)) return;
            await post({ action: 'delete', id: uid });
            toast('已删除');
          }
          load();
        } catch (e) {
          toast(e.message, true);
        }
      };
    });
  };

  load();
}


/* ---------------- 路由 ---------------- */
async function render() {
  const route = ++state.route;
  state.shelves?.disconnect();
  clearTimeout(state.retryHome);
  closeMore();
  $('#searchDialog').close();
  document.onkeydown = null;
  document.onkeyup = null;
  cleanupPlayer();
  closeAccountMenu();
  renderAccountChip();
  const url = new URL(location.href);
  const p = url.pathname;
  const back = $('#backBtn');
  back.hidden = p === '/' || p === '/index.html';
  document.body.classList.toggle('is-home', back.hidden);
  document.body.classList.toggle('is-playing', p.startsWith('/play/'));
  window.scrollTo({ top: 0 });
  try {
    await ensureBoot();
    if (route !== state.route) return;
    if (p === '/' || p === '/index.html') return await renderHome();
    if (p === '/sources') return await renderSources();
    if (p === '/fav') return renderFav();
    if (p === '/profiles') { location.replace('/accounts'); return; }
    if (p === '/history') return renderHistory();
    if (p === '/accounts') return renderAccounts();
    if (p === '/search') return await renderSearch(url.searchParams);
    if (p.startsWith('/list/')) return await renderList(p.split('/')[2] || 'all', url.searchParams);
    if (p.startsWith('/vod/')) {
      const [, , src, id] = p.split('/');
      return await renderDetail(decodeURIComponent(src), decodeURIComponent(id));
    }
    if (p.startsWith('/play/')) {
      const [, , src, id] = p.split('/');
      return await renderPlay(decodeURIComponent(src), decodeURIComponent(id), url.searchParams);
    }
    $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">🧭</div><p>页面不存在</p><p><a class="text-toggle" href="/" data-link>回首页</a></p></div></div>`;
  } catch (e) {
    if (route !== state.route) return;
    console.error(e);
    $('#app').innerHTML = `<div class="wrap"><div class="empty"><div class="big">⚠️</div><p>${esc(e.message)}</p></div></div>`;
  }
}

/* ---------------- 全局事件 ---------------- */
// 删除单条收藏 / 单条记录 / 清空（走捕获阶段，先于链接跳转）
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-del]');
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  const kind = btn.dataset.del;
  const key = btn.dataset.key || '';
  if (kind === 'fav') {
    setFav(getFav().filter((x) => x.key !== key));
    toast('已取消收藏');
  } else if (kind === 'hist') {
    setHistory(getHistory().filter((x) => `${x.src}:${x.id}` !== key));
    toast('已删除这条观看记录');
  } else if (kind === 'allfav') {
    if (!confirm('清空当前成员的全部收藏？')) return;
    setFav([]);
    toast('收藏已清空');
  } else if (kind === 'allhist') {
    if (!confirm('清空当前成员的观看记录？')) return;
    setHistory([]);
    toast('观看记录已清空');
  }
  render();
}, true);

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-expand]');
  if (!t) return;
  e.preventDefault();
  const k = t.dataset.expand;
  if (expandedRows.has(k)) expandedRows.delete(k);
  else expandedRows.add(k);
  render();
});

document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const href = a.getAttribute('href');
  if (!href || href.startsWith('javascript:') || a.target === '_blank') return;
  e.preventDefault();
  nav(href);
});

document.addEventListener('load', (e) => {
  const img = e.target;
  if (img && img.tagName === 'IMG') {
    img.classList.add('loaded');
    const p = img.closest('.poster');
    if (p) p.classList.remove('loading');
  }
}, true);

document.addEventListener('error', (e) => {
  const img = e.target;
  if (img && img.tagName === 'IMG') {
    const p = img.closest('.poster');
    if (p) p.classList.remove('loading');
    if (img.dataset.poster) {
      img.classList.remove('wide');
      img.src = img.dataset.poster;
      delete img.dataset.poster;
    } else if (img.dataset.proxy && !img.dataset.fb) {
      img.dataset.fb = '1';
      img.src = img.dataset.proxy;
    } else {
      if (img.closest('.cinema')) img.hidden = true;
      img.classList.add('loaded');
    }
  }
}, true);

window.addEventListener('popstate', render);

$$('[data-icon]').forEach((el) => { el.outerHTML = icon(el.dataset.icon); });
const dialog = $('#searchDialog');
$('#openSearch').onclick = openSearch;
$('#q').oninput = showSuggestions;
$('.close', dialog).onclick = () => dialog.close();
dialog.onclick = (e) => {
  if (e.target !== dialog) return;
  const r = dialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('#moreBtn, #more')) closeMore();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeMore(); closeAccountMenu(); }
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || dialog.open || e.target.closest('input,textarea,select,[contenteditable]')) return;
  e.preventDefault();
  openSearch();
});
window.addEventListener('resize', closeMore);
$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const wd = $('#q').value.trim();
  if (wd) nav('/search?wd=' + encodeURIComponent(wd));
});

$('#profileBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  closeMore();
  openAccountMenu();
});
$('#backBtn').addEventListener('click', (e) => {
  e.preventDefault();
  smartBack();
});
window.addEventListener('resize', closeAccountMenu);

// 启动
migrateOldProfiles();
render();
setInterval(async () => {
  try {
    const b = await api('/api/bootstrap');
    state.boot = b;
    renderTopStatus(b.sources);
  } catch {}
}, 60000);
