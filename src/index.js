'use strict';
// 入口：启动即自检，缺 Key 或自检失败只报错退出，绝不交易。
// 流程：读配置 -> 拉合约规格 -> 自检（连通/Key/权益/逐仓/杠杆/当日盈亏）
//      -> 订阅 WS 行情 -> 用户数据流 -> 每 500ms 引擎 tick -> 开本地控盘面板。
// 运行状态持久化：上次点过开始，重启/部署后自动恢复交易，不用再点开始；
// 上次是暂停/紧急全平，重启后保持停。
const fs = require('fs');
const path = require('path');
const { config } = require('./config');
const { Exchange } = require('./exchange');
const { Market } = require('./market');
const { Risk } = require('./risk');
const { Engine, loadRunningState } = require('./engine');
const { startServer } = require('./server');

async function main() {
  // 面板保存的参数（config.json）优先于 .env
  const cfgPath = path.join(__dirname, '..', 'config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (saved.autoSelect !== undefined) config.autoSelect = !!saved.autoSelect;
      if (saved.symbol) {
        if (String(saved.symbol).toUpperCase() === 'AUTO') { config.symbol = 'AUTO'; config.autoSelect = true; }
        else config.symbol = String(saved.symbol).toUpperCase(); // 手动指定当备用
      }
      if (saved.strategy) config.strategy = saved.strategy;
      if (saved.leverage) config.leverage = saved.leverage;
      if (saved.perTradeUsdt) config.perTradeUsdt = saved.perTradeUsdt;
      if (saved.maxLossUsdt) config.maxLossUsdt = saved.maxLossUsdt;
      if (saved.dailyMaxLossUsdt) config.dailyMaxLossUsdt = saved.dailyMaxLossUsdt;
    } catch {}
  }
  console.log('crypto-scalping-bot 启动：' + (config.autoSelect ? '自动选币（扫 ' + config.symbols.length + ' 个币）' : '手动 ' + config.symbol) + ' 策略=' + config.strategy + ' 杠杆=' + config.leverage + 'x 统一账户');
  if (!config.apiKey || !config.apiSecret) {
    // 无 Key 模式：只开控盘面板，不连交易所、不交易。面板显示“未填 API Key”，
    // 供空间（经中继）直接连这个面板查看/改参数；填好 Key 重启后才可开始实盘。
    console.log('未填 Binance 合约实盘 API Key/Secret：只开控盘面板，不交易。复制 .env.example 为 .env 填入后重启。');
    const stub = {
      running: false, pauseNew: false,
      log: ['未填 API Key：请在服务器 .env 里填入新的 Binance 合约实盘 Key/Secret（只开合约交易，不开提现），重启后才能开始实盘。'],
      status() {
        return {
          running: false, pauseNew: false, noKey: true,
          autoSelect: config.autoSelect, activeSymbol: null,
          symbols: (config.autoSelect ? config.symbols : [config.symbol]).map((x) => ({ symbol: x, price: 0, ready: false, imbalance: 0, atr1m: 0 })),
          symbol: config.autoSelect ? 'AUTO' : config.symbol, strategy: config.strategy, leverage: config.leverage,
          perTradeUsdt: config.perTradeUsdt, maxLossUsdt: config.maxLossUsdt,
          dailyMaxLossUsdt: config.dailyMaxLossUsdt,
          price: 0, markPrice: 0,
          position: { amt: 0, entry: 0, liq: 0, unRealized: 0 }, positions: [], equity: 0,
          dailyRealized: 0, circuitBroken: false, cooldownUntil: 0,
          latencyMs: null, wsReconnects: 0, imbalance: 0, atr1m: 0,
          lastSignal: '未填 API Key', log: this.log.slice(0, 30),
        };
      },
      async start() { this.log.unshift(new Date().toISOString() + ' 开始被拒绝：未填 API Key'); },
      pause() {},
      async emergencyClose() {},
      async sync() {},
    };
    startServer(stub);
    console.log('控盘面板（无 Key，只看不交易）http://127.0.0.1:' + config.port);
    return;
  }
  const ex = new Exchange();
  const scanSyms = config.autoSelect ? config.symbols : [config.symbol];
  const markets = new Map(scanSyms.map((sym) => [sym, new Market(ex, sym)]));
  const risk = new Risk();
  const engine = new Engine(ex, markets, risk);
  let check;
  try {
    await ex.loadSymbolInfo(scanSyms);
    console.log('合约规格：已加载 ' + scanSyms.length + ' 个币（' + scanSyms.join(',') + '）');
    check = await ex.selfCheck();
  } catch (e) {
    // 自检失败（常见：Key 没开合约权限，币安返回 401 -2015）时不要直接退出，
    // 只开面板并把失败原因显示出来，空间和面板照常用，修好 Key 后重启即恢复实盘。
    console.error('自检失败，只开控盘面板，不交易：' + e.message);
    const stub = {
      running: false, pauseNew: false,
      log: ['自检失败：' + e.message, '常见原因：这把 Key 的统一账户（PAPI）权限或 IP 不对。去币安 API 管理里确认统一账户交易已开，重启服务即可。'],
      status() {
        return {
          running: false, pauseNew: false, noKey: false, selfCheckFailed: true,
          autoSelect: config.autoSelect, activeSymbol: null,
          symbols: (config.autoSelect ? config.symbols : [config.symbol]).map((x) => ({ symbol: x, price: 0, ready: false, imbalance: 0, atr1m: 0 })),
          symbol: config.autoSelect ? 'AUTO' : config.symbol, strategy: config.strategy, leverage: config.leverage,
          perTradeUsdt: config.perTradeUsdt, maxLossUsdt: config.maxLossUsdt,
          dailyMaxLossUsdt: config.dailyMaxLossUsdt,
          price: 0, markPrice: 0,
          position: { amt: 0, entry: 0, liq: 0, unRealized: 0 }, positions: [], equity: 0,
          dailyRealized: 0, circuitBroken: false, cooldownUntil: 0,
          latencyMs: null, wsReconnects: 0, imbalance: 0, atr1m: 0,
          lastSignal: '自检失败：' + e.message, log: this.log.slice(0, 30),
        };
      },
      async start() { this.log.unshift(new Date().toISOString() + ' 开始被拒绝：自检失败'); },
      pause() {},
      async emergencyClose() {},
      async sync() {},
    };
    startServer(stub);
    console.log('控盘面板（自检失败，只看不交易）http://127.0.0.1:' + config.port);
    return;
  }
  engine.equity = check.equity;
  console.log(`自检通过：服务器延迟 ${check.latencyMs}ms 账户权益 ${check.equity.toFixed(2)} USDT 现有持仓 ${check.positions.length} 个（杠杆 ${config.leverage}x，统一账户组合保证金）`);
  const savedRunning = loadRunningState();
  if (check.positions.length > 0 && !savedRunning) {
    console.log('警告：账户已有持仓，引擎将先对账托管，暂停开新单直到你点开始并确认。');
    engine.pauseNew = true;
  }
  const daily = await ex.getDailyRealized();
  risk.setDailyRealized(daily);
  console.log('当日已实现盈亏 ' + daily.toFixed(2) + ' USDT，熔断线 -' + config.dailyMaxLossUsdt + ' USDT');
  if (risk.circuitBroken) console.log('单日熔断已触发，今天不再开新单。');
  for (const m of markets.values()) m.start(() => {});
  await ex.startUserStream((ev) => {
    // 订单成交 / 仓位变化后立即对账；止损成交记入风控（连续止损冷静期）
    if (ev.e === 'ORDER_TRADE_UPDATE') {
      const o = ev.o || {};
      if (o.X === 'FILLED' && (o.ot === 'STOP_MARKET' || o.ot === 'TAKE_PROFIT_MARKET')) {
        const pnl = Number(o.rp || 0);
        if (pnl !== 0) risk.addRealized(pnl);
        engine.note('服务端止损/止盈成交：' + o.s + ' 实现盈亏 ' + pnl.toFixed(2) + ' USDT');
      }
    }
    engine.sync().catch(() => {});
  });
  await engine.sync();
  startServer(engine);
  // 上次是运行状态就自动恢复，不用再点开始；熔断中则不恢复
  if (savedRunning && !risk.circuitBroken) {
    await engine.start();
    console.log('已按上次状态自动恢复全自动实盘（重启后不用再点开始）。');
  }
  setInterval(() => { engine.tick().catch((e) => engine.note('tick 失败：' + e.message)); }, 500);
  setInterval(() => { engine.sync().catch(() => {}); }, 10000);
  console.log('已就绪：打开 http://127.0.0.1:' + config.port + ' 点“开始全自动实盘”才交易。');
}

main().catch((e) => { console.error('启动失败：' + e.message); process.exit(1); });
