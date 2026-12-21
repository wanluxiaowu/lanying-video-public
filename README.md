# 澜影 · 影视聚合站框架

一套**零第三方依赖**的影视聚合站点框架：Node.js 原生后端 + 原生 JavaScript 前端，不装任何 npm 包，`node server/index.mjs` 直接跑。

设计目标是「多源聚合成一个库」：把多个标准采集接口（苹果CMS / 海洋CMS V10 的 `api.php/provide/vod/`）拉成本地索引，同一部片子自动合并成多条播放线路，换线路即换 CDN。

> ⚠️ **本项目只是程序框架，不包含任何采集源、不存储任何视频文件。** 需要你自己准备数据源（见 [配置](#配置)），并自行遵守所在地法律与版权要求。

---

## 特性

| 模块 | 说明 |
| --- | --- |
| 多源索引 | 后台并发抓取，元数据存本地快照（gzip），重启秒开；只存元信息，剧集按 id 实时取 |
| 跨源合并 | 按归一化标题把不同源的同一部片合并，详情页列出全部线路 |
| 分层加载 | 详情页先出前 4 条线路（约 0.7s），其余后台补齐、前端自动追加 |
| 线路测速 | 后台并发测各线路首帧延迟（m3u8 → 子列表 → 首分片），最快的打 ⚡ 标记，「立即播放」自动指向它 |
| 卡住自动换线 | 10 秒没真正播起来，自动切下一条并提示 |
| HLS 播放 | 直连 m3u8；失败自动降级走本地代理（`/api/hls` + `/api/seg`）绕开 Referer/CORS |
| 账号体系 | scrypt 加盐哈希 + HMAC 签名会话；每人的观看记录/收藏独立存服务端，跨设备同步 |
| 游客码 | 可选的弱口令访客通道，记录只留在本机 |
| 权限 | 片源管理 / 账号管理仅管理员可用（服务端 403 校验），游客与普通成员看不到入口 |
| 一键下载 | 边拉分片边用 ffmpeg 转封装成 MP4（`-c copy`，不重编码） |
| 性能 | 首屏传输 216KB → **58KB**（hls.js 按需加载 + JSON gzip + 手机端关闭重特效） |

## 架构

```
浏览器 ──①页面/接口──> 本服务（Node，索引 + 元数据 + 代理）
   │                        │
   │                        ├─② 按 id 取剧集 ──> 采集接口（你自备）
   │                        │
   └──③ 播放直连 m3u8/分片 ───────────────────> 片源 CDN
```

- **①** 页面和 JSON 只有几十 KB，走你的服务器；
- **②** 索引只存元数据，剧集点进详情才按 id 实时取；
- **③** 视频直连 CDN，**不消耗服务器带宽**；只有直连失败时才走代理中转。

前台（用户正在等的请求）与后台（抓取）使用**两条独立并发池**，用户不会排在爬虫后面；连续失败的源会被前台跳过 10 分钟。

## 目录

```
server/
  index.mjs            HTTP 服务、路由、静态资源、各类代理、鉴权
  share.mjs            临时公网隧道（Cloudflare）演示
  lib/
    http.mjs           带超时/重试/并发池的取数封装
    auth.mjs           会话 + 游客码（HMAC Cookie、限频、自动续期）
    users.mjs          账号存储（scrypt 加盐，每人独立数据文件）
    taxonomy.mjs       源站分类 → 统一分类 + 屏蔽名单
    normalize.mjs      字段清洗、剧集串解析、标题归一（跨源合并的关键）
    sources.mjs        源配置读写 + 健康状态
    store.mjs          内存索引、查询、快照读写
    indexer.mjs        抓取队列、剧集实时拉取、分层详情、线路测速
    probe.mjs          线路首帧延迟探测
public/
  index.html
  assets/  css/app.css · js/app.js · vendor/hls.min.js · img/logo.svg
deploy/
  deploy.sh            Linux 一键部署（Node + ffmpeg + systemd + 防火墙）
  haishi.service       systemd 单元
  Caddyfile            HTTPS 反代示例（流式接口不缓冲）
  nginx.conf           Nginx 反代示例
config/
  sources.example.json 配置模板（复制成 sources.json 再改）
```

规模参考：后端约 2600 行 JS，前端 `app.js` 约 1950 行、`app.css` 约 850 行，**零运行时依赖**。

## 快速开始

```bash
# 1. 需要 Node.js 18+
node -v

# 2. 准备配置（必须自己填采集接口）
cp config/sources.example.json config/sources.json
#   编辑 config/sources.json：把 api 换成你的采集接口地址

# 3. 启动
node server/index.mjs
```

打开 <http://127.0.0.1:8899>。首次启动会在后台建索引，几十秒后首页出现内容。

- 换端口：`PORT=9000 node server/index.mjs`
- 只监听本机（默认）：`HOST=127.0.0.1`；让局域网能访问：`HOST=0.0.0.0`

## 配置

`config/sources.json`：

```json
{
  "site": {
    "name": "站点名",
    "slogan": "副标题",
    "port": 8899,
    "accessKey": "",
    "indexDepth": 3,
    "crawlPages": 2,
    "blockedTypes": []
  },
  "sources": [
    { "key": "demo", "name": "示例资源", "api": "https://your-api.example.com/api.php/provide/vod/",
      "enabled": true, "weight": 100, "pool": "demo" }
  ]
}
```

| 字段 | 作用 |
| --- | --- |
| `site.name` / `slogan` | 站点名与副标题，logo、标题、页脚跟着变 |
| `site.accessKey` | 游客码；留空即关闭访客通道 |
| `site.indexDepth` | 每个源抓多少「最新页」，越大索引越厚、首轮越久 |
| `site.crawlPages` | 后台分类队列每轮每个分类抓多少页（默认 2）；这两个值也可以在网站「片源管理 → 抓取设置」里直接改 |
| `site.blockedTypes` | 按**源站分类名**屏蔽，命中不入索引 |
| `sources[].weight` | 越大越优先（海报/信息/线路排序） |
| `sources[].pool` | 内容池标记：同一片库的镜像搜索时按池去重 |

## 部署

### 一键脚本（Debian / Ubuntu）

```bash
mkdir -p /opt/haishi-video && tar -xzf 你的包.tar.gz -C /opt/haishi-video
cd /opt/haishi-video && sudo bash deploy/deploy.sh
```

脚本会：装 Node 20（NodeSource）→ 装 ffmpeg → 建服务用户 → 就地部署 → 装 systemd 并开机自启 → 放行 ufw → 打印访问地址。

### Docker

```bash
docker compose up -d --build
```

基于 `node:22-alpine`，内置 healthcheck（`/api/healthz`），`data/`、`config/` 挂到宿主机。

### HTTPS（建议）

手机走 `http://IP:8899` 这种「明文 + 非标准端口」很容易被运营商 QoS 或浏览器拦截，表现为"时好时坏、有时候打不开"。换成 **443 + HTTPS** 基本消失。

```bash
# 安全组/防火墙先放行 80 和 443（80 用于证书签发）
apt-get install -y caddy
cat > /etc/caddy/Caddyfile <<'EOF'
your-domain.example.com {
    encode gzip
    @stream path /api/hls* /api/seg* /api/dl*
    reverse_proxy @stream 127.0.0.1:8899 {
        flush_interval -1
    }
    reverse_proxy 127.0.0.1:8899
}
EOF
systemctl reload caddy
```

> 没有域名也可以用 `<IP用横杠>.sslip.io` 这类泛解析服务，Caddy 能直接签证书。
> 反代要点：`/api/hls`、`/api/seg`、`/api/dl` **必须关闭缓冲**，否则视频会卡成幻灯片。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/healthz` | 健康检查（免鉴权） |
| GET | `/api/bootstrap` | 站点信息、分类、源状态、当前用户 |
| GET | `/api/home` | 首页数据 |
| GET | `/api/list?cat=&page=&type=&area=&year=&sort=` | 分类列表 + 筛选项统计 |
| GET | `/api/search?wd=` | 聚合搜索 |
| GET | `/api/detail?src=&id=&full=1` | 详情（默认分层返回前几条线路） |
| GET | `/api/detail/lines?src=&id=` | 补齐剩余线路 |
| GET | `/api/probe?src=&id=` | 线路测速，返回排序结果与 fastest |
| GET | `/api/playurl?src=&id=&line=&ep=` | 单集播放地址 |
| GET/POST | `/api/me` · `/api/me/data` | 当前账号资料 / 保存记录收藏 |
| POST | `/api/setup` · `/api/login` · `/api/guest` | 建管理员 / 登录 / 游客码 |
| GET/POST | `/api/users` · `/api/sources` | 管理账号 / 管理源 |
| GET | `/api/dl?src=&id=&line=&ep=&fmt=mp4\|ts` | 下载（ffmpeg 转封装） |
| GET | `/api/img?u=` · `/api/hls?u=` · `/api/seg?u=` | 海报 / 播放列表 / 分片代理 |

## 性能记录

| 项 | 优化前 | 优化后 |
| --- | --- | --- |
| 首屏传输 | 216 KB | **57.8 KB** |
| `hls.min.js` | 每页加载 122 KB(gzip) | 只在播放页按需加载 |
| `/api/home` | 56.5 KB 明文 | 20 KB gzip |
| 手机渲染 | 毛玻璃 + 极光动画 | 关闭（低端机掉帧主因） |

## 常见问题

**首页一直转圈** — 看 `journalctl -u haishi -f`，多为采集接口不通；到 `/sources` 页看每个源的状态。

**某些源显示异常** — 采集接口可能对搜索参数有 Cloudflare 拦截，或临时关停；站点会自动跳过不支持搜索的源。

**详情页慢** — 已做分层加载（先 4 条线路）；仍慢说明所有源都在超时。

**播放黑屏** — 换线路，或点「重新加载」走本地代理。

**手机"有时候打不开"** — 见上面 [HTTPS](#https建议) 一节。

## 免责声明

本项目**仅用于技术研究**（Node.js 无框架后端、原生前端工程化、HLS 播放链路、多源数据归一化等练习）：

- 程序本身**不存储、不上传、不转码**任何视频文件，也不内置任何采集源；
- 所有播放地址由使用者自行配置的第三方接口实时返回，版权归各出品方与权利人所有；
- 使用者需自行确认所在地区的法律与版权要求，并承担全部责任；
- 权利人如认为内容侵权，请直接联系数据接口提供方；本项目不参与内容分发。

**请勿用于任何商业或公开传播用途。**

## License

[MIT](LICENSE)
