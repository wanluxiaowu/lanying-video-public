# 海视影院 · 容器镜像（放到任何 VPS / NAS 上都能跑）
FROM node:22-alpine

# ffmpeg：下载时把 HLS 转封装成 MP4（-c copy，不吃 CPU）
RUN apk add --no-cache ffmpeg

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8899 \
    TZ=Asia/Shanghai

# 只用内置模块，没有 npm 依赖，不跑 install
COPY package.json ./
COPY server ./server
COPY public ./public
COPY config ./config

RUN mkdir -p /app/data && chown -R node:node /app

# 用 root 跑容器内进程：这样绑定挂载的 ./data ./config
# 不会因为宿主机目录属主不同而写不进去（systemd 部署方式仍是非特权用户）
EXPOSE 8899
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8899/api/healthz || exit 1

CMD ["node", "server/index.mjs"]
