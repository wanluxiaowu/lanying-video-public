// 澜影 · 零依赖聚合后端
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { SourceRegistry } from './lib/sources.mjs';
import { Store } from './lib/store.mjs';
import { Indexer } from './lib/indexer.mjs';
import { Auth, loginPage } from './lib/auth.mjs';
import { UserStore } from './lib/users.mjs';
import { CATS, CAT_MAP, setBlocked, blockedTypes } from './lib/taxonomy.mjs';
import { normName } from './lib/normalize.mjs';
import { fetchRaw, fetchText } from './lib/http.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const CONFIG_PATH = path.join(ROOT, 'config', 'sources.json');

const PORT = Number(process.env.PORT || process.env.DSH_FREE_VIDEO_PORT || 0) || 8899;
const HOST = process.env.HOST || '127.0.0.1';

const registry = new SourceRegistry(CONFIG_PATH);
setBlocked(registry.site.blockedTypes); // 屏蔽分类在索引前生效
const store = new Store({ dataDir: DATA_DIR, registry });
const indexer = new Indexer({ registry, store });
const users = new UserStore(DATA_DIR);
const auth = new Auth(registry, { dataDir: DATA_DIR });
if (users.count === 0) console.log('[users] 还没有账号，首次打开会引导创建管理员');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

// ---------- 工具 ----------
function json(res, data, status = 200) {
  let body = Buffer.from(JSON.stringify(data));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    Vary: 'Accept-Encoding',
  };
  // JSON 也压缩：首页数据 56KB → 约 7KB，手机首屏明显更快
  if (body.length > 1024 && gzipOk(res.req)) {
    body = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(body);
}

function fail(res, message, status = 400) {
  json(res, { ok: false, error: message }, status);
}

function gzipOk(req) {
  return /\bgzip\b/.test(req.headers['accept-encoding'] || '');
}

function parseUrl(reqUrl) {
  const u = new URL(reqUrl, 'http://local');
  return u;
}

async function readBody(req, limit = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function safeUrl(raw) {
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u;
  } catch {
    return null;
  }
}

// ---------- 登录 / 身份 ----------
function serveLogin(res, { next = '/', error = '', asGuest = false } = {}) {
  const buf = Buffer.from(
    loginPage({
      next,
      error,
      siteName: registry.site.name,
      hasUsers: users.count > 0,
      guestEnabled: auth.enabled,
      asGuest,
    })
  );
  res.writeHead(200, {
    'Content-Type': MIME['.html'],
    'Cache-Control': 'no-store',
    'Content-Length': buf.length,
  });
  res.end(buf);
}

function setCookies(res, cookies, status = 200, payload) {
  const buf = Buffer.from(JSON.stringify(payload || { ok: true }));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': cookies,
    'Cache-Control': 'no-store',
    'Content-Length': buf.length,
  });
  res.end(buf);
}

/** 首次使用：创建管理员账号（仅在还没账号时可用） */
async function handleSetup(req, res) {
  if (users.count > 0) return fail(res, '已经有账号了，请直接登录', 403);
  const ip = req.socket.remoteAddress || 'unknown';
  if (!auth.rateOk(ip)) return fail(res, '尝试次数太多，等 10 分钟再试', 429);
  let body = {};
  try {
    body = await readBody(req, 8192);
  } catch {}
  try {
    const u = users.create({ name: body.name, pass: body.pass, role: 'admin' });
    auth.resetRate(ip);
    console.log(`[users] 已创建管理员账号：${u.name}`);
    return setCookies(res, [auth.sessionCookie(auth.signSession(u.id))], 200, { ok: true, user: { id: u.id, name: u.name, role: u.role } });
  } catch (e) {
    return fail(res, e.message);
  }
}

/** 账号登录；带 key 时按游客码处理（兼容老接口） */
async function handleLogin(req, res) {
  const ip = req.socket.remoteAddress || 'unknown';
  if (!auth.rateOk(ip)) return fail(res, '尝试次数太多，等 10 分钟再试', 429);
  let body = {};
  try {
    body = await readBody(req, 8192);
  } catch {}

  if (body.key && !body.name) {
    if (!auth.checkKey(body.key)) return fail(res, '口令不对', 401);
    auth.resetRate(ip);
    return setCookies(res, [auth.cookieHeader()], 200, { ok: true, guest: true });
  }

  const u = users.verify(body.name, body.pass);
  if (!u) return fail(res, '账号或密码不对', 401);
  auth.resetRate(ip);
  return setCookies(res, [auth.sessionCookie(auth.signSession(u.id))], 200, {
    ok: true,
    user: { id: u.id, name: u.name, role: u.role },
  });
}

async function handleGuestLogin(req, res) {
  const ip = req.socket.remoteAddress || 'unknown';
  if (!auth.rateOk(ip)) return fail(res, '尝试次数太多，等 10 分钟再试', 429);
  let body = {};
  try {
    body = await readBody(req, 4096);
  } catch {}
  if (!auth.checkKey(body.key)) return fail(res, '家庭口令不对', 401);
  auth.resetRate(ip);
  return setCookies(res, [auth.cookieHeader()], 200, { ok: true, guest: true });
}

// ---------- API ----------
function handleBootstrap(req, res) {
  const info = registry.publicInfo();
  const isAdmin = req.user && req.user.role === 'admin';
  json(res, {
    ok: true,
    site: {
      name: registry.site.name,
      slogan: registry.site.slogan,
      indexDepth: registry.site.indexDepth,
      authEnabled: auth.enabled,
      blockedTypes: blockedTypes(),
    },
    user: req.user || null,
    accounts: users.count,
    cats: CATS,
    // 普通成员/游客只需要名字和在线状态；采集接口地址等管理信息只给管理员
    sources: isAdmin ? info : info.map(({ key, name, online }) => ({ key, name, online })),
    stats: store.stats(),
    indexer: indexer.status(),
  });
}

function handleHome(req, res) {
  const home = indexer.getHome();
  json(res, {
    ok: true,
    ...home,
    stats: store.stats(),
    sourcesOnline: registry.publicInfo().filter((s) => s.online).length,
    sourcesTotal: registry.list().length,
  });
}

function handleList(req, res, u) {
  const q = u.searchParams;
  const cat = q.get('cat') || 'all';
  const data = store.list({
    cat,
    type: q.get('type') || '',
    area: q.get('area') || '',
    year: q.get('year') || '',
    sort: q.get('sort') || 'time',
    page: Math.max(1, Number(q.get('page') || 1)),
    limit: Math.min(60, Math.max(6, Number(q.get('limit') || 36))),
    wd: q.get('wd') || '',
  });
  json(res, { ok: true, cat, catName: cat === 'all' ? '全部' : CAT_MAP[cat]?.name || cat, ...data });
}

async function handleSearch(req, res, u) {
  const wd = (u.searchParams.get('wd') || '').trim();
  if (!wd) return json(res, { ok: true, wd, items: [], total: 0, hits: [] });
  // 1) 本地索引 + 2) 实时跨源搜索
  await indexer.searchLive(wd).catch(() => []);
  const data = store.list({
    wd,
    cat: u.searchParams.get('cat') || 'all',
    sort: u.searchParams.get('sort') || 'hits',
    page: Math.max(1, Number(u.searchParams.get('page') || 1)),
    limit: Math.min(60, Math.max(6, Number(u.searchParams.get('limit') || 36))),
  });
  // 关键词高亮不了就先按相关度排：完全匹配 > 前缀 > 包含
  const n = normName(wd);
  const rank = (g) => {
    const gn = normName(g.name);
    if (gn === n) return 3;
    if (gn.startsWith(n)) return 2;
    if (gn.includes(n)) return 1;
    return 0;
  };
  data.items.sort((a, b) => rank(b) - rank(a) || b.hits - a.hits);
  json(res, { ok: true, wd, ...data });
}

async function handleDetail(req, res, u) {
  const src = u.searchParams.get('src') || '';
  const id = u.searchParams.get('id') || '';
  const name = u.searchParams.get('name') || '';
  const data = await indexer.detail({ src, id, name, full: u.searchParams.get('full') === '1' });
  if (!data) return fail(res, '索引里没有这个条目，换个片源再试', 404);
  json(res, { ok: true, ...data });
}

/** 详情补齐：把剩余线路抓回来（前端首屏渲染后再调用） */
async function handleDetailLines(req, res, u) {
  const src = u.searchParams.get('src') || '';
  const id = u.searchParams.get('id') || '';
  if (!src || !id) return fail(res, '缺少参数', 400);
  const data = await indexer.detailLines({ src, id });
  json(res, { ok: true, ...data });
}

function handleSourcesGet(req, res) {
  json(res, {
    ok: true,
    sources: registry.publicInfo(),
    indexer: indexer.status(),
    stats: store.stats(),
    authEnabled: auth.enabled,
    crawl: { indexDepth: registry.site.indexDepth || 10, crawlPages: registry.site.crawlPages || 2 },
  });
}

async function handleSourcesPost(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return fail(res, e.message);
  }
  const action = body.action;
  try {
    if (action === 'add') {
      const src = registry.add({ key: body.key, name: body.name, api: body.api, weight: body.weight });
      indexer.crawlSource(src, 2).catch(() => {});
      return json(res, { ok: true, source: src, sources: registry.publicInfo() });
    }
    if (action === 'update') {
      const src = registry.update(body.key, body);
      store.clearSource(body.key);
      if (src.enabled) indexer.crawlSource(src, 2).catch(() => {});
      return json(res, { ok: true, source: src, sources: registry.publicInfo() });
    }
    if (action === 'delete') {
      registry.remove(body.key);
      store.clearSource(body.key);
      return json(res, { ok: true, sources: registry.publicInfo() });
    }
    if (action === 'test') {
      const src = registry.get(body.key);
      if (!src) return fail(res, '源不存在');
      try {
        const r = await indexer.crawlPage(src, 1);
        return json(res, { ok: true, total: r.total, count: r.list.length, sources: registry.publicInfo() });
      } catch (e) {
        registry.mark(src.key, { ok: false, error: e.message.slice(0, 60) });
        return json(res, { ok: false, error: e.message, sources: registry.publicInfo() });
      }
    }
    if (action === 'setkey') {
      const key = String(body.key || '').trim();
      if (key.length < 4) return fail(res, '口令至少 4 位');
      auth.setKey(key);
      const buf = Buffer.from(JSON.stringify({ ok: true, authEnabled: auth.enabled, message: '口令已更新，其它设备需要重新输入' }));
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': auth.cookieHeader(),
        'Cache-Control': 'no-store',
      });
      return res.end(buf);
    }
    if (action === 'clearkey') {
      auth.setKey('');
      return json(res, { ok: true, authEnabled: false, message: '已关闭口令，任何人都能访问' });
    }
    if (action === 'reindex') {
      indexer.warmup().catch(() => {});
      return json(res, { ok: true, message: '已开始重建索引' });
    }
    if (action === 'settings') {
      const site = registry.setSite(body);
      return json(res, { ok: true, crawl: { indexDepth: site.indexDepth || 10, crawlPages: site.crawlPages || 2 }, message: '已保存，下一次抓取起生效' });
    }
    return fail(res, '未知操作：' + action);
  } catch (e) {
    return fail(res, e.message);
  }
}

// ---------- 代理 ----------
async function handleImg(req, res, u) {
  const target = safeUrl(u.searchParams.get('u') || '');
  if (!target) return fail(res, '无效的图片地址', 400);
  try {
    const r = await fetchRaw(target.toString(), {
      timeout: 15000,
      headers: { Referer: target.origin + '/', Accept: 'image/avif,image/webp,image/*,*/*' },
    });
    if (r.status !== 200) return fail(res, '图片源返回 ' + r.status, 502);
    const buf = Buffer.from(await r.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': r.headers.get('content-type') || 'image/jpeg',
      'Content-Length': buf.length,
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(buf);
  } catch (e) {
    fail(res, '图片抓取失败：' + e.message, 502);
  }
}

function proxied(u, kind) {
  return `/api/${kind}?u=` + encodeURIComponent(u);
}

async function handleHls(req, res, u) {
  const target = safeUrl(u.searchParams.get('u') || '');
  if (!target) return fail(res, '无效的播放地址', 400);
  try {
    const r = await fetchRaw(target.toString(), {
      timeout: 15000,
      headers: { Referer: target.origin + '/', Origin: target.origin },
    });
    if (r.status !== 200) return fail(res, '片源返回 ' + r.status, 502);
    const text = await r.text();
    const base = target;
    const out = text
      .split('\n')
      .map((line) => {
        const raw = line.trim();
        if (!raw) return line;
        if (raw.startsWith('#')) {
          return raw.replace(/URI="([^"]+)"/g, (m, uri) => {
            const abs = new URL(uri, base).toString();
            return 'URI="' + proxied(abs, /\.m3u8(\?|$)/i.test(abs) ? 'hls' : 'seg') + '"';
          });
        }
        const abs = new URL(raw, base).toString();
        return proxied(abs, /\.m3u8(\?|$)/i.test(abs) ? 'hls' : 'seg');
      })
      .join('\n');
    const buf = Buffer.from(out);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Content-Length': buf.length,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  } catch (e) {
    fail(res, 'm3u8 代理失败：' + e.message, 502);
  }
}

async function handleSeg(req, res, u) {
  const target = safeUrl(u.searchParams.get('u') || '');
  if (!target) return fail(res, '无效的分片地址', 400);
  try {
    const headers = { Referer: target.origin + '/', Origin: target.origin };
    if (req.headers.range) headers.Range = req.headers.range;
    const r = await fetchRaw(target.toString(), { timeout: 20000, headers });
    const passHeaders = {
      'Content-Type': r.headers.get('content-type') || 'video/mp2t',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
      'Accept-Ranges': r.headers.get('accept-ranges') || 'bytes',
    };
    if (r.headers.get('content-range')) passHeaders['Content-Range'] = r.headers.get('content-range');
    if (r.headers.get('content-length')) passHeaders['Content-Length'] = r.headers.get('content-length');
    res.writeHead(r.status === 206 ? 206 : 200, passHeaders);
    const reader = r.body?.getReader();
    if (!reader) return res.end();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) fail(res, '分片代理失败：' + e.message, 502);
    else res.end();
  }
}

// ---------- 下载：把 HLS 分片合并成 .ts，或用 ffmpeg 实时转封装成 MP4 ----------
const dlActive = new Map(); // ip -> 进行中的下载数

/** 找 ffmpeg：环境变量 > bin/ 自带 > PATH */
function findFfmpeg() {
  const local = path.join(ROOT, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const cands = [process.env.FFMPEG, local].filter(Boolean);
  for (const c of cands) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  try {
    const r = spawnSync('ffmpeg', ['-version'], { timeout: 4000, stdio: 'ignore' });
    if (r.status === 0) return 'ffmpeg';
  } catch {}
  return '';
}

const FFMPEG = findFfmpeg();

function safeFilename(s) {
  return String(s || 'video')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'video';
}

/** 解析 m3u8：主列表取最高码率，返回分片列表和可能的 AES-128 密钥 */
async function resolvePlaylist(url, depth = 0) {
  if (depth > 3) throw new Error('播放列表嵌套过深');
  const text = await fetchText(url, { timeout: 15000, retries: 1 });
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    let best = null;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      const bw = Number(/BANDWIDTH=(\d+)/i.exec(lines[i])?.[1] || 0);
      const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
      if (!uri) continue;
      const abs = new URL(uri, url).toString();
      if (!best || bw > best.bw) best = { bw, url: abs };
    }
    if (!best) throw new Error('主播放列表解析失败');
    return resolvePlaylist(best.url, depth + 1);
  }

  let key = null;
  const keyLine = lines.find((l) => l.startsWith('#EXT-X-KEY'));
  if (keyLine && /METHOD=AES-128/i.test(keyLine)) {
    const uri = /URI="([^"]+)"/.exec(keyLine)?.[1];
    const ivHex = /IV=0x([0-9a-fA-F]+)/.exec(keyLine)?.[1];
    if (!uri) throw new Error('加密流缺少密钥地址');
    key = { url: new URL(uri, url).toString(), iv: ivHex || '' };
  }
  const seqMatch = lines.find((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE'));
  const mediaSequence = Number(seqMatch?.split(':')[1] || 0);

  const segments = lines.filter((l) => l && !l.startsWith('#')).map((l) => new URL(l, url).toString());
  if (!segments.length) throw new Error('没有找到可下载的分片');
  return { url, segments, key, mediaSequence };
}

function decryptSegment(buf, keyBuf, ivHex, seq) {
  const iv = ivHex
    ? Buffer.from(ivHex.padStart(32, '0').slice(0, 32), 'hex')
    : (() => {
        const b = Buffer.alloc(16);
        b.writeBigUInt64BE(BigInt(seq), 8);
        return b;
      })();
  const d = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv);
  return Buffer.concat([d.update(buf), d.final()]);
}

async function handleDownload(req, res, u) {
  const src = u.searchParams.get('src') || '';
  const id = u.searchParams.get('id') || '';
  const line = Math.max(0, Number(u.searchParams.get('line') || 0));
  const ep = Math.max(0, Number(u.searchParams.get('ep') || 0));
  if (!src || !id) return fail(res, '缺少参数', 400);

  const ip = req.socket.remoteAddress || 'unknown';
  const running = dlActive.get(ip) || 0;
  if (running >= 3) return fail(res, '同时下载任务太多，等一个下完再点', 429);
  dlActive.set(ip, running + 1);
  let released = false;
  const done = () => {
    if (released) return;
    released = true;
    dlActive.set(ip, Math.max(0, (dlActive.get(ip) || 1) - 1));
  };

  let closed = false;
  req.on('close', () => {
    closed = true;
    // 客户端断开：立刻释放名额，并关掉响应，别让后面的分片继续拉
    done();
    if (!res.writableEnded) res.destroy();
  });
  const waitDrain = () =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, 15000);
      res.once('drain', () => {
        clearTimeout(t);
        resolve();
      });
    });

  try {
    const lines = await indexer.episodes(src, id);
    const l = lines[line] || lines[0];
    const e = l?.episodes?.[ep] || l?.episodes?.[0];
    if (!e) return fail(res, '找不到这一集的播放地址', 404);

    const item = store.get(src, id);
    const wantMp4 = (u.searchParams.get('fmt') || 'mp4') === 'mp4' && !!FFMPEG;
    const ext = wantMp4 ? '.mp4' : '.ts';
    const filename = safeFilename(`${item?.name || 'video'} ${e.name}`) + ext;

    const pl = await resolvePlaylist(e.url);
    const keyBuf = pl.key ? Buffer.from(await (await fetchRaw(pl.key.url, { timeout: 15000 })).arrayBuffer()) : null;

    // MP4：边拉分片边喂给 ffmpeg 转封装（-c copy，不重新编码），fragmented MP4 边下边可播
    let ff = null;
    if (wantMp4) {
      ff = spawn(FFMPEG, [
        '-hide_banner', '-loglevel', 'error',
        '-i', 'pipe:0',
        '-c', 'copy',
        '-bsf:a', 'aac_adtstoasc',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-f', 'mp4',
        'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
      ff.stdout.pipe(res);
      ff.stderr.on('data', (d) => {
        const s = String(d).trim();
        if (s) console.warn('[dl/ffmpeg]', s.slice(0, 200));
      });
      ff.on('error', (err) => console.error('[dl] ffmpeg 启动失败', err.message));
      req.on('close', () => {
        try { ff.kill('SIGKILL'); } catch {}
      });
    }

    res.writeHead(200, {
      'Content-Type': wantMp4 ? 'video/mp4' : 'video/mp2t',
      'Content-Disposition': `attachment; filename="video${ext}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });

    const writeChunk = async (buf) => {
      if (closed) return false;
      if (ff) {
        if (!ff.stdin.write(buf)) {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 15000);
            ff.stdin.once('drain', () => { clearTimeout(t); resolve(); });
          });
        }
        return !closed && ff.exitCode === null;
      }
      if (!res.write(buf)) {
        await waitDrain();
        return !closed;
      }
      return true;
    };

    let total = 0;
    const MAX = 4 * 1024 * 1024 * 1024; // 4GB 上限，防跑飞
    for (let i = 0; i < pl.segments.length; i++) {
      if (closed) break;
      const segUrl = pl.segments[i];
      let buf = null;
      for (let attempt = 0; attempt < 2 && !buf; attempt++) {
        try {
          const r = await fetchRaw(segUrl, {
            timeout: 25000,
            headers: { Referer: new URL(segUrl).origin + '/', Origin: new URL(segUrl).origin },
          });
          if (r.status !== 200) throw new Error('HTTP ' + r.status);
          buf = Buffer.from(await r.arrayBuffer());
        } catch (err) {
          if (attempt === 1) {
            console.warn('[dl] 分片失败', segUrl, err.message);
            buf = Buffer.alloc(0);
          }
        }
      }
      if (!buf || !buf.length) continue;
      if (keyBuf) {
        try {
          buf = decryptSegment(buf, keyBuf, pl.key.iv, pl.mediaSequence + i);
        } catch {
          /* 解密失败就原样写，播放器可能仍能容错 */
        }
      }
      total += buf.length;
      if (total > MAX) break;
      const ok = await writeChunk(buf);
      if (!ok) break;
    }

    if (ff) {
      try { ff.stdin.end(); } catch {}
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 20000);
        ff.once('close', () => { clearTimeout(t); resolve(); });
      });
      if (!res.writableEnded) res.end();
    } else {
      res.end();
    }
    console.log(`[dl] ${filename} 完成，${(total / 1048576).toFixed(1)} MB / ${pl.segments.length} 片`);
  } catch (err) {
    console.error('[dl] 失败', err.message);
    if (!res.headersSent) fail(res, '下载失败：' + err.message, 502);
    else res.end();
  } finally {
    done();
  }
}

// ---------- 静态文件 ----------
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) return fail(res, '非法路径', 403);
  fs.stat(filePath, (err, st) => {
    if (!err && st.isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const type = MIME[ext] || 'application/octet-stream';
      const cache = ext === '.html' ? 'no-cache' : 'public, max-age=3600';
      const headers = { 'Content-Type': type, 'Cache-Control': cache };
      if (gzipOk(req) && /^(text\/|application\/(javascript|json))/.test(type)) {
        const buf = zlib.gzipSync(fs.readFileSync(filePath));
        headers['Content-Encoding'] = 'gzip';
        headers['Content-Length'] = buf.length;
        headers['Vary'] = 'Accept-Encoding';
        res.writeHead(200, headers);
        return res.end(buf);
      }
      headers['Content-Length'] = st.size;
      res.writeHead(200, headers);
      return fs.createReadStream(filePath).pipe(res);
    }
    // SPA 兜底：无扩展名路径回落到 index.html
    if (!path.extname(rel)) {
      const html = path.join(PUBLIC_DIR, 'index.html');
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      return fs.createReadStream(html).pipe(res);
    }
    return fail(res, '文件不存在', 404);
  });
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const u = parseUrl(req.url || '/');
  const p = u.pathname;
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      return res.end();
    }

    // 健康检查：不带口令也能访问，方便监控 / 容器 healthcheck
    if (p === '/api/healthz') {
      return json(res, {
        ok: true,
        uptime: Math.round(process.uptime()),
        items: store.size,
        sources: registry.list({ enabledOnly: true }).length,
        auth: auth.enabled,
        indexer: indexer.state.phase,
      });
    }

    // 身份：账号会话 优先，其次游客码
    const me = auth.identify(req, users);
    req.user = me;

    // 滚动续期：让"免登录"一直续下去（浏览器 Cookie 上限 400 天）
    if (me && (p === '/api/bootstrap' || !p.startsWith('/api/'))) {
      const renew = me.guest ? auth.refreshGuestCookie(req) : auth.refreshCookie(req);
      if (renew) res.setHeader('Set-Cookie', renew);
    }

    // 游客免输链接：?k=口令
    if (!me) {
      const viaLink = u.searchParams.get('k');
      if (viaLink !== null) {
        if (!auth.checkKey(viaLink)) {
          res.writeHead(403, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
          return res.end('<meta charset="utf-8"><p style="font-family:sans-serif;padding:40px;color:#c00">家庭口令不对。</p>');
        }
        const clean = new URL(u.toString());
        clean.searchParams.delete('k');
        const target = clean.pathname + (clean.searchParams.toString() ? '?' + clean.searchParams.toString() : '');
        res.writeHead(302, { 'Set-Cookie': auth.cookieHeader(), Location: target });
        return res.end();
      }
    }

    // 登录相关（登录前也能访问）
    if (p === '/api/setup' && req.method === 'POST') return await handleSetup(req, res);
    if (p === '/api/login' && req.method === 'POST') return await handleLogin(req, res);
    if (p === '/api/guest' && req.method === 'POST') return await handleGuestLogin(req, res);
    if (p === '/api/logout') {
      res.writeHead(302, { 'Set-Cookie': [auth.clearHeader(), auth.clearSessionHeader()], Location: '/login' });
      return res.end();
    }
    if (p === '/login') {
      // 已用账号登录的直接回首页；游客仍可进登录页去创建/切换到账号
      if (me && !me.guest) {
        res.writeHead(302, { Location: '/' });
        return res.end();
      }
      return serveLogin(res, { next: u.searchParams.get('next') || '/', asGuest: !!(me && me.guest) });
    }
    if (!me) {
      if (p.startsWith('/assets/img/')) return serveStatic(req, res, p);
      if (p.startsWith('/api/')) return fail(res, '请先登录', 401);
      return serveLogin(res, { next: p + (u.search || '') });
    }

    // 我的数据（账号存在服务器，游客只用本机）
    if (p === '/api/me') {
      if (me.guest) return json(res, { ok: true, user: me, history: [], fav: [] });
      const d = users.getData(me.id);
      return json(res, { ok: true, user: me, history: d.history, fav: d.fav });
    }
    if (p === '/api/me/data' && req.method === 'POST') {
      if (me.guest) return json(res, { ok: true, guest: true });
      let body = {};
      try {
        body = await readBody(req, 512 * 1024);
      } catch (e) {
        return fail(res, e.message);
      }
      return json(res, { ok: true, ...users.saveData(me.id, body) });
    }

    // 账号管理（仅管理员）
    if (p === '/api/users') {
      if (me.role !== 'admin') return fail(res, '只有管理员能管理账号', 403);
      if (req.method === 'GET') {
        return json(res, { ok: true, users: users.publicList(), guestEnabled: auth.enabled, guestKey: auth.key });
      }
      let body = {};
      try {
        body = await readBody(req, 8192);
      } catch (e) {
        return fail(res, e.message);
      }
      try {
        const action = body.action;
        if (action === 'add') users.create({ name: body.name, pass: body.pass, role: body.role === 'admin' ? 'admin' : 'member' });
        else if (action === 'reset') users.setPass(body.id, body.pass);
        else if (action === 'rename') users.rename(body.id, body.name);
        else if (action === 'delete') users.remove(body.id);
        else if (action === 'guestkey') auth.setKey(body.key || '');
        else return fail(res, '未知操作：' + action);
        return json(res, { ok: true, users: users.publicList(), guestEnabled: auth.enabled, guestKey: auth.key });
      } catch (e) {
        return fail(res, e.message);
      }
    }

    if (p === '/api/bootstrap') return handleBootstrap(req, res);
    if (p === '/api/home') return handleHome(req, res);
    if (p === '/api/list') return handleList(req, res, u);
    if (p === '/api/search') return handleSearch(req, res, u);
    if (p === '/api/detail') return await handleDetail(req, res, u);
    if (p === '/api/detail/lines') return await handleDetailLines(req, res, u);
    if (p === '/api/probe') {
      const src = u.searchParams.get('src') || '';
      const id = u.searchParams.get('id') || '';
      if (!src || !id) return fail(res, '缺少参数', 400);
      return json(res, { ok: true, ...(await indexer.probeLines({ src, id })) });
    }
    if (p === '/api/sources') {
      // 片源管理（看状态、增删改、改口令、调抓取深度）只允许管理员：游客和普通成员一律 403
      if (!me || me.role !== 'admin') return fail(res, '只有管理员能管理片源', 403);
      if (req.method === 'POST') return await handleSourcesPost(req, res);
      return handleSourcesGet(req, res);
    }
    if (p === '/api/rank') {
      const type = u.searchParams.get('type') || 'hot';
      const limit = Number(u.searchParams.get('limit') || 12);
      return json(res, { ok: true, type, items: store.rank(type, limit) });
    }
    if (p === '/api/stats') {
      if (!me || me.role !== 'admin') return fail(res, '只有管理员能查看', 403);
      return json(res, { ok: true, stats: store.stats(), indexer: indexer.status(), sources: registry.publicInfo() });
    }
    if (p === '/api/health') {
      await indexer.healthTick().catch(() => {});
      return json(res, { ok: true, sources: registry.publicInfo() });
    }
    if (p === '/api/img') return await handleImg(req, res, u);
    if (p === '/api/caps') {
      return json(res, { ok: true, ffmpeg: !!FFMPEG, mp4: !!FFMPEG, platform: process.platform });
    }
    if (p === '/api/dl') return await handleDownload(req, res, u);
    if (p === '/api/hls') return await handleHls(req, res, u);
    if (p === '/api/seg') return await handleSeg(req, res, u);
    if (p === '/api/playurl') {
      const src = u.searchParams.get('src') || '';
      const id = u.searchParams.get('id') || '';
      const line = Math.max(0, Number(u.searchParams.get('line') || 0));
      const ep = Math.max(0, Number(u.searchParams.get('ep') || 0));
      const lines = await indexer.episodes(src, id).catch(() => []);
      const l = lines[line] || lines[0];
      const e = l?.episodes?.[ep] || l?.episodes?.[0];
      if (!e) return fail(res, '找不到播放地址', 404);
      return json(res, { ok: true, url: e.url, name: e.name, line: l.line, srcName: registry.get(src)?.name || src });
    }
    if (p === '/api/random') {
      const all = [...store.items.values()];
      if (!all.length) return fail(res, '索引为空', 404);
      const it = all[Math.floor(Math.random() * all.length)];
      return json(res, { ok: true, item: { src: it.src, id: it.id, key: it.src + ':' + it.id, name: it.name } });
    }
    if (p === '/api/verify-key' && req.method === 'POST') {
      let body = {};
      try {
        body = await readBody(req, 4096);
      } catch {}
      if (!auth.enabled) return json(res, { ok: true, authDisabled: true });
      const ok = auth.checkKey(body.key);
      if (!ok) return json(res, { ok: false, error: '家庭口令不对' }, 401);
      return json(res, { ok: true });
    }

    if (p.startsWith('/api/')) return fail(res, '未知接口：' + p, 404);
    return serveStatic(req, res, p);
  } catch (e) {
    console.error('[server]', e);
    if (!res.headersSent) fail(res, '服务器错误：' + e.message, 500);
    else res.end();
  }
});

// ---------- 启动 ----------
const restored = store.loadSnapshot();
console.log(`[init] 索引快照: ${restored} 条`);
console.log(`[init] 采集源: ${registry.list({ enabledOnly: true }).length}/${registry.list().length} 启用`);

server.listen(PORT, HOST, () => {
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .filter((n) => n && n.family === 'IPv4' && !n.internal)
    .map((n) => n.address);
  console.log('\n  ' + registry.site.name + ' 已启动');
  console.log(`  本机访问   → http://127.0.0.1:${PORT}`);
  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const ip of lan) console.log(`  局域网访问 → http://${ip}:${PORT}`);
  } else {
    console.log(`  （当前只监听 ${HOST}，手机/其它设备访问请用 局域网共享.cmd 启动）`);
  }
  if (users.count === 0) {
    console.log('  账号       → 还没有账号，首次打开会引导创建管理员');
  } else {
    console.log(`  账号       → ${users.count} 个（管理员：${users.admin?.name || '-'}）`);
  }
  if (auth.enabled) {
    console.log(`  游客码     → 已开启（进站后可只读浏览，记录不落服务器）`);
    for (const ip of lan) console.log(`  游客链接   → http://${ip}:${PORT}/?k=${auth.key}`);
  } else {
    console.log('  游客码     → 未开启');
  }
  console.log('');
  indexer.start();
});

const shutdown = () => {
  console.log('\n[exit] 保存索引并退出…');
  indexer.stop();
  store.saveSnapshot();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
