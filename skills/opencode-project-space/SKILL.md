---
name: opencode-project-space
description: 为新项目创建独立的 opencode Docker 容器（默认 opencodespace-opencode-for-java 镜像，预装 JDK8 + Maven；前端项目可指定 opencodespace-opencode 基础镜像，内置 Node/npm）。当用户要求"接入新项目"、"为新项目创建容器/opencode 空间"、"初始化项目容器"、"项目独立环境"、"限制容器内存/CPU"时使用。自动完成：克隆代码到 /root/bizWorkspace/项目名、生成容器专用 AGENTS.md、生成 docker-compose.项目名.yml（支持 mem_limit/cpus 限额、统一 OPENCODE_PASSWORD 口令、版本化镜像 tag）、挂载 opencode 配置/技能/SSH 密钥、分配独立端口并启动 opencode serve 并校验版本与认证。
---

# Opencode Project Space

为新项目一键创建隔离的 opencode 容器环境。

## 前置信息收集

创建前需从用户处确认（未提供时询问）：

1. **项目名**（如 `xp-dragon-crm`，用于容器名/目录名/compose 文件名）
2. **Git 仓库地址**（如 `ssh://git@gitlab.xiaopeng.local:10022/dragon/xxx.git`）
3. **端口**（未指定时用 `ss -ltn` 检查 4100-4199 区间，取第一个未占用端口；现有占用参考：4096/4097）

可选参数（有默认值，通常不用问）：
- 主机工作区根目录，默认 `/root/bizWorkspace`
- compose 输出目录，默认 `/root/workspace/agentHarness/opencodeSpace`


> ⚠️ **镜像 tag 务必写具体版本，不要用 `:latest`**：本机 `opencodespace-opencode:latest` 停留在 2026-10-15 构建（opencode CLI 1.18.31），而 `:2.2.6` / `:2.3.2` 才是新版本。`latest` 不会随 Dockerfile 更新自动移动，入职新容器前先 `docker images opencodespace-opencode` 并用 `opencode --version` 校验。

## 一键创建

```bash
bash <skill目录>/scripts/provision.sh <project-name> <git-url> <port> [host-base-dir] [compose-dir] [image] [mem-limit] [cpus]
# image 默认 opencodespace-opencode-for-java:2.2.6（JDK8 + Maven），前端项目传 opencodespace-opencode:2.3.2 覆盖为基础镜像
# 限流示例：provision.sh myproj <git-url> 4104 "" "" opencodespace-opencode:2.3.2 6g 4
```

脚本自动执行：端口占用检查 → 克隆代码 → 渲染 AGENTS.md 与 compose 文件（已存在则不覆盖）→ `docker compose up -d --force-recreate` → 验证容器状态/HTTP/工具/git remote。

## 手动流程（脚本不适用时）

1. **克隆代码**：`git clone <git-url> /root/bizWorkspace/<project>`
2. **生成容器专用 AGENTS.md**：以 `assets/AGENTS.template.md` 为模板，替换占位符 `{{PROJECT_NAME}}`、`{{GIT_URL}}`、`{{PORT}}`、`{{HOST_DIR}}`，写入 `<compose目录>/<project>/AGENTS.md`。可按项目需要增删规则（如该项目的开发规范）。
3. **生成 compose 文件**：以 `assets/docker-compose.template.yml` 为模板，替换 `{{PROJECT}}`、`{{CONTAINER}}`、`{{PORT}}`、`{{HOST_DIR}}`，写入 `<compose目录>/docker-compose.<project>.yml`。
4. **启动**：`docker compose -f <compose文件> up -d`
5. **验证**：
   - `docker ps --filter name=opencode-<project>` 状态 Up
   - `curl http://127.0.0.1:<port>/` 返回 200
   - 容器内 `git`/`curl`/`python3`/`ssh` 可用、`/root/.config/opencode/AGENTS.md` 为容器专属内容
   - 容器内 `cd /root/workspace && git remote -v` 指向正确仓库

## 访问凭证约定（勿擅自更改）

- 所有 opencode 容器统一用环境变量固定口令：`OPENCODE_PASSWORD: opencode`（2.x），1.x 镜像另需 `OPENCODE_SERVER_PASSWORD: opencode`
- 客户端认证是 **HTTP Basic**，用户名固定为 `opencode`，密码即上面环境变量的值：
  `curl -u opencode:opencode http://127.0.0.1:<port>/api/config`
- 不设该变量时 serve 会每次启动随机生成密码，只打印在 `docker logs` 首屏（`server password ...`），客户端与服务端配置容易对不上，因此模板默认写死 `opencode`
- 注意区分：`~/.config/opencode/service.json` 里的 `password` 是 CLI 托管后台服务（127.0.0.1:49374）的凭证，**不是** serve 的密码

## 设计要点

- **host 网络模式**：端口即宿主机端口，无需 `-p` 映射
- **独立 AGENTS.md**：通过单文件挂载 `./<project>/AGENTS.md:/root/.config/opencode/AGENTS.md` 覆盖目录挂载中的全局文件，各容器规则互不影响
- **共享挂载**：`/root/.config/opencode`（配置+技能）、`/root/.ssh`（GitLab 认证）、`/root/.agents`、`/root/.claude`
- **代码在宿主机**：挂载方式接入，重建容器不丢代码
- **幂等**：AGENTS.md/compose 文件已存在时跳过，避免覆盖用户定制

## 资源限额参考（实测）

限额通过 compose 的 `mem_limit` / `memswap_limit` / `cpus` 设置，对应 provision.sh 的第 7、8 个参数。参考某 React 前端项目（20 万行 TS、2540 个包、1.4G node_modules、1 核实测）：

| 场景 | 峰值内存(anon) | 耗时(1核) | 建议限额 |
|---|---|---|---|
| `yarn install` | 0.76 GB | 2.5 min | 2g 就够 |
| `rsbuild dev` 首编译 | 1.9 GB | 30 s | 3g |
| `rsbuild build` | 1.73 GB | 75 s（4核 46s） | 3g |
| `webpack/craco build` | 4.23 GB | 337 s | 6g |

结论：前端项目给 `6g / cpus 4` 比较稳妥（覆盖 webpack 链路）；只用 rsbuild 可降到 `3g`。纯 Java 后端项目按 Maven 构建规模评估，一般 `4g` 起。排查真实进程内存要看 cgroup 的 `memory.stat` 里 `anon` 字段，`docker stats` 的 MEM 含可回收 page cache，会严重高估。

## 镜像（版本化）构建

不要用 `:latest`（本机 `opencodespace-opencode:latest` 停留在 1.18.31）。新版本镜像构建模板见 `Dockerfile.v2`（放 compose 目录），要点：

```bash
docker build --progress=plain --network host \
  --build-arg OPENCODE_VERSION=2.3.2 \
  -t opencodespace-opencode:2.3.2 .
```

- **必须加 `--network host`**：默认 bridge 网络解析不到内网 `npm.xiaopeng.local`，`npm i -g` 会挂很久没有输出
- Dockerfile 内先 `npm config set registry http://npm.xiaopeng.local:7001/`，再安装；镜像层里跑一次 `opencode --version` 自校验
- 镜像 ~2.9G，构建约 4 分钟（apk 约 1 分钟 + 243MB 平台二进制下载）

## 环境适配说明

脚本默认值对应作者机器（`/root/bizWorkspace`、`/root/workspace/agentHarness/opencodeSpace`、`gitlab.xiaopeng.local`、内网 npm 源）。迁移到其他环境时按需覆盖 `[host-base-dir] [compose-dir]` 参数并改 `NPM_REGISTRY`。

## 常用运维

```bash
# 修改 AGENTS.md / compose 后使其生效
docker compose -f <compose目录>/docker-compose.<project>.yml up -d --force-recreate

# 停止 / 删除容器（保留代码与配置文件）
docker compose -f <compose文件> down

# 进入容器排查
docker exec -it opencode-<project> sh
```
