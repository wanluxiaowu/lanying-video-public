// 线路测速：探一条线路的「首个分片要多久才能吐出第一块数据」
// 这是最贴近"点开能不能马上播"的指标——不是 ping，也不是下载总量。
import { fetchRaw, DEFAULT_HEADERS } from './http.mjs';

const UA = DEFAULT_HEADERS['User-Agent'];

/** 相对地址解析 */
function abs(base, rel) {
  try {
    return new URL(rel, base).toString();
  } catch {
    return rel;
  }
}

/** 从 m3u8 文本里找出第一个分片地址；如果是主列表，先挑一个子列表 */
function firstSegmentOf(playlistText, playlistUrl) {
  const lines = playlistText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
  if (isMaster) {
    // 主列表：优先挑 720p 左右的子列表，避免挑到 4K 拖慢首帧
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      const attrs = lines[i];
      const uri = lines[i + 1];
      if (!uri || uri.startsWith('#')) continue;
      const bw = Number(/BANDWIDTH=(\d+)/.exec(attrs)?.[1] || 0);
      const h = Number(/RESOLUTION=\d+x(\d+)/.exec(attrs)?.[1] || 0);
      variants.push({ uri: abs(playlistUrl, uri), bw, h });
    }
    variants.sort((a, b) => {
      const scoreA = a.h === 720 ? 0 : a.h > 720 ? 1 : 2;
      const scoreB = b.h === 720 ? 0 : b.h > 720 ? 1 : 2;
      return scoreA - scoreB || a.bw - b.bw;
    });
    return { child: variants[0]?.uri || null, segment: null };
  }
  const seg = lines.find((l) => !l.startsWith('#'));
  return { child: null, segment: seg ? abs(playlistUrl, seg) : null };
}

/**
 * 测一条线路的首帧延迟（毫秒）
 * 返回 { ok, ms, via, bytes }
 */
export async function probeLine(episodeUrl, { timeout = 4000, sampleBytes = 48 * 1024 } = {}) {
  const t0 = Date.now();
  try {
    let playlistUrl = episodeUrl;
    let text = await (
      await fetchRaw(playlistUrl, { timeout, headers: { Accept: 'application/vnd.apple.mpegurl,*/*' } })
    ).text();
    if (!text.includes('#EXTM3U')) {
      // 不是 m3u8（可能是 mp4 直链）：直接测首块
      return await probeBinary(playlistUrl, t0, { timeout, sampleBytes, via: 'direct' });
    }
    let pick = firstSegmentOf(text, playlistUrl);
    if (pick.child) {
      playlistUrl = pick.child;
      text = await (await fetchRaw(playlistUrl, { timeout, headers: { Accept: 'application/vnd.apple.mpegurl,*/*' } })).text();
      pick = firstSegmentOf(text, playlistUrl);
    }
    if (!pick.segment) return { ok: false, ms: Date.now() - t0, error: '播放列表里没有分片' };
    return await probeBinary(pick.segment, t0, { timeout, sampleBytes, via: 'm3u8' });
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 60) };
  }
}

/** 取首块数据，测到"第一块字节"的时间 */
async function probeBinary(url, t0, { timeout, sampleBytes, via }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: { 'User-Agent': UA, Range: `bytes=0-${sampleBytes - 1}`, Accept: '*/*' },
    });
    if (!res.ok && res.status !== 206) return { ok: false, ms: Date.now() - t0, error: 'HTTP ' + res.status };
    let got = 0;
    const reader = res.body?.getReader();
    if (reader) {
      while (got < sampleBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value?.length || 0;
        if (Date.now() - t0 > timeout) break;
      }
      reader.cancel().catch(() => {});
    }
    const ms = Date.now() - t0;
    // 能拿到数据就算通；只有一块都没拿到才算失败
    return { ok: got > 0, ms, via, bytes: got };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 60) };
  } finally {
    clearTimeout(timer);
  }
}
