// 通用 HTTP 取数：超时、重试、并发限流
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export const DEFAULT_HEADERS = {
  'User-Agent': UA,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

export async function fetchRaw(url, { timeout = 12000, headers = {}, method = 'GET' } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    return await fetch(url, { method, signal: ctl.signal, headers: { ...DEFAULT_HEADERS, ...headers } });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchText(url, { timeout = 12000, headers = {}, retries = 1 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetchRaw(url, { timeout, headers });
      const text = await res.text();
      if (res.status !== 200) {
        const err = new Error('HTTP ' + res.status);
        err.status = res.status;
        err.body = text.slice(0, 200);
        throw err;
      }
      return text;
    } catch (e) {
      lastErr = e;
      if (e.status === 403 || e.status === 404) break; // 不值得重试
      if (i < retries) await sleep(400 + Math.random() * 400);
    }
  }
  throw lastErr;
}

export async function fetchJson(url, opts = {}) {
  const text = await fetchText(url, opts);
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('返回非 JSON：' + text.slice(0, 60).replace(/\s+/g, ' '));
    err.notJson = true;
    throw err;
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 简单并发池：最多 max 个任务同时执行 */
export function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

/** 带并发限制的 map，单项失败返回 fallback */
export async function mapLimit(items, max, fn) {
  const limit = createLimiter(max);
  return Promise.all(items.map((it, i) => limit(() => fn(it, i)).catch(() => null)));
}

/** 逐页并发、失败不中断 */
export async function settle(promises) {
  return Promise.all(promises.map((p) => p.catch((e) => ({ __error: e }))));
}
