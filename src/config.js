'use strict';
// 配置：只读本地 .env，不含任何真实密钥。缺 Key 时程序只做自检后退出，绝不交易。
const fs = require('fs');
const path = require('path');

function loadEnv() {
  const out = {};
  const p = path.join(__dirname, '..', '.env');
  if (fs.existsSync(p)) {
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf('=');
      if (i > 0) out[s.slice(0, i).trim()] = s.slice(i + 1).trim();
    }
  }
  return { ...process.env, ...out };
}

const env = loadEnv();
function num(name, def) { const v = Number(env[name]); return Number.isFinite(v) ? v : def; }

const config = {
  apiKey: env.BINANCE_API_KEY || '',
  apiSecret: env.BINANCE_API_SECRET || '',
  // 自动选币（默认）：机器人自己扫盘挑币；SYMBOL=AUTO 或 AUTO_SELECT=true 时开启。
  // 手动指定当备用：SYMBOL=某个币且 AUTO_SELECT=false 时只交易该币。
  symbol: (env.SYMBOL || 'AUTO').toUpperCase(),
  autoSelect: (env.SYMBOL || 'AUTO').toUpperCase() === 'AUTO' || (env.AUTO_SELECT || 'true').toLowerCase() !== 'false',
  symbols: (env.SYMBOLS || 'BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT,DOGEUSDT,ADAUSDT,TRXUSDT,AVAXUSDT,SUIUSDT,DOTUSDT,NEARUSDT,UNIUSDT,APTUSDT,AAVEUSDT,1000PEPEUSDT,ARBUSDT').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean),
  strategy: (env.STRATEGY || 'combo').toLowerCase(), // breakout | obi | wick | combo
  leverage: Math.max(1, Math.min(150, num('LEVERAGE', 10))), // 收割模式：50/100/150 倍高杠杆，赚了就跑
  perTradeUsdt: Math.max(1, num('PER_TRADE_USDT', 5)), // 单笔 5U：46U 账户约能并行 8 单（原来 10U 只能 4 单）
  maxLossUsdt: Math.max(0.5, num('MAX_LOSS_USDT', 5)),
  dailyMaxLossUsdt: Math.max(1, num('DAILY_MAX_LOSS_USDT', 20)),
  maxConcurrent: Math.max(1, Math.min(17, num('MAX_CONCURRENT', 8))), // 多仓并行上限：同时最多持几个币的仓，余额是硬上限
  cooldownLosses: Math.max(1, num('COOLDOWN_LOSSES', 3)),
  cooldownMinutes: Math.max(1, num('COOLDOWN_MINUTES', 15)),
  trailTriggerPct: num('TRAIL_TRIGGER_PCT', 0.08), // 收割模式：浮盈达 0.08% 就启动追踪止盈，赚了就跑
  trailStepPct: num('TRAIL_STEP_PCT', 0.05),
  port: num('PORT', 8080),
  restBase: 'https://papi.binance.com', // 签名接口：统一账户 Portfolio Margin API
  publicBase: 'https://fapi.binance.com', // 公开接口：合约规格/时间，走 FAPI 公开端点，不用 Key
  wsBase: 'wss://fstream.binance.com',
};

if (!['breakout', 'obi', 'wick', 'combo'].includes(config.strategy)) config.strategy = 'combo';

module.exports = { config };
