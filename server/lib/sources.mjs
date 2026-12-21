// 采集源配置 + 健康状态
import fs from 'node:fs';
import path from 'node:path';

const API_RE = /^https?:\/\/[^\s]+$/i;

export class SourceRegistry {
  constructor(configPath) {
    this.configPath = configPath;
    this.site = {
      name: '澜影',
      slogan: '好片一网打尽 · 全部免费 · 无需注册',
      port: 8899,
      indexDepth: 10,
      blockedTypes: ['伦理片', '伦理', '日本伦理', '韩国伦理', '西方伦理', '港台三级', '写真热舞'],
    };
    this.sources = [];
    this.health = new Map();
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      if (raw.site) Object.assign(this.site, raw.site);
      this.sources = (raw.sources || []).filter((s) => s && s.key && s.api).map((s) => this.normalizeSource(s));
    } catch (e) {
      console.error('[sources] 读取配置失败:', e.message);
      this.sources = [];
    }
    for (const s of this.sources) this.ensureHealth(s.key);
    return this;
  }

  normalizeSource(s) {
    return {
      key: String(s.key).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'src' + Date.now(),
      name: String(s.name || s.key).trim().slice(0, 20),
      api: String(s.api).trim(),
      enabled: s.enabled !== false,
      weight: Number(s.weight) || 50,
      pool: String(s.pool || '').trim(),
    };
  }

  save() {
    const data = { site: this.site, sources: this.sources };
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify(data, null, 2), 'utf8');
  }

  /** 抓取深度设置（页面的「抓取设置」保存时调用，写入配置文件） */
  setSite(patch = {}) {
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));
    if (patch.indexDepth !== undefined && Number.isFinite(Number(patch.indexDepth))) {
      this.site.indexDepth = clamp(Number(patch.indexDepth), 1, 50);
    }
    if (patch.crawlPages !== undefined && Number.isFinite(Number(patch.crawlPages))) {
      this.site.crawlPages = clamp(Number(patch.crawlPages), 1, 10);
    }
    this.save();
    return this.site;
  }

  ensureHealth(key) {
    if (!this.health.has(key)) {
      this.health.set(key, { ok: false, ms: 0, total: 0, fails: 0, lastOk: 0, lastTry: 0, error: '等待探测' });
    }
    return this.health.get(key);
  }

  list({ enabledOnly = false } = {}) {
    return this.sources.filter((s) => (enabledOnly ? s.enabled : true));
  }

  get(key) {
    return this.sources.find((s) => s.key === key) || null;
  }

  mark(key, patch) {
    const h = this.ensureHealth(key);
    Object.assign(h, patch);
    if (patch.ok === true) {
      h.fails = 0;
      h.lastOk = Date.now();
      h.error = '';
    } else if (patch.ok === false) {
      h.fails = (h.fails || 0) + 1;
    }
    h.lastTry = Date.now();
  }

  add({ key, name, api, weight }) {
    const src = this.normalizeSource({ key, name, api, weight: weight || 50, enabled: true });
    if (!API_RE.test(src.api)) throw new Error('接口地址必须是 http(s) 链接');
    if (this.get(src.key)) throw new Error('该源标识已存在：' + src.key);
    this.sources.push(src);
    this.ensureHealth(src.key);
    this.save();
    return src;
  }

  update(key, patch) {
    const s = this.get(key);
    if (!s) throw new Error('源不存在：' + key);
    if (patch.name) s.name = String(patch.name).slice(0, 20);
    if (patch.api) {
      if (!API_RE.test(patch.api)) throw new Error('接口地址必须是 http(s) 链接');
      s.api = String(patch.api).trim();
    }
    if (patch.weight != null) s.weight = Number(patch.weight) || s.weight;
    if (patch.enabled != null) s.enabled = !!patch.enabled;
    this.save();
    return s;
  }

  remove(key) {
    const i = this.sources.findIndex((s) => s.key === key);
    if (i < 0) throw new Error('源不存在：' + key);
    const [s] = this.sources.splice(i, 1);
    this.health.delete(key);
    this.save();
    return s;
  }

  publicInfo() {
    return this.sources.map((s) => {
      const h = this.ensureHealth(s.key);
      return {
        key: s.key,
        name: s.name,
        api: s.api,
        enabled: s.enabled,
        weight: s.weight,
        pool: s.pool,
        online: !!h.ok,
        ms: h.ms || 0,
        remoteTotal: h.total || 0,
        fails: h.fails || 0,
        lastOk: h.lastOk || 0,
        error: h.error || '',
      };
    });
  }
}
