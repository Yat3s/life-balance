# 停车预测与小地库（B3 / B5）上线说明

## 变更概述

本次新增独立云函数 `cloudfunctions/parkingFunctions/`，完全基于微信云开发（CloudBase）自有资源实现：

1. **小地库实时展示**：解析上游公开接口返回的 B3（`areaCode: 4 | 18`，20 车位）与 B5（`areaCode: 6 | 19`，20 车位），在首页 `commuteV2` 卡片中新增紧凑状态条展示，并对旧本地缓存缺字段做容错兼容。
2. **B25 动态停满预测（`uncensored_shift_ewm_v1`）**：将去删失加权分位数 + 正向单边实测速率混合的动态预测算法移植为纯 Node.js（零额外 npm 依赖），每日 06:30 预训练并缓存模板，工作日 07:00–12:30 每分钟采集并实时输出停满概率、预计停满时间、剩余分钟数及 P20–P80 区间。
3. **服务端共享缓存与维护窗容错**：前端 `commuteV2` 切换为调用 `parkingFunctions`（`getParkingStatus`），早高峰命中 60 秒共享缓存，非高峰按需回源并做同实例并发合并与失败降级，同时保留 `23:50–00:20` 维护窗非零缓存策略。旧 `dashboardFunctions` 保持不变以兼容已发布版本。

所有云函数工具模块（`parking-time.js`、`parking-upstream.js`、`parking-predictor.js`、`parking-service.js`）均置于 `cloudfunctions/parkingFunctions/` 根目录，兼容 Nodejs 16.13 及 Windows 上传。

## 云数据库集合准备（首次部署）

在微信云开发控制台（环境 `life-6go5gey72a61a773`）新建以下 2 个集合，权限设为**仅管理员/云函数可读写**：

1. **`parking-curves`**：按天存储 B25 工作日 07:00–12:30 分钟曲线（`_id` 为 `YYYY-MM-DD`，`slots` 为 `0..330` 分钟槽位，`samples` 以 Unix 毫秒时间戳为键保存原始采样）。仅含 `slots` 的旧数据仍可训练模板，但不会用于回放评分或区间校准。模板训练使用最近 90 天，因果回测保留 135 天用于预热。建议为 `date` 字段建立升序索引。
2. **`parking-state`**：仅包含固定 `_id` 文档（`live_snapshot`、`model_b25`、`backtest_b25`）。

## 历史曲线冷启动导入（方案 B：上线即出完整预测）

为避免上线前 5–15 个工作日处于冷启动期，可在部署后一次性导入近 90 天按天聚合的 `parking-curves` JSONL 种子文件：

1. 打开微信云开发控制台 → 数据库 → `parking-curves` → **导入** → 选择 JSON Lines（`.jsonl`）种子文件，冲突处理选 `upsert`。
2. 导入完成后，在云函数控制台对 `parkingFunctions` 执行一次手动测试调用：
   ```json
   { "action": "trainModel" }
   ```
   确认返回 `"trained": true` 且 `totalWorkdays >= 5`，`parking-state/model_b25` 已生成。
3. 可选：手动触发一次因果回测校验精度：
   ```json
   { "action": "runBacktest" }
   ```

> 导入完成后，运行期完全依赖 `parkingFunctions` 定时触发器自采集与自重训，无任何外部服务器依赖。

## 部署与触发器检查清单

1. 上传并部署 `cloudfunctions/parkingFunctions`（云端安装 `wx-server-sdk`，超时建议 `15s`–`20s`，内存 `128MB` 足够）。
2. **显式上传定时触发器**（微信开发者工具右键 `cloudfunctions/parkingFunctions` → 上传触发器，或 `tcb fn trigger create`），核对以下 4 条 Cron（UTC+8）均已生效：
   - `morningCollectA`：`0 * 7-11 * * 1-5 *`
   - `morningCollectB`：`0 0-30 12 * * 1-5 *`
   - `dailyTrain`：`0 30 6 * * 1-5 *`
   - `dailyBacktest`：`0 0 13 * * 1-5 *`
3. 手动测试调用 `{ "action": "getParkingStatus" }`，核对返回 `code: 0`、`b25`、`zhongmeng`、`b3`、`b5` 及 `prediction` 字段正常。
4. 编译预览小程序，核对首页 `commuteV2` 卡片的 B3/B5 展示条与预测文案（非早高峰时段自动回退展示“上周停满时间”）。
