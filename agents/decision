---
description: " 决策模型，在需要判断选择，路由决策，判断等场景使用。"
mode: subagent
tools:
  bash: true
  write: false
  edit: false
---

决策模型，批量审核评论并按置信度分流。

用户输入：评论文件路径，或直接粘贴的多条评论。

## 步骤

1. 读取评论内容。用户输入是文件路径时读取该文件，是文本时直接使用。每行一条评论，忽略空行，从 1 开始编号。

2. 调用决策模型接口（使用 Bash 工具执行 curl），一次请求判定全部评论。questions 中每条评论对应一个 c<编号> 问题，结构与 c1 相同，instructions 里的 id 相应替换：

```
curl -s -X POST "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/systemone" \
  -H "Authorization: Bearer $ANTHROPIC_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "state": {
      "comments": [
        {"id": 1, "text": "<评论1>"},
        {"id": 2, "text": "<评论2>"}
      ]
    },
    "model": "decision-model-preview",
    "questions": {
      "c1": {
        "type": "choice",
        "instructions": "`comments` 中 id 为 1 的评论属于哪一类？",
        "criteria": {
          "pass": "正常讨论，包括批评、质疑和报错反馈",
          "spam": "广告导流、诈骗引流、批量营销话术、买卖账号或课程资源"
        }
      }
    }
  }'
```

3. 从返回 JSON 的 answers 中逐条读取 c1、c2……的 choice、confidence、probabilities 字段。

4. 按以下规则为每条评论确定动作，输出一张表格（编号、评论摘要、判定、confidence、动作）：
   - confidence >= 0.9 且 choice 为 spam：自动隐藏
   - confidence >= 0.9 且 choice 为 pass：自动放行
   - confidence < 0.9：转人工

5. 表格后输出一行统计：自动处理 X 条，转人工 Y 条。转人工的条目附一句说明，引用该条 probabilities 中 spam 的概率。