// 采集数据归一化：字段清洗、剧集解析、标题归一（用于跨站合并线路）
import { classify, isBlocked } from './taxonomy.mjs';

const HTML_TAG = /<[^>]+>/g;
const PLAYABLE = /\.m3u8(\?|$)/i;

export function stripHtml(s) {
  if (!s) return '';
  return String(s)
    .replace(HTML_TAG, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function normName(name) {
  if (!name) return '';
  return String(name)
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[\s\u3000]/g, '')
    .replace(/[《》【】\[\]()（）「」『』〈〉:：·・、,，.。!！?？'"“”‘’`~\-_—–\/\\|+*^&%$#@]/g, '')
    .replace(/^(4k|hd|蓝光|高清|超清)+/, '')
    .slice(0, 80);
}

function toNum(v, d = 0) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
}

export function toEpoch(v) {
  if (!v) return 0;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  const t = Date.parse(s.replace(/-/g, '/'));
  return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
}

/** 拆分一集：`第1集$http://...m3u8` */
function splitEpisode(part) {
  const p = part.trim();
  if (!p) return null;
  const at = p.lastIndexOf('$');
  if (at <= 0) return null;
  const name = p.slice(0, at).trim() || '正片';
  const url = p.slice(at + 1).trim();
  if (!/^https?:\/\//i.test(url)) return null;
  if (!PLAYABLE.test(url)) return null;
  return { name, url };
}

/** 解析播放串：返回 [{line, epCount, episodes?}]，episodes 仅在 withEpisodes 时生成 */
export function parseLines(playFrom, playUrl, { withEpisodes = true } = {}) {
  const froms = String(playFrom || '').split('$$$');
  const groups = String(playUrl || '').split('$$$');
  const lines = [];
  groups.forEach((seg, i) => {
    if (!seg) return;
    const parts = seg.split('#');
    if (withEpisodes) {
      const episodes = [];
      for (const part of parts) {
        const ep = splitEpisode(part);
        if (ep) episodes.push(ep);
      }
      if (!episodes.length) return;
      lines.push({ line: (froms[i] || '').trim() || '线路' + (i + 1), epCount: episodes.length, episodes });
    } else {
      let n = 0;
      for (const part of parts) if (splitEpisode(part)) n++;
      if (!n) return;
      lines.push({ line: (froms[i] || '').trim() || '线路' + (i + 1), epCount: n });
    }
  });
  return lines;
}

/** 列表采集：只保留元数据（剧集数据详情页再按 id 取，省内存） */
export function toItem(src, raw) {
  if (!raw || !raw.vod_id || !raw.vod_name) return null;
  const typeName = stripHtml(raw.type_name) || '其他';
  if (isBlocked(typeName)) return null; // 屏蔽分类：不入索引
  const lines = parseLines(raw.vod_play_from, raw.vod_play_url, { withEpisodes: false });
  if (!lines.length) return null;
  const name = stripHtml(raw.vod_name);
  return {
    src,
    id: String(raw.vod_id),
    name,
    norm: normName(name),
    sub: stripHtml(raw.vod_sub).slice(0, 80),
    pic: String(raw.vod_pic || '').trim(),
    type: typeName,
    cat: classify(typeName),
    year: String(raw.vod_year || '').trim(),
    area: stripHtml(raw.vod_area).slice(0, 24),
    lang: stripHtml(raw.vod_lang).slice(0, 16),
    actor: stripHtml(raw.vod_actor).slice(0, 160),
    director: stripHtml(raw.vod_director).slice(0, 80),
    remarks: stripHtml(raw.vod_remarks).slice(0, 40),
    score: toNum(raw.vod_score, 0),
    hits: toNum(raw.vod_hits, 0),
    time: toEpoch(raw.vod_time_add || raw.vod_time),
    content: stripHtml(raw.vod_content || raw.vod_blurb).slice(0, 600),
    lineCount: lines.length,
    epCount: Math.max(...lines.map((l) => l.epCount)),
    lineNames: lines.map((l) => l.line).slice(0, 6),
  };
}
