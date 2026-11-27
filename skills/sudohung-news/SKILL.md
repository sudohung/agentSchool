---
name: sudohung-news
description: 采集每日新闻资讯，生成静态 HTML 到 sudohung.github.io 的 news/<日期>/ 目录，并提交推送到 GitHub。用于每日 10:00 / 14:00 定时任务，也可手动触发生成某次资讯快照。当用户要求"采集资讯/新闻""生成资讯页面""更新 sudohung 资讯""跑一次每日资讯"时使用。
---

# 每日资讯采集（sudohung.github.io）

把多个公开新闻源采集为静态 HTML，归档到站点仓库的 `news/` 目录，并提交推送，供 GitHub Pages 展示。

## 仓库与脚本

- 仓库：`/workspace/sudohung.github.io`（分支 `main`，remote `git@github.com:sudohung/sudohung.github.io.git`）
- 采集脚本：`/workspace/sudohung.github.io/tools/collect_news.py`
- 无任何 API Key；用公开 RSS + Hacker News API。

## 一键执行（推荐）

```bash
cd /workspace/sudohung.github.io
python3 tools/collect_news.py --push
```

- 不带 `--push`：只生成页面，不提交。
- `--push`：生成后 `git add news` → commit（`feat(资讯采集)：…`）→ `git push origin HEAD`。
- 时间按 **Asia/Shanghai(UTC+8)** 计算（脚本内固定时区，不依赖系统时区）。

## 产出目录结构

```text
news/
├── index.html                 # 全部日期列表（脚本自动重建）
└── <YYYY-MM-DD>/
    ├── index.html             # 当日快照列表（脚本自动重建）
    └── <HHMM>.html            # 每次采集一份快照（10:00 → 1000.html，14:00 → 1400.html）
```

- 首页入口：`index.html` 顶部导航「资讯」→ `news/index.html`。
- 页面样式内联（Roboto + 站点同款渐变头部），无需外部依赖。

## 新闻源（在脚本 `SOURCES` 中维护）

默认：爱范儿、少数派、IT之家、量子位、Hacker News、The Verge、TechCrunch。
- RSS 源：`{"name","type":"rss","url","limit"}`
- HN：`{"name","type":"hn","limit"}`
- 单个源失败会自动跳过并打印 `warn`，不影响整体；RSS 解析对不合规 XML 有正则兜底。
- 已知不可用示例：36氪 `https://36kr.com/feed` 返回反爬 HTML；solidot/oschina 返回 403——不要加。

## 定时任务

- 计划：每天 **10:00** 与 **14:00**（Asia/Shanghai）。
- 建议用 opencode 调度的 **ai** 类型任务，prompt 为：`运行 sudo 资讯技能：cd /workspace/sudohung.github.io && python3 tools/collect_news.py --push`。
- 或 bash 类型直接执行上面的命令（需调度器容器内存在该仓库路径）。
- 创建定时任务前需先 `instance_register` 注册实例、绑定当前 `sessionId`，并让用户明确是否使用飞书通知。

## 校验

```bash
# 本地静态预览
cd /workspace/sudohung.github.io && python3 -m http.server 8133
# 访问 http://127.0.0.1:8133/news/index.html
```

或检查 `git log --oneline -3` 是否出现 `feat(资讯采集)：…` 提交。

## 注意

- Git 身份/SSH 已在本机配置，可直接 push。
- 若 `git commit` 无变更会安全跳过（"nothing to commit"）。
- 采集内容为标题+链接的索引，不下载/转载全文。
