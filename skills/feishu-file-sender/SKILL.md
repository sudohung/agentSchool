---
name: feishu-file-sender
description: 把本地文件通过飞书 API 发送给指定用户或群（先 im/v1/files 上传，再发 msg_type=file 消息）。当用户说"把这个文件发飞书/发我/发到群里""传个 pdf/zip/表格到飞书"时使用。图片预览请用 feishu-image-send。
metadata:
  opencode/autoinvoke: true
---

# 飞书文件发送

把"校验文件 → 上传到飞书 → 发送文件消息"串成一次可复现的流程。
优先用 `scripts/send-file.sh`，它已处理文件名引号、token 不回显、错误码透传。

## 前置条件

| 用途 | 位置 / 变量 |
| --- | --- |
| 飞书应用鉴权 | `/root/.config/agentConfig/feishu.env` 里的 `FEISHU_APP_ID`、`FEISHU_APP_SECRET` |

该文件**只读**，不要写入；任何输出里都不要回显 token / secret。
默认接收人是 `FEISHU_DEFAULT_RECEIVER`（应用所属用户，open_id），可用 `--to` 覆盖。

## 快速用法

```bash
SEND=/root/.config/opencode/skills/feishu-file-sender/scripts/send-file.sh

# 发给默认接收人（应用所属用户）
"$SEND" /workspace/report.pdf

# 一次发多个文件
"$SEND" /workspace/a.zip /workspace/b.xlsx

# 发到群（chat_id 形如 oc_xxx）
"$SEND" --to oc_xxxxxxxx --to-type chat_id /workspace/report.pdf

# 发给某个用户（open_id 形如 ou_xxx）
"$SEND" --to ou_xxxxxxxx --to-type open_id /workspace/report.pdf

# 先看会怎么发，不发起任何网络请求
"$SEND" --dry-run /workspace/report.pdf
```

成功时逐个文件输出 `已发送 file=... message_id=om_... chat_id=oc_...`。

## 参数

| 参数 | 说明 |
| --- | --- |
| `<文件>...` / `--file PATH` | 要发送的文件，可多个；路径含空格时加引号 |
| `--to ID` | 接收人 `open_id` / 群 `chat_id` / 其他类型 ID，默认 `FEISHU_DEFAULT_RECEIVER` |
| `--to-type TYPE` | `open_id`（默认）\| `chat_id` \| `email` \| `union_id` |
| `--file-type TYPE` | 强制上传的 `file_type`，一般不用传（脚本按扩展名推断） |
| `--dry-run` | 只校验并打印计划，不取 token、不上传、不发送 |
| `-h, --help` | 帮助 |

## file_type 推断规则

飞书 `im/v1/files` 的 `file_type` 只接受：`opus` `mp4` `pdf` `doc` `xls` `ppt` `stream`。

| 扩展名 | file_type |
| --- | --- |
| `.pdf` | `pdf` |
| `.doc` `.docx` | `doc` |
| `.xls` `.xlsx` `.csv` | `xls` |
| `.ppt` `.pptx` | `ppt` |
| `.mp4` | `mp4` |
| `.opus` `.ogg` | `opus` |
| 其他（`.zip` `.txt` `.md` `.json` 等） | `stream` |

不确定时用 `stream`：任意文件都能作为普通文件发送，客户端显示为文件附件。

## 限制

- 单文件 ≤ **30 MB**（`im/v1/files` 上限），超限脚本直接报错，不发起上传。
- 机器人必须已加入目标群；单聊则需在应用可用范围内。
- 文件类型收件人能否下载，取决于飞书客户端是否支持该格式（`stream` 一律按附件下载）。

## 校验（不可跳过）

1. 发送前确认文件存在、非空、≤30MB（脚本已做）。
2. 飞书上传和发送都要求 `code: 0`；非 0 时把 `code` / `msg` 原样报给用户，不谎报成功。
3. 发送成功后回报 `message_id` 和 `chat_id`，方便用户追溯。

## 失败处理

| 现象 | 处理 |
| --- | --- |
| `code` 230001 / 230002 | 接收人不存在或机器人不在会话：核对 `open_id`，或先把机器人拉进群 |
| `code` 99991663 / 99991661 | token 无效或过期：重跑脚本（脚本每次现取 token） |
| `code` 234001 / 234002 | 上传参数错误：检查 `file_type`、文件名是否为 UTF-8 |
| `code` 230020 | 触发频率限制：退避后再发 |
| 上传 HTTP 413 / 返回大小错误 | 文件超过 30MB，压缩或拆分后重发 |
| 不知道发给谁 | 用 `--to` 指定 `open_id` / `chat_id`；群列表获取方式见 `references/feishu-file-api.md` |

## 细节与坑

- 发消息时 `content` 必须是**字符串化的 JSON**：`"{\"file_key\":\"file_v3_...\"}"`，不是嵌套对象。
- `file_name` 用文件 basename；中文名可直接传，不要做 URL 编码。
- 只发图片预览请改用 `feishu-image-send`（`msg_type=image`），本 skill 发的是文件附件。
- 接口字段、返回结构与错误码见 `references/feishu-file-api.md`。

本机环境只有 busybox `sh`（没有 bash），脚本按 POSIX sh 编写。
