# Docker 部署

在项目根目录执行：

```bash
docker compose -f docker/docker-compose.yml up -d --build
```

默认会把宿主机 `3000` 端口映射到容器的 `3000` 端口，打开：

```text
http://localhost:3000
```

如果要修改宿主机端口：

```bash
APP_PORT=8080 docker compose -f docker/docker-compose.yml up -d --build
```

常用命令：

```bash
docker compose -f docker/docker-compose.yml logs -f
docker compose -f docker/docker-compose.yml down
```

反向代理到域名时，把 Nginx / Caddy 转发到宿主机端口即可。WebSocket 需要保留 `Upgrade` / `Connection` 头。
