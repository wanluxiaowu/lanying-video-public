// 本地索引：聚合各采集站条目，按标题归并线路，提供分类/搜索查询
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { CATS, CAT_MAP, classify, isBlocked } from './taxonomy.mjs';
import { normName } from './normalize.mjs';

const SNAPSHOT_VERSION = 3;

export class Store {
  constructor({ dataDir, registry }) {
    this.dataDir = dataDir;
    this.registry = registry;
    this.items = new Map(); // "src:id" -> item（仅元数据）
    this.updatedAt = 0;
    this.dirty = false;
    this.snapshotPath = path.join(dataDir, 'index.json.gz');
  }

  static keyOf(src, id) {
    return src + ':' + id;
  }

  get size() {
    return this.items.size;
  }

  get(src, id) {
    return this.items.get(Store.keyOf(src, id)) || null;
  }

  clearSource(src) {
    for (const [k, v] of this.items) if (v.src === src) this.items.delete(k);
    this.dirty = true;
  }

  upsert(item) {
    if (isBlocked(item.type)) return false; // 屏蔽分类永远进不来
    const k = Store.keyOf(item.src, item.id);
    const old = this.items.get(k);
    if (old && old.time === item.time && old.epCount === item.epCount && old.lineCount === item.lineCount) return false;
    item.cat = classify(item.type);
    item.norm = item.norm || normName(item.name);
    this.items.set(k, item);
    this.dirty = true;
    this.updatedAt = Date.now();
    return true;
  }

  srcWeight(item) {
    const s = this.registry.get(item.src);
    return (s?.weight || 50) * 10 + (item.lineCount || 1) * 3 + (item.pic ? 1 : 0);
  }

  /** 同一部片子在各源的记录，按源权重排序 */
  membersOf(norm, year) {
    const key = norm || '';
    const out = [];
    for (const it of this.items.values()) {
      if ((it.norm || normName(it.name)) !== key) continue;
      out.push(it);
    }
    let use = out;
    if (year) {
      const same = out.filter((m) => !m.year || Math.abs(Number(m.year) - Number(year)) <= 1);
      if (same.length) use = same;
    }
    return use.sort((a, b) => this.srcWeight(b) - this.srcWeight(a));
  }

  findByNorm(norm) {
    for (const it of this.items.values()) if ((it.norm || normName(it.name)) === norm) return it;
    return null;
  }

  groupItems(items) {
    const map = new Map();
    for (const it of items) {
      const gk = it.norm || normName(it.name);
      let g = map.get(gk);
      if (!g) {
        g = { key: gk, members: [] };
        map.set(gk, g);
      }
      g.members.push(it);
    }
    const out = [];
    for (const g of map.values()) {
      const members = g.members.slice().sort((a, b) => this.srcWeight(b) - this.srcWeight(a));
      const p = members[0];
      out.push({
        id: p.id,
        src: p.src,
        key: Store.keyOf(p.src, p.id),
        name: p.name,
        pic: pickPic(members),
        remarks: members.find((m) => m.remarks)?.remarks || '',
        year: members.find((m) => m.year)?.year || '',
        area: members.find((m) => m.area)?.area || '',
        type: p.type,
        cat: p.cat,
        score: Math.max(...members.map((m) => m.score || 0)),
        hits: members.reduce((s, m) => s + (m.hits || 0), 0),
        time: Math.max(...members.map((m) => m.time || 0)),
        epCount: Math.max(...members.map((m) => m.epCount || 0)),
        blurb: (members.find((m) => m.content)?.content || '').slice(0, 110),
        lineCount: members.length,
        sources: members.map((m) => m.src),
      });
    }
    return out;
  }

  /**
   * 每部「作品」（按归一化标题）的规范分类：取权重最高那个源给它的分类。
   * 与 groupItems() 选代表（members[0]）的规则一致，保证
   * 「首页作品数 = 各分类页作品数之和」。
   */
  canonCats() {
    const key = this.items.size + ':' + this.updatedAt;
    if (this._canonCache && this._canonCache.key === key) return this._canonCache.map;
    const best = new Map();
    for (const it of this.items.values()) {
      const norm = it.norm || normName(it.name);
      const w = this.srcWeight(it);
      const cur = best.get(norm);
      if (!cur || w > cur.w) best.set(norm, { cat: it.cat, w });
    }
    const map = new Map();
    for (const [k, v] of best) map.set(k, v.cat);
    this._canonCache = { key, map };
    return map;
  }

  filter({ cat, type, area, year, wd }) {
    const out = [];
    const nwd = wd ? normName(wd) : '';
    const wantCat = cat && cat !== 'all' ? cat : '';
    const canon = wantCat ? this.canonCats() : null;
    for (const it of this.items.values()) {
      // 分类按「作品」的规范分类判断（而不是逐条记录），避免一部片被两个分类重复计数
      if (wantCat && canon.get(it.norm || normName(it.name)) !== wantCat) continue;
      if (type && it.type !== type) continue;
      if (area && it.area !== area) continue;
      if (year && it.year !== year) continue;
      if (nwd && !(it.norm || '').includes(nwd)) continue;
      out.push(it);
    }
    return out;
  }

  list({ cat = 'all', type = '', area = '', year = '', sort = 'time', page = 1, limit = 36, wd = '' } = {}) {
    const filtered = this.filter({ cat, type, area, year, wd });
    const groups = this.groupItems(filtered);
    const facets = this.facets(cat, wd);
    this.sortGroups(groups, sort);
    const total = groups.length;
    const start = (Math.max(1, page) - 1) * limit;
    return {
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
      hasMore: start + limit < total,
      items: groups.slice(start, start + limit).map(publicCard),
      facets,
    };
  }

  facets(cat, wd = '') {
    // 按"作品"计数（同名多源合并成一部），和标题里的"共 N 部作品"对得上
    const groups = this.groupItems(this.filter({ cat, wd }));
    const count = (field) => {
      const m = new Map();
      for (const g of groups) {
        const v = g[field];
        if (!v) continue;
        m.set(v, (m.get(v) || 0) + 1);
      }
      return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([name, n]) => ({ name, n }));
    };
    return {
      type: count('type'),
      area: count('area').filter((x) => x.n > 2),
      year: count('year').filter((x) => /^\d{4}$/.test(x.name)).sort((a, b) => b.name.localeCompare(a.name)),
    };
  }

  sortGroups(groups, sort) {
    if (sort === 'hits') groups.sort((a, b) => b.hits - a.hits || b.time - a.time);
    else if (sort === 'score') groups.sort((a, b) => b.score - a.score || b.time - a.time);
    else if (sort === 'lines') groups.sort((a, b) => b.lineCount - a.lineCount || b.time - a.time);
    else groups.sort((a, b) => b.time - a.time || b.hits - a.hits);
    return groups;
  }

  /** 榜单：hot 热播 / new 新上线 / score 高分 */
  rank(type = 'hot', limit = 12) {
    const groups = this.groupItems([...this.items.values()]).filter((g) => g.pic && g.cat !== 'other');
    if (type === 'new') groups.sort((a, b) => b.time - a.time || b.hits - a.hits);
    else if (type === 'score') groups.sort((a, b) => b.score - a.score || b.hits - a.hits || b.time - a.time);
    else if (type === 'lines') groups.sort((a, b) => b.lineCount - a.lineCount || b.hits - a.hits);
    else groups.sort((a, b) => b.hits - a.hits || b.time - a.time);
    return groups.slice(0, Math.max(1, Math.min(30, limit))).map((g, i) => ({ ...publicCard(g), rank: i + 1 }));
  }

  /** 24 小时内新增的作品数（按片名去重） */
  todayCount() {
    const since = Math.floor(Date.now() / 1000) - 86400;
    const seen = new Set();
    for (const it of this.items.values()) {
      if (it.time >= since) seen.add(it.norm || it.name);
    }
    return seen.size;
  }

  home() {
    const groups = this.groupItems([...this.items.values()]);
    const byTime = groups.filter((g) => g.pic).sort((a, b) => b.time - a.time || b.hits - a.hits);
    // 轮播：按热度取对数 + 分类偏好，且每类最多 2 部，避免整屏同一类型
    const CAT_W = { movie: 1.6, tv: 1.4, anime: 1.3, doc: 1.15, variety: 0.85, short: 0.75, sport: 0.6, other: 0.4 };
    const ranked = groups
      .filter((g) => g.pic && g.hits > 0 && g.cat !== 'other')
      .map((g) => ({
        g,
        s: Math.log10((g.hits || 0) + 10) * (CAT_W[g.cat] || 0.7) + (g.score || 0) * 0.15,
      }))
      .sort((a, b) => b.s - a.s);
    const seenCat = {};
    const carousel = [];
    for (const { g } of ranked) {
      if (carousel.length >= 6) break;
      if ((seenCat[g.cat] || 0) >= 2) continue;
      seenCat[g.cat] = (seenCat[g.cat] || 0) + 1;
      carousel.push(publicCard(g));
    }
    const byCat = (cat, n = 12) => byTime.filter((g) => g.cat === cat).slice(0, n).map(publicCard);
    const hot = groups
      .slice()
      .sort((a, b) => b.hits - a.hits || b.time - a.time)
      .slice(0, 12)
      .map((g, i) => ({ ...publicCard(g), rank: i + 1 }));
    return {
      carousel,
      hot,
      todayCount: this.todayCount(),
      sections: [
        { key: 'movie', title: '最新电影', items: byCat('movie') },
        { key: 'tv', title: '热播剧集', items: byCat('tv') },
        { key: 'anime', title: '人气动漫', items: byCat('anime') },
        { key: 'variety', title: '综艺速递', items: byCat('variety') },
        { key: 'short', title: '短剧精选', items: byCat('short') },
        { key: 'doc', title: '纪录片', items: byCat('doc') },
      ].filter((s) => s.items.length),
      updatedAt: this.updatedAt,
    };
  }

  stats() {
    const cacheKey = this.items.size + ':' + this.updatedAt;
    if (this._statsCache && this._statsCache.key === cacheKey) return this._statsCache.data;
    const perCat = {};
    for (const c of CATS) perCat[c.key] = 0;
    const perSrc = {};
    for (const it of this.items.values()) {
      perCat[it.cat] = (perCat[it.cat] || 0) + 1;
      perSrc[it.src] = (perSrc[it.src] || 0) + 1;
    }
    // 按"作品"统计每个分类，用于首页快捷入口的数字
    const perCatTitles = {};
    for (const c of CATS) perCatTitles[c.key] = 0;
    let titles = 0;
    for (const g of this.groupItems([...this.items.values()])) {
      titles++;
      perCatTitles[g.cat] = (perCatTitles[g.cat] || 0) + 1;
    }
    const data = { items: this.items.size, titles, perCat, perCatTitles, perSrc, updatedAt: this.updatedAt };
    this._statsCache = { key: cacheKey, data };
    return data;
  }

  saveSnapshot() {
    try {
      const payload = { v: SNAPSHOT_VERSION, updatedAt: this.updatedAt, items: [...this.items.values()] };
      const buf = zlib.gzipSync(Buffer.from(JSON.stringify(payload)), { level: 6 });
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = this.snapshotPath + '.tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, this.snapshotPath);
      this.dirty = false;
      return buf.length;
    } catch (e) {
      console.error('[store] 保存索引失败:', e.message);
      return 0;
    }
  }

  loadSnapshot() {
    try {
      if (!fs.existsSync(this.snapshotPath)) return 0;
      const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(this.snapshotPath)).toString('utf8'));
      if (raw.v !== SNAPSHOT_VERSION) return 0;
      let skipped = 0;
      for (const it of raw.items) {
        if (isBlocked(it.type)) {
          skipped++;
          continue; // 旧快照里的屏蔽分类，载入时直接丢掉
        }
        it.cat = classify(it.type);
        this.items.set(Store.keyOf(it.src, it.id), it);
      }
      if (skipped) console.log(`[store] 已过滤屏蔽分类 ${skipped} 条`);
      this.updatedAt = raw.updatedAt || Date.now();
      return raw.items.length - skipped;
    } catch (e) {
      console.error('[store] 载入索引失败:', e.message);
      return 0;
    }
  }
}

function pickPic(members) {
  const withPic = members.filter((m) => m.pic && /^https?:\/\//i.test(m.pic));
  if (!withPic.length) return '';
  withPic.sort((a, b) => (b.pic.includes('.webp') ? 1 : 0) - (a.pic.includes('.webp') ? 1 : 0));
  return withPic[0].pic;
}

export function publicCard(g) {
  return {
    id: g.id,
    src: g.src,
    key: g.key,
    name: g.name,
    pic: g.pic,
    remarks: g.remarks,
    year: g.year,
    area: g.area,
    type: g.type,
    cat: g.cat,
    score: g.score,
    hits: g.hits,
    time: g.time,
    epCount: g.epCount,
    blurb: g.blurb || '',
    lineCount: g.lineCount,
    sources: g.sources,
  };
}
