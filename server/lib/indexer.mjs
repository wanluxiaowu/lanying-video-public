// 后台索引器：抓取列表页建立元数据索引；分类队列轮转深挖；详情按 id 实时取剧集
import { createLimiter, fetchJson, sleep } from './http.mjs';
import { probeLine } from './probe.mjs';
import { toItem, parseLines, normName, stripHtml } from './normalize.mjs';
import { classify, CAT_MAP } from './taxonomy.mjs';

const BUCKET_ORDER = { movie: 0, doc: 1, sport: 2, variety: 3, anime: 4, tv: 5, short: 6, other: 7 };

export class Indexer {
  constructor({ registry, store }) {
    this.registry = registry;
    this.store = store;
    this.limit = createLimiter(6); // 后台抓取用
    this.fg = createLimiter(10); // 前台（用户正在等的请求）单独一条道，不会被抓取任务堵住
    this.pageCache = new Map(); // "src:pg[:t]" -> {exp, json}
    this.classCache = new Map(); // src -> {exp, classes}
    this.epCache = new Map(); // "src:id" -> {exp, lines}
    this.detailCache = new Map(); // "src:id" -> {exp, data}
    this.probeCache = new Map(); // "src:id" -> {exp, data}（线路测速结果）
    this.searchCache = new Map(); // norm(wd) -> {exp, items}
    this.noSearch = new Set();
    this.queue = [];
    this.queueIndex = 0;
    this.queueMeta = { total: 0, done: 0, buckets: {} };
    this.state = { phase: 'idle', message: '空闲', done: 0, total: 0, lastRun: 0, errors: [], added: 0 };
    this.stopped = false;
    this.timers = [];
    this.homeCache = { exp: 0, data: null };
  }

  /* ---------------- 抓取基础 ---------------- */
  buildUrl(src, params) {
    const u = new URL(src.api);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  async fetchPage(src, pg, { t, cacheMs = 120000 } = {}) {
    const ck = src.key + ':' + pg + (t ? ':t' + t : '');
    const hit = this.pageCache.get(ck);
    if (hit && hit.exp > Date.now()) return hit.json;
    const params = { ac: 'detail', pg };
    if (t) params.t = t;
    const json = await this.limit(() => fetchJson(this.buildUrl(src, params), { timeout: 15000, retries: 1 }));
    this.pageCache.set(ck, { exp: Date.now() + cacheMs, json });
    if (this.pageCache.size > 900) {
      const now = Date.now();
      for (const [k, v] of this.pageCache) if (v.exp < now) this.pageCache.delete(k);
    }
    return json;
  }

  async crawlPage(src, pg, opts = {}) {
    const t0 = Date.now();
    const json = await this.fetchPage(src, pg, opts);
    const list = Array.isArray(json.list) ? json.list : [];
    let added = 0;
    for (const raw of list) {
      const item = toItem(src.key, raw);
      if (item && this.store.upsert(item)) added++;
    }
    // 分类抓取的 total 是分类数，别拿它覆盖片库总量
    const patch = { ok: true, ms: Date.now() - t0 };
    const total = Number(json.total) || 0;
    if (!opts.t && total > 0) patch.total = total;
    this.registry.mark(src.key, patch);
    return { list, added, total };
  }

  async crawlSource(src, pages, { onProgress, t } = {}) {
    let added = 0;
    for (let pg = 1; pg <= pages; pg++) {
      if (this.stopped) break;
      if (this.shouldSkip(src)) break;
      try {
        const r = await this.crawlPage(src, pg, { t });
        added += r.added;
        if (!r.list.length) break;
      } catch (e) {
        this.registry.mark(src.key, { ok: false, ms: 0, error: e.message.slice(0, 60) });
        this.pushError(src.name + (t ? ' 分类' + t : '') + ' p' + pg + ': ' + e.message.slice(0, 50));
        break;
      }
      if (onProgress) onProgress();
      await sleep(100 + Math.random() * 160);
    }
    return added;
  }

  /* ---------------- 分类表 ---------------- */
  async classes(src) {
    const hit = this.classCache.get(src.key);
    if (hit && hit.exp > Date.now()) return hit.classes;
    const json = await this.limit(() => fetchJson(this.buildUrl(src, { ac: 'list' }), { timeout: 12000, retries: 0 }));
    const classes = (Array.isArray(json.class) ? json.class : []).map((c) => ({
      id: String(c.type_id),
      name: stripHtml(c.type_name),
      pid: String(c.type_pid ?? ''),
      bucket: classify(stripHtml(c.type_name)),
    }));
    // 这里拿到的 total 才是整站片库总量，比列表页接口可靠
    if (Number(json.total) > 0) this.registry.mark(src.key, { total: Number(json.total) });
    this.classCache.set(src.key, { exp: Date.now() + 6 * 3600e3, classes });
    return classes;
  }

  /** 连续失败 3 次以上，退避 10 分钟，别把对方惹毛也更省资源 */
  shouldSkip(src) {
    const h = this.registry.ensureHealth(src.key);
    return h.fails >= 3 && Date.now() - (h.lastTry || 0) < 10 * 60000;
  }

  /* ---------------- 索引队列：按分类深挖 ---------------- */
  async buildQueue() {
    const sources = this.registry.list({ enabledOnly: true });
    const tasks = [];
    for (const src of sources) {
      let classes = [];
      try {
        classes = await this.classes(src);
      } catch (e) {
        this.pushError(src.name + ' 分类表: ' + e.message.slice(0, 40));
        continue;
      }
      for (const c of classes) {
        if (!c.bucket) continue;
        tasks.push({ src: src.key, t: c.id, name: c.name, bucket: c.bucket });
      }
    }
    tasks.sort((a, b) => (BUCKET_ORDER[a.bucket] ?? 9) - (BUCKET_ORDER[b.bucket] ?? 9));
    this.queue = tasks;
    this.queueIndex = 0;
    const buckets = {};
    for (const t of tasks) buckets[t.bucket] = (buckets[t.bucket] || 0) + 1;
    this.queueMeta = { total: tasks.length, done: 0, buckets };
    this.state.message = '分类队列就绪：' + tasks.length + ' 个分类';
    return tasks;
  }

  /** 处理队列中的任务（每个任务抓若干页） */
  async processQueue(count = 1, pages = 2) {
    let handled = 0;
    for (let i = 0; i < count && this.queueIndex < this.queue.length; i++) {
      const task = this.queue[this.queueIndex++];
      const src = this.registry.get(task.src);
      this.queueMeta.done = this.queueIndex;
      if (this.state.phase === 'ready') {
        this.state.message = `分类补全中 ${this.queueIndex}/${this.queue.length} · ${task.name}`;
      }
      if (!src || !src.enabled || this.shouldSkip(src)) continue;
      try {
        for (let pg = 1; pg <= pages; pg++) {
          const r = await this.crawlPage(src, pg, { t: task.t });
          if (!r.list.length) break;
          this.state.added = (this.state.added || 0) + r.added;
          await sleep(220 + Math.random() * 200);
        }
        handled++;
      } catch (e) {
        this.registry.mark(src.key, { ok: false, error: e.message.slice(0, 50) });
      }
      await sleep(120);
    }
    if (this.queueIndex >= this.queue.length && this.queue.length) {
      this.state.message = '分类队列已跑完一轮，等待下一轮';
      this.queueIndex = 0; // 下一轮重新跑（有缓存，不会重复请求）
      this.queueMeta.done = 0;
      await sleep(60000);
    }
    if (handled && this.store.dirty) this.store.saveSnapshot();
    return handled;
  }

  /* ---------------- 剧集（详情） ---------------- */
  /** 取某一集/线路的剧集列表；opts 控制前台预算（默认给后台抓取用） */
  async episodes(srcKey, id, { timeout = 9000, retries = 1, limit = this.limit } = {}) {
    const key = srcKey + ':' + id;
    const hit = this.epCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.lines;
    const src = this.registry.get(srcKey);
    if (!src) return [];
    const json = await limit(() =>
      fetchJson(this.buildUrl(src, { ac: 'detail', ids: id }), { timeout, retries })
    );
    const raw = (json.list || [])[0];
    const lines = raw ? parseLines(raw.vod_play_from, raw.vod_play_url, { withEpisodes: true }) : [];
    if (lines.length) {
      this.epCache.set(key, { exp: Date.now() + 30 * 60000, lines });
      if (this.epCache.size > 400) {
        const now = Date.now();
        for (const [k, v] of this.epCache) if (v.exp < now) this.epCache.delete(k);
      }
    }
    return lines;
  }

  /** 索引里没有时，按 id 去源站补一次（旧链接/索引缺口兜底） */
  async fetchItemById(srcKey, id) {
    const src = this.registry.get(srcKey);
    if (!src || !src.enabled) return null;
    try {
      const json = await this.limit(() =>
        fetchJson(this.buildUrl(src, { ac: 'detail', ids: id }), { timeout: 9000, retries: 1 })
      );
      const raw = (json.list || [])[0];
      if (!raw) return null;
      const item = toItem(src.key, raw);
      if (item) this.store.upsert(item);
      return item;
    } catch {
      return null;
    }
  }

  /** 详情：标题归并 + 各源按 id 取剧集（分层加载：先给前几条线路，其余走 /api/detail/lines 补齐） */
  async detail({ src, id, name, budgetMs = 3500, maxMembers = 4, full = false }) {
    if (full) {
      budgetMs = 4200;
      maxMembers = 10;
    }
    let primary = src && id ? this.store.get(src, id) : null;
    if (!primary && src && id) primary = await this.fetchItemById(src, id);
    if (!primary && name) primary = this.store.findByNorm(normName(name));
    if (!primary) return null;

    const cacheKey = (src || '') + ':' + (id || primary.id);
    const cached = this.detailCache.get(cacheKey);
    if (cached && cached.exp > Date.now() && (cached.data.pending === 0 || full === false)) {
      if (!full || cached.data.pending === 0) return cached.data;
    }

    let members = this.store.membersOf(primary.norm, primary.year);
    if (members.length < 2) {
      // 只在索引里找不到其它线路时才去实时搜，且不占用前台预算
      this.searchLive(primary.name).catch(() => {});
    }
    const use = members.filter((m) => this.healthy(m.src)).slice(0, maxMembers);
    const deadline = Date.now() + budgetMs;
    const results = await Promise.all(
      use.map((m) =>
        this.episodes(m.src, m.id, {
          timeout: Math.max(1200, deadline - Date.now()),
          retries: 0,
          limit: this.fg,
        }).catch(() => null)
      )
    );

    const lines = [];
    results.forEach((eps, i) => {
      const m = use[i];
      if (!eps || !eps.length) return;
      const s = this.registry.get(m.src);
      for (const l of eps) {
        lines.push({
          src: m.src,
          srcName: s?.name || m.src,
          id: m.id,
          line: l.line,
          epCount: l.episodes.length,
          episodes: l.episodes,
          weight: s?.weight || 50,
        });
      }
    });
    lines.sort((a, b) => b.weight - a.weight || b.epCount - a.epCount);

    const related = this.store
      .groupItems(this.store.filter({ cat: primary.cat }))
      .filter((g) => g.name !== primary.name)
      .sort((a, b) => (b.pic ? 1 : 0) - (a.pic ? 1 : 0) || b.hits - a.hits)
      .slice(0, 12);

    return {
      item: {
        id: primary.id,
        src: primary.src,
        key: primary.src + ':' + primary.id,
        name: primary.name,
        sub: primary.sub,
        pic: primary.pic,
        type: primary.type,
        cat: primary.cat,
        year: primary.year,
        area: primary.area,
        lang: primary.lang,
        actor: primary.actor,
        director: primary.director,
        content: primary.content,
        remarks: primary.remarks,
        score: primary.score,
        hits: use.reduce((s, m) => s + (m.hits || 0), 0),
        time: primary.time,
        epCount: Math.max(...use.map((m) => m.epCount || 0)),
        lineCount: lines.length,
        sources: [...new Set(use.map((m) => m.src))],
        memberCount: use.length,
      },
      lines,
      sources: [...new Set(use.map((m) => m.src))],
      related: related.map((g) => ({
        id: g.id, src: g.src, key: g.key, name: g.name, pic: g.pic, remarks: g.remarks,
        year: g.year, area: g.area, type: g.type, cat: g.cat, score: g.score, hits: g.hits,
        time: g.time, epCount: g.epCount, lineCount: g.lineCount, sources: g.sources,
      })),
      pending: Math.max(0, members.length - use.length),
    };

    if (lines.length) {
      this.detailCache.set(cacheKey, { exp: Date.now() + 60000, data });
      if (this.detailCache.size > 300) {
        const now = Date.now();
        for (const [k, v] of this.detailCache) if (v.exp < now) this.detailCache.delete(k);
      }
    }
    return data;
  }

  /** 详情补齐：把所有同名线路都抓回来（前台第二次请求，给更宽的预算） */
  /** 线路测速：并发测各线路首帧延迟，挑出最快的（结果缓存 3 分钟） */
  async probeLines({ src, id, limit = 5, budgetMs = 4500 }) {
    const key = `${src}:${id}`;
    const hit = this.probeCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.data;

    const { lines } = await this.detailLines({ src, id, budgetMs: 3000, maxMembers: 5 });
    const use = (lines || []).slice(0, limit);
    if (!use.length) return { ok: false, lines: [], fastest: null };

    // 总预算：超时的线路不拖累整体，直接标记为"未测出"
    const deadline = Date.now() + budgetMs;
    const results = await Promise.all(
      use.map(async (l) => {
        const ep = (l.episodes || [])[0];
        const remain = deadline - Date.now();
        const base = { src: l.src, id: l.id, line: l.line, name: l.srcName, epCount: l.epCount };
        if (!ep || remain < 700) return { ...base, ok: false, ms: 99999, error: '超时' };
        const r = await probeLine(ep.url, { timeout: Math.min(4000, remain) });
        return { ...base, ok: !!r.ok, ms: r.ok ? r.ms : 99999, via: r.via || '', error: r.error || '' };
      })
    );

    results.sort((a, b) => (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1));
    const data = { ok: true, lines: results, fastest: results.find((r) => r.ok) || null };
    this.probeCache.set(key, { exp: Date.now() + 3 * 60000, data });
    if (this.probeCache.size > 200) {
      const now = Date.now();
      for (const [k, v] of this.probeCache) if (v.exp < now) this.probeCache.delete(k);
    }
    return data;
  }

  /** 健康度：最近明显异常的源，前台就不等它了，免得拖慢首屏 */  healthy(srcKey) {
    const s = this.registry.get(srcKey);
    if (!s || !s.enabled) return false;
    const h = this.registry.ensureHealth(srcKey);
    if (h.fails >= 2 && Date.now() - (h.lastOk || 0) > 10 * 60000) return false;
    return true;
  }

  async detailLines({ src, id, budgetMs = 4200, maxMembers = 10 }) {
    let primary = src && id ? this.store.get(src, id) : null;
    if (!primary && src && id) primary = await this.fetchItemById(src, id);
    if (!primary) return { lines: [], sources: [] };

    const members = this.store.membersOf(primary.norm, primary.year).filter((m) => this.healthy(m.src)).slice(0, maxMembers);
    const deadline = Date.now() + budgetMs;
    const results = await Promise.all(
      members.map((m) =>
        this.episodes(m.src, m.id, {
          timeout: Math.max(1500, deadline - Date.now()),
          retries: 0,
          limit: this.fg,
        }).catch(() => null)
      )
    );
    const lines = [];
    results.forEach((eps, i) => {
      const m = members[i];
      if (!eps || !eps.length) return;
      const s = this.registry.get(m.src);
      for (const l of eps) {
        lines.push({
          src: m.src,
          srcName: s?.name || m.src,
          id: m.id,
          line: l.line,
          epCount: l.episodes.length,
          episodes: l.episodes,
          weight: s?.weight || 50,
        });
      }
    });
    lines.sort((a, b) => b.weight - a.weight || b.epCount - a.epCount);

    // 把补全结果并进详情缓存，避免下次又慢一遍
    const cacheKey = (src || '') + ':' + (id || primary.id);
    const hit = this.detailCache.get(cacheKey);
    if (hit && hit.exp > Date.now()) {
      hit.data.lines = lines;
      hit.data.sources = [...new Set(members.map((m) => m.src))];
      hit.data.item.lineCount = lines.length;
      hit.data.pending = 0;
    }
    return { lines, sources: [...new Set(members.map((m) => m.src))] };
  }

  /* ---------------- 实时搜索 ---------------- */
  async searchLive(wd, { max = 8, timeout = 6000 } = {}) {
    const key = normName(wd);
    if (!key) return [];
    const cached = this.searchCache.get(key);
    if (cached && cached.exp > Date.now()) return cached.items;
    const reps = new Map();
    for (const s of this.registry.list({ enabledOnly: true })) {
      if (this.noSearch.has(s.key)) continue;
      const poolKey = s.pool || s.key;
      if (!reps.has(poolKey)) reps.set(poolKey, s);
    }
    const picked = [...reps.values()].slice(0, max);
    const items = [];
    await Promise.all(
      picked.map(async (src) => {
        try {
          const json = await this.limit(() =>
            fetchJson(this.buildUrl(src, { ac: 'detail', wd, pg: 1 }), { timeout, retries: 0 })
          );
          const list = Array.isArray(json.list) ? json.list : [];
          for (const raw of list) {
            const item = toItem(src.key, raw);
            if (!item) continue;
            this.store.upsert(item);
            items.push(item);
          }
          this.registry.mark(src.key, { ok: true, ms: 0, total: Number(json.total) || 0 });
        } catch (e) {
          if (e.notJson || /暂不支持/.test(e.message)) this.noSearch.add(src.key);
        }
      })
    );
    this.searchCache.set(key, { exp: Date.now() + 300000, items });
    if (this.searchCache.size > 200) this.searchCache.clear();
    return items;
  }

  /* ---------------- 首页缓存 ---------------- */
  getHome() {
    if (this.homeCache.exp > Date.now()) return this.homeCache.data;
    const data = this.store.home();
    this.homeCache = { exp: Date.now() + 20000, data };
    return data;
  }

  /* ---------------- 生命周期 ---------------- */
  pushError(msg) {
    this.state.errors.unshift(new Date().toLocaleTimeString('zh-CN') + ' ' + msg);
    if (this.state.errors.length > 6) this.state.errors.pop();
  }

  async warmup() {
    const sources = this.registry.list({ enabledOnly: true });
    const depth = this.registry.site.indexDepth || 10;
    this.state.phase = 'warming';
    this.state.message = '正在抓取最新片源';
    this.state.total = sources.length * depth;
    this.state.done = 0;
    await Promise.all(
      sources.map((src) => this.crawlSource(src, depth, { onProgress: () => this.state.done++ }))
    );
    this.state.lastRun = Date.now();
    this.state.phase = 'ready';
    this.state.message = '最新片源就绪';
    this.store.saveSnapshot();
    await this.buildQueue();
    // 先把电影类补齐，再交给常驻队列慢慢跑（每分类抓几页，可在页面「抓取设置」里调）
    this.state.message = '正在补全电影分类';
    await this.processQueue(60, this.registry.site.crawlPages || 2);
    this.state.message = '索引就绪';
    this.homeCache.exp = 0;
    return this.store.size;
  }

  async refreshLatest() {
    const sources = this.registry.list({ enabledOnly: true });
    await Promise.all(sources.map((src) => this.crawlSource(src, 2).catch(() => 0)));
    this.state.lastRun = Date.now();
    this.homeCache.exp = 0;
    if (this.store.dirty) this.store.saveSnapshot();
  }

  start() {
    this.stopped = false;
    const run = async () => {
      try {
        await this.warmup();
      } catch (e) {
        this.pushError('建索引失败: ' + e.message);
      }
      if (this.stopped) return;
      this.timers.push(
        setInterval(() => {
          if (this.stopped) return;
          this.processQueue(1, this.registry.site.crawlPages || 2).catch((e) => this.pushError(e.message.slice(0, 50)));
        }, 3500)
      );
      this.timers.push(
        setInterval(() => {
          if (this.stopped) return;
          this.refreshLatest().catch((e) => this.pushError(e.message.slice(0, 50)));
        }, 180000)
      );
      this.timers.push(
        setInterval(() => {
          if (this.stopped) return;
          if (this.store.dirty) this.store.saveSnapshot();
        }, 60000)
      );
    };
    run();
  }

  stop() {
    this.stopped = true;
    this.timers.forEach(clearInterval);
    this.timers = [];
  }

  status() {
    return {
      ...this.state,
      queue: { total: this.queueMeta.total, done: this.queueMeta.done, buckets: this.queueMeta.buckets },
      size: this.store.size,
    };
  }

  healthTick() {
    const sources = this.registry.list({ enabledOnly: true });
    return Promise.all(
      sources
        .filter((s) => Date.now() - (this.registry.ensureHealth(s.key).lastTry || 0) > 300000)
        .map((s) => this.crawlPage(s, 1).catch((e) => this.registry.mark(s.key, { ok: false, error: e.message.slice(0, 50) })))
    );
  }
}
