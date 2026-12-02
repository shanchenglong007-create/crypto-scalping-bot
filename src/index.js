'use strict';
// 入口：启动即自检，缺 Key 或自检失败只报错退出，绝不交易。
// 流程：读配置 -> 拉合约规格 -> 自检（连通/Key/权益/逐仓/杠杆/当日盈亏）
//      -> 订阅 WS 行情 -> 用户数据流 -> 每 500ms 引擎 tick -> 开本地控盘面板。
// 默认不自动交易：必须在面板点“开始全自动实盘”才运行。
const fs = require('fs');
const path = require('path');
const { config } = require('./config');
const { Exchange } = require('./exchange');
const { Market } = require('./market');
const { Risk } = require('./risk');
const { Engine } = require('./engine');
const { startServer } = require('./server');

async function main() {
  // 面板保存的参数（config.json）优先于 .env
  const cfgPath = path.join(__dirname, '..', 'config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (saved.symbol) config.symbol = saved.symbol;
      if (saved.strategy) config.strategy = saved.strategy;
      if (saved.leverage) config.leverage = saved.leverage;
      if (saved.perTradeUsdt) config.perTradeUsdt = saved.perTradeUsdt;
      if (saved.maxLossUsdt) config.maxLossUsdt = saved.maxLossUsdt;
      if (saved.dailyMaxLossUsdt) config.dailyMaxLossUsdt = saved.dailyMaxLossUsdt;
    } catch {}
  }
  console.log('crypto-scalping-bot 启动：' + config.symbol + ' 策略=' + config.strategy + ' 杠杆=' + config.leverage + 'x 逐仓');
  if (!config.apiKey || !config.apiSecret) {
    console.error('未填 Binance 合约实盘 API Key/Secret：复制 .env.example 为 .env 后填入，程序退出，不交易。');
    console.error('注意：Key 只放本地 .env，不要发给任何人，泄露后立即在 Binance 后台删除重建。');
    process.exit(2);
  }
  const ex = new Exchange();
  const market = new Market(ex);
  const risk = new Risk();
  const engine = new Engine(ex, market, risk);
  await ex.loadSymbolInfo(config.symbol);
  console.log('合约规格：步长 ' + ex.symbolInfo.stepSize + ' 最小名义 ' + ex.symbolInfo.minNotional + ' USDT');
  const check = await ex.selfCheck();
  engine.equity = check.equity;
  console.log(`自检通过：服务器延迟 ${check.latencyMs}ms 账户权益 ${check.equity.toFixed(2)} USDT 现有持仓 ${check.positions.length} 个（已设逐仓 ${config.leverage}x）`);
  if (check.positions.length > 0) {
    console.log('警告：账户已有持仓，引擎将先对账托管，暂停开新单直到你点开始并确认。');
    engine.pauseNew = true;
  }
  const daily = await ex.getDailyRealized();
  risk.setDailyRealized(daily);
  console.log('当日已实现盈亏 ' + daily.toFixed(2) + ' USDT，熔断线 -' + config.dailyMaxLossUsdt + ' USDT');
  if (risk.circuitBroken) console.log('单日熔断已触发，今天不再开新单。');
  market.start(() => {});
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
  setInterval(() => { engine.tick().catch((e) => engine.note('tick 失败：' + e.message)); }, 500);
  setInterval(() => { engine.sync().catch(() => {}); }, 10000);
  console.log('已就绪：打开 http://127.0.0.1:' + config.port + ' 点“开始全自动实盘”才交易。');
}

main().catch((e) => { console.error('启动失败：' + e.message); process.exit(1); });
