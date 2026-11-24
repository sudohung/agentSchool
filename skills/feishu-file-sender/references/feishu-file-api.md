# 飞书文件发送接口备忘

以下形状为本机实测总结，改参数时保持字段名不变。

## 1. tenant_access_token

`POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal`

```json
{ "app_id": "<FEISHU_APP_ID>", "app_secret": "<FEISHU_APP_SECRET>" }
```

成功：`code: 0`，`tenant_access_token`、`expire`（约 7200 秒）。每次现取即可，不要把 token 写进日志或工作区。

## 2. 上传文件

`POST https://open.feishu.cn/open-apis/im/v1/files`（`multipart/form-data`）
头：`Authorization: Bearer <tenant_access_token>`

| 字段 | 值 |
| --- | --- |
| `file_type` | `opus` \| `mp4` \| `pdf` \| `doc` \| `xls` \| `ppt` \| `stream`（必填） |
| `file_name` | 文件展示名，推荐 `basename`，中文可直接传 |
| `duration` | 仅 `opus` 需要，音频时长（毫秒） |
| `file` | `@<本地文件路径>` |

限制：单文件 ≤ 30 MB。

成功：`code: 0`，`data.file_key`（形如 `file_v3_xxxx`）。

## 3. 发送文件消息

`POST https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=<open_id|chat_id|email|union_id>`

```json
{
  "receive_id": "ou_xxx 或 oc_xxx",
  "msg_type": "file",
  "content": "{\"file_key\":\"file_v3_xxxx\"}"
}
```

注意 `content` 是**字符串化的 JSON**，不是嵌套对象——最常见的踩坑点。

成功：`code: 0`，`data.message_id`（`om_...`）、`data.chat_id`（`oc_...`）。
给单人发时 `receive_id_type=open_id`，返回的 `chat_id` 是与该用户的单聊会话，可复用。

## 4. 查群列表（找 chat_id）

`GET https://open.feishu.cn/open-apis/im/v1/chats?page_size=50`，头带 `Authorization: Bearer <token>`。

`data.items[]` 取 `chat_id`、`name`、`chat_mode`、`owner_id`。只有机器人已加入的群才会出现。

## 5. 常见错误码

| code | 含义 | 处理 |
| --- | --- | --- |
| 99991663 / 99991661 | token 无效或过期 | 重新取 token |
| 230001 / 230002 | 接收人不存在 / 机器人不在会话 | 核对 ID，或把机器人拉进群 |
| 234001 / 234002 | 文件上传参数错误 | 检查 `file_type`、文件名编码 |
| 230020 | 触发频率限制 | 退避后重试 |
| 234003 | 文件大小超限 | 压缩或拆分到 30MB 以下 |
