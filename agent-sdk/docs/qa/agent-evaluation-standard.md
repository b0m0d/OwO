# OwO Agent 固定评测标准

2026-11-25 · WorkBuddy Bench Code + Office v1.0

## 题库

| 子集 | 固定题数 | 评分 |
| --- | ---: | --- |
| Code | 80 | 在仓库初始状态上完成代码变更，使用上游测试验收。 |
| Office | 50 | 按原题要求交付文件，使用上游规则和模型评分检查产物及跨文件一致性。 |

运行器检出于 `D:\OwO\repos\workbuddy-bench`。两个子集位于其 `datasets` 目录，原始压缩包存放在 `datasets/archives`。[冻结清单](../../evals/workbuddy-v1/freeze.json) 记录官方运行器提交、数据发布提交、压缩包与解压目录哈希，以及 130 个题目 ID。所有题目和评分器采用上游发布内容。

## 运行口径

- 正式评测每题执行一次。OwO 版本对比使用相同冻结清单、模型、权限和执行环境。
- 默认模型为 Magpie 的 `tokenfutureowo/cn:deepseek-v4.1-flash`。整轮预算目标为 10,000,000 Token，计入 Agent 和评分模型的输入与输出用量。
- 保留每题的上游得分、耗时、Token、状态和可核验产物。汇总列出 Code 与 Office 分项成绩、完成数及待执行数。重跑记录注明批次与原因。
- 使用 Docker 内的独立任务工作区。OwO 执行侧只接收任务与初始工作区，评分侧持有参考答案和验证器。报告注明被测 OwO 版本、运行配置及实际预算执行情况。

## 预检

从 OwO 主仓库根目录运行下列命令（Python 3.12 或更新版本）。

```powershell
python .\agent-sdk\scripts\validate_workbuddy_bench.py
```

预检核对官方运行器提交、解压目录哈希和固定题目列表。正式执行需要 Docker、OwO CLI 的 Harbor 适配器和可从容器访问的 Magpie 接入。首轮分数在集成完成并实跑后建立。

SDK 的 `evals/v1`、`evals/v2` 和 `evals/v3-product/suite.json` 是编译和开发回归测试依赖。旧正式评测的历史报告仍按原版本解读。

[官方评测框架](https://github.com/Tencent/workbuddy-bench) · [官方发布数据](https://huggingface.co/datasets/tencent/workbuddy-bench)
