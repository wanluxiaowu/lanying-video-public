// 异地共享：本机起服务 + Cloudflare 隧道，把「带口令的链接」直接打印出来
// 用法：node server/share.mjs      （或双击 异地共享.cmd）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CF = path.join(ROOT, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'sources.json'), 'utf8'));
const PORT = Number(process.env.PORT || cfg.site?.port || 8899);
const KEY = String(cfg.site?.accessKey || '').trim();
const LOCAL = '127.0.0.1';

if (!fs.existsSync(CF)) {
  console.error('\n[错误] 找不到 bin\\cloudflared.exe');
  console.error('下载地址： https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe');
  console.error('下载后放到 ' + path.join(ROOT, 'bin', 'cloudflared.exe') + ' 即可。\n');
  process.exit(1);
}

const line = (s = '') => console.log(s);
let server, tunnel;
let tunnelUrl = '';

function shutdown() {
  try { tunnel?.kill(); } catch {}
  try { server?.kill(); } catch {}
  console.log('\n[exit] 隧道与服务已关闭。');
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

line('============================================');
line('  ' + (cfg.site?.name || '澜影') + ' · 异地家人共享');
line('============================================');
line('  1/2 启动本地服务 …');

server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
  cwd: ROOT,
  env: { ...process.env, HOST: LOCAL, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => process.stdout.write('  [服务] ' + String(d).replace(/^/gm, '').trimEnd() + '\n'));
server.stderr.on('data', (d) => process.stderr.write('  [服务] ' + String(d).trimEnd() + '\n'));
server.on('exit', (code) => {
  if (code && code !== 0) {
    console.error('[错误] 本地服务退出，code=' + code + '（端口被占用？改 config 里的 port）');
    shutdown();
  }
});

// 等本地服务就绪再开隧道
async function waitReady(times = 40) {
  for (let i = 0; i < times; i++) {
    try {
      const r = await fetch(`http://${LOCAL}:${PORT}/api/bootstrap`, { signal: AbortSignal.timeout(2000) });
      if (r.ok || r.status === 401) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

const ready = await waitReady();
if (!ready) {
  console.error('[错误] 本地服务没起来，先单独运行 node server\\index.mjs 看看报错。');
  shutdown();
}

line('');
line('  2/2 建立 Cloudflare 隧道（首次 10~30 秒）…');

tunnel = spawn(CF, ['tunnel', '--no-autoupdate', '--url', `http://${LOCAL}:${PORT}`], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
});

const onChunk = (buf) => {
  const text = String(buf);
  const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
  if (m && !tunnelUrl) {
    tunnelUrl = m[0];
    printShare();
  }
  if (/ERR|failed|error/i.test(text) && !tunnelUrl) process.stderr.write('  [tunnel] ' + text.trimEnd() + '\n');
};
tunnel.stdout.on('data', onChunk);
tunnel.stderr.on('data', onChunk);

function printShare() {
  const link = KEY ? `${tunnelUrl}/?k=${encodeURIComponent(KEY)}` : tunnelUrl;
  line('');
  line('────────────────────────────────────────────');
  line('  把这个链接发给家里人（微信/短信都行）：');
  line('');
  line('      ' + link);
  line('');
  if (KEY) {
    line('  需要口令时输入： ' + KEY + '   （一台设备输一次，30 天免输）');
  } else {
    line('  ⚠ 现在没设访问口令，拿到链接的人都能看。');
    line('    建议到「片源管理 → 家庭访问口令」里设一个。');
  }
  line('');
  line('  说明：视频本身直连片源 CDN，不走这条隧道，');
  line('        所以免费隧道的带宽也够用；这条链接只在');
  line('        本窗口打开时有效，关掉就断。');
  line('────────────────────────────────────────────');
  line('');
}

// 兜底：60 秒还没拿到 URL 就提示
setTimeout(() => {
  if (!tunnelUrl) {
    line('');
    line('[提示] 隧道还没连上。若网络到 Cloudflare 不稳，可换用 Tailscale（见 README）。');
  }
}, 60000);

tunnel.on('exit', (code) => {
  console.error('[tunnel] 已退出，code=' + code);
  shutdown();
});
