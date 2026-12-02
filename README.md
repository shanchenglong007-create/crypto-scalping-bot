# crypto-scalping-bot

Binance USDT 永续合约全自动短线实盘机器人：WebSocket 实时行情 + 盘口剥头皮 + 硬风控。Node.js，唯一依赖 `ws`。

> **风险提示（先读完再跑）：高倍杠杆可能在几分钟内亏光本金。** 本程序是实盘程序，点开始就会用真钱下单。先用小资金（例如 10 USDT/笔）试跑，确认止损、熔断、一键全平均正常后再放大。作者不对亏损负责。

## 1. 这是什么、不是什么

- 是：从零新建的实盘短线机器人。用户 GitHub 账号 `shanchenglong007-create` 下原来只有一个仓库 `mimibot-wechat-group`，里面只有一个 README.md，**没有任何交易机器人代码**。所以本次任务没有旧交易代码可重构，“删除冗余清单”是：**无可删的旧交易代码**（无模拟撮合、无假回测可删）；本仓库从零建，只保留实盘必需模块。不要把本仓库和咪咪Bot 仓库混在一起。
- 不是：模拟盘。本仓库没有任何假撮合、假回测演示。没有 Key 就只自检后退出，绝不交易。

## 2. 参考来源（2026-12-02 GitHub 检索）

| 项目 | 星数 | 更新 | 借鉴点 |
|---|---|---|---|
| freqtrade/freqtrade | 57,453 | 2026-12-02 | 策略与风控分离、逐仓/杠杆/止损的配置化、回测与实盘同策略 |
| nautechsystems/nautilus_trader | 31,977 | 2026-12-02 | Rust 原生确定性事件驱动架构：行情事件 -> 信号 -> 订单，单线程事件循环防竞态 |
| hummingbot/hummingbot | 21,464 | 2026-12-02 | 高频做市/盘口微结构、Post-Only Maker 挂单降手续费、断线重连与状态同步 |
| Superalgos/Superalgos | 5,832 | 2026-12-01 | 多服务器部署、策略可视化思路（本仓库只取极简面板，不取复杂图表） |
| Haehnchen/crypto-trading-bot | 3,552 | 2026-12-01 | JS/TS + WebSocket 接多交易所的写法 |
| iterativv/NostalgiaForInfinity | 3,550 | 2026-11-30 | freqtrade 策略示例：波动率、放量、追踪止盈的组合思路 |
| freqtrade-ultimate（titouannwtt） | 28 | 2026-11-02 | 清算检测（liquidation detection）的思路，用于插针反抽策略 |

以下精确短语检索在 GitHub 仓库搜索返回 0 条（已如实记录，未编造）：
`"orderbook imbalance" crypto bot websocket`、`"binance futures" scalping bot websocket`、`"volatility breakout" crypto futures bot`、`high frequency trading crypto websocket maker`。盘口失衡逻辑参考 hummingbot 的做市盘口思想与 freqtrade-ultimate 的清算检测思路自行实现，见 `src/strategies.js`。

## 3. 架构

```
行情 WS (AggTrade + Depth20 + MarkPrice) ─┐
                                          ├─> src/market.js（K线合成/ATR/CVD/盘口失衡）
用户数据流（订单成交/仓位） ──────────────┘
        │
        ▼
src/strategies.js（breakout / obi / wick / combo）
        │
        ▼
src/risk.js（逐仓/按止损算张数/熔断/冷静期/幂等）── 绕不过，引擎调用前必过
        │
        ▼
src/engine.js（挂单开仓 GTX → 成交后立刻提交服务端止损+止盈 → 追踪止盈 → 紧急全平）
        │
        ▼
src/exchange.js（REST 签名下单/对账 + WS，启动时只拉一次规格与账户）
src/server.js（本地极简面板 http://127.0.0.1:8080）
```

- 数据与执行全走 WebSocket，REST 只在启动对账、放杠杆、设逐仓、下单/撤单时用，不做行情轮询。
- 同一时间只持一仓、只发一个在途订单；`clientOrderId` 全局去重，防重复开仓。

## 4. 策略（1m~5m，可切换或组合，不用均线金叉死叉）

1. `breakout` 波动率突破 + 放量动量：横盘压缩（区间 < 1.2×ATR）后放量（量比 ≥1.8）突破前 5 根 1m 高/低点，顺势吃主升段；止损 1.5×ATR，止盈 2 倍止损。
2. `obi` 盘口失衡剥头皮：前 10 档失衡绝对值 ≥0.35 且主动成交同向，Post-Only（GTX）挂单吃价差，止损 0.12%、止盈 0.18%。
3. `wick` 极端插针/清算反抽：5m 偏离均值 >2×ATR 且当根 1m 长影线，快进快出，止损 0.2%、止盈 0.3%。
4. `combo` 组合：任一策略出信号即执行（突破优先）。

## 5. 硬风控（底层强绑定）

- 强制逐仓：启动自检时设 `ISOLATED` + 杠杆，失败直接退出。
- 按止损距离动态算张数：`min(允许亏/止损距离，单笔投入×杠杆/价格)`，再按步长/最小名义值修正。
- 服务端硬止损：成交后立刻提交 `STOP_MARKET` 止损单 + `TAKE_PROFIT_MARKET` 止盈单（`closePosition`），本地断网/崩溃后交易所仍执行。
- 追踪止盈：浮盈达 0.15% 后把止损提到保本以上（保本 + 一半浮盈）。
- 单日熔断：当日已实现亏损 ≤ -`DAILY_MAX_LOSS_USDT` 自动停机锁仓，当天不再开新单。
- 连续止损冷静期：连续 3 次止损后暂停 15 分钟。
- WS 断线自动重连（指数退避，上限 30 秒），重连后 REST 对账仓位与挂单。
- 挂单 10 秒未成交自动撤单，避免悬单。

## 6. 启动

```bash
npm install
cp .env.example .env   # 填入你自己的 Binance 合约实盘 Key/Secret
npm start
# 打开 http://127.0.0.1:8080 ，点“开始全自动实盘”才交易
```

启动即自检：公共连通、Key 有效、账户权益、逐仓+杠杆、当日已实现盈亏。缺 Key 或自检失败直接退出，不交易。

面板只留 4 个区域：① 开始/暂停开新单 ② 红色紧急全平+撤单 ③ 参数栏（交易对、策略、杠杆、单笔投入/最大止损/单日熔断）④ 状态栏（净值、持仓与强平价、浮盈亏、今日盈亏、熔断状态、API 延迟）。

API 权限建议：只开合约交易，不开提现、不开划转，IP 白名单只填运行本程序的机器。Key 泄露后立即在 Binance 后台删除重建，**不要把 Key 发给任何人、不要贴进聊天、截图、仓库 Issue**。

## 7. 文件清单

- `package.json`（唯一依赖 `ws`）、`src/index.js`（入口+自检）
- `src/config.js`、`src/exchange.js`、`src/market.js`、`src/risk.js`、`src/strategies.js`、`src/engine.js`、`src/server.js`
- `.env.example`（空模板）、`.gitignore`（`.env`、`node_modules/` 不进仓库）

## 8. 已知限制

- 只支持 Binance USDT 永续单交易对、单仓；不支持多币同时跑（多币请多开进程、不同端口与不同 Key）。
- 追踪止盈通过撤单重提实现，极端行情下可能滑点；服务端止损单是最后一道防线。
- 本程序不在中国大陆 IP 上保证可用，Binance 可能按地区限制服务（`Service unavailable from a restricted location` 时换出口 IP）。

## 统一账户说明（2026-12-02 实测）

本机器人走 Binance 统一账户 Portfolio Margin API（`papi.binance.com`，UM 合约接口），
不用 FAPI。原因是：这把 Key 开了“统一账户交易”，按币安官方 FAQ，开通统一账户
（Portfolio Margin）后，旧 Key 无法再开 FAPI 的 Enable Futures 权限，调
`/fapi/v2/account` 返回 401 -2015；但同一把 Key 调 `/papi/v1/account` 返回 200，
权益、持仓、杠杆、下单接口均通。注意：统一账户是组合保证金（全仓模式），没有逐仓
切换，风控靠按止损距离算张数、服务端止损止盈、单日熔断兜底；同一账户上的其他持仓
（如趋势组合的 SOL/BNB/DOGE）与本机器人共用保证金。

## 自动选币（2026-12-02 改）

默认 `SYMBOL=AUTO`（`AUTO_SELECT=true`）：机器人同时订阅扫描列表（`SYMBOLS`，
默认 17 个币）所有币的 WS 行情，每 500ms 扫一遍，哪个币出信号、信号分数最高
就开哪个币，同一时间只持一个机器人仓。信号分数：突破看放量倍数，剥头皮看
盘口失衡+主动成交强度，插针看偏离 ATR 的倍数。手动指定当备用：把 `SYMBOL`
改成某个币并把 `AUTO_SELECT=false`，就只交易该币。面板上交易对一栏可选
“自动选币（机器人自己挑）”或某个具体币。风控不变：单笔止损、单日熔断、
连续止损冷静期、服务端止损止盈、追踪止盈都按原样走；趋势组合的 SOL/BNB/DOGE
仓只显示不碰，紧急全平只平扫描列表里的机器人仓。

## 下单失败三连修（2026-12-02 13:10）

用户 11:57 在空间点开始后，引擎一直在跑但一单没成，日志全是失败，三个原因：
1. 账户是双向持仓（Hedge），下单不带 positionSide 报 -4061。启动时先尝试切回单向
   持仓；有持仓切不了时保持双向，下单自动带 positionSide（开仓 BUY=LONG、
   SELL=SHORT，止损止盈/追踪/全平带所平仓位的方向）。
2. 价格/数量浮点尾巴报 -1111（如 1672.1400000000001）。roundPrice/roundQty 改按
   pricePrecision/quantityPrecision 定死小数位。
3. 偶发 -1021 时间戳超窗。签名改用币安服务器时间对齐，recvWindow 放到 10000。
另：突破止损封顶 1%（BTC 的 ATR 曾被异常 K 线撑到 4328，止损 10.8% 导致算出的
张数归零）；逐笔成交偏离上一根 K 线收盘价超 3% 直接丢掉；开仓失败后该币 60 秒
内不再试（防日志刷屏）；下单前再对账一次，扫描列表里已有持仓就不开新单。

## 条件单与收割模式（2026-12-02 13:29）

ETH 首单 13:20 成交后，服务端止损/止盈提交报 -1116：PAPI 的普通下单接口不接受
STOP_MARKET/TAKE_PROFIT_MARKET，条件单必须走 POST /papi/v1/um/conditional/order。
已改：止损/止盈/追踪止损全部走条件单接口；引擎每 tick 对账，有仓缺保护单时立刻
补交（_ensureProtection）。另：参数保存改为立即生效（策略/杠杆/单笔/止损/熔断
写内存并即时调杠杆），只有交易对切换要重启。
收割模式：杠杆上限提到 150 倍，追踪止盈触发从 0.15% 降到 0.08%，突破止盈从
止损 2 倍降到 1.5 倍，剥头皮与插针止盈改为与止损 1:1，赚了就跑。注意：150 倍时
约 0.6% 的反向波动就爆仓，手续费占比也大，只适合快进快出。

## Algo 条件单接口（2026-12-02 13:40 实测）

PAPI 止损/止盈的正确接口是 POST /papi/v1/um/algo/order（algoType=CONDITIONAL、
type、triggerPrice、closePosition、clientAlgoId），旧 /papi/v1/um/conditional/order
已于 2026-04-28 下线（404），普通 /papi/v1/um/order 下 STOP_MARKET 报 -1116。
ETH 首单的止损 1672.03 / 止盈 1677.05 已用该接口补交成功（algoStatus NEW）。
查未成交条件单：GET /papi/v1/um/algo/openAlgoOrders；取消：DELETE
/papi/v1/um/algo/allOpenOrders。引擎的 cancelAll 与对账已把普通单和 Algo 单合并处理。

## 多仓并行 + 余额驱动（2026-12-02 13:50，提交待定）

单仓改成多仓并行：17 个币一起扫，每个出信号的币单独开一单，同时可持多个仓，
每单占用 perTradeUsdt（默认 10U）保证金。开单前实时查 /papi/v1/um/account 的
availableBalance，可用余额 ≥ 10U 就能开，余额用满为止，最多 MAX_CONCURRENT
个仓（默认 8 个）。每单独立的服务端止损/止盈（Algo 单）与追踪止盈，追踪只撤
该单的止损（按 algoId），止盈单不动——修掉了旧代码追踪时撤单会连止盈一起撤掉的 bug。
合成测试通过：余额 45U 时 BTC+ETH 同时开仓各带止损/止盈；余额 9U 不开单；
重扫不重复开仓。

## 可用余额算法与 -4130 去重（2026-12-02 13:55，提交待定）

验收发现两个真问题：① /papi/v1/um/account 没有 availableBalance 字段，
/papi/v1/account 的 totalAvailableBalance 恒等于权益、accountInitialMargin 恒为 0，
按字段读可用余额恒为 0，多仓永远开不出第二单。改成引擎自己算：可用余额 =
accountEquity - 各仓 |张数|×均价/杠杆。② 对账循环与成交后提交会重复下保护单，
币安报 -4130 且日志误记“开仓失败”。改成下单前先查已有 Algo 单，只补缺的，
-4130 当作“单已存在”处理。另：13:48 开的第二单 ETH 0.299 @1669.56 已于
13:51:49 被服务端止损 1666.22 触发平仓，实亏 -0.96U（当日已实现 -0.82U），
账户现为空仓，权益约 44.07U——止损机制两次实盘都起了作用。

## 让利润奔跑（2026-12-02 14:05，提交待定）

用户改主意：赚了不要马上跑，要一直赚。固定止盈从 1 倍止损放远到 3 倍止损
（突破 3 倍、盘口失衡 0.36%、插针 0.6%），出场主要靠追踪止盈：浮盈达 0.08%
就启动，止损一路提到保本价 + 一半浮盈，涨多少跟多少，回撤才出场。止损距离不变。

## tick 防重入（2026-12-02 14:08，提交待定）

多仓上线后实盘验出重复开仓：14:03:40 同一秒开了两单 ETH 0.299 @1668.84，
合成一单 0.598。病根是 index.js 每 500ms 调一次 tick，而 _open 等成交要
10 秒，多轮 tick 重叠跑，各自都通过了“无持仓”检查。修：tick 加 _ticking
防重入锁，_open 加按币种的 opening 集合。重复那单不用处理：币安已合成一个
0.598 的仓，止损 1665.5 / 止盈 1672.17（closePosition）管整个仓。另：PEPE
14:03:26 开、14:03:50 止盈平仓，赚 +0.015U。

## 市价开仓 + 5 分钟热身（2026-12-02 14:11，提交待定）

用户嫌慢：开仓从 GTX 挂单改成市价单，信号一到秒成交，不再等 10 秒确认；
多单并行也不再排队。代价是吃单手续费比挂单高一点（500U 名义约差 0.15U）。
热身从 10 根 1m K 线降到 5 根，重启后约 5 分钟就能出信号。
为什么一次只能跑三单：每单占 10U 保证金，账户约 46U，最多 4 单；14:03
那波重复开的 ETH 占了 20U，所以只开了 3 个币。要更多并行只能把单笔改小
（5U 约能并行 8 单）或加资金。
