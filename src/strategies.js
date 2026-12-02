'use strict';
// 三个短线策略（1m~5m），不含均线金叉死叉。
// 每个策略返回 {side: 'BUY'|'SELL'|null, stopPct, takePct, reason}。
// stopPct/takePct 为小数，如 0.003 = 0.3%。
const { config } = require('./config');

function breakout(m) {
  // 波动率突破 + 放量动量：横盘压缩（ATR 收窄）后放量突破前 5 根 1m 高/低点
  const cs = m.candles1m;
  if (cs.length < 10 || m.atr1m <= 0) return null;
  const last = cs[cs.length - 1];
  const prev = cs.slice(-6, -1);
  const hi = Math.max(...prev.map((c) => c.high));
  const lo = Math.min(...prev.map((c) => c.low));
  const range = hi - lo;
  const volRatio = m.volumeRatio();
  // 压缩：最近 5 根波动区间小于 ATR 的 1.2 倍；放量：量比 ≥ 1.8
  if (range > m.atr1m * 1.2 || volRatio < 1.8) return null;
  // 止损距离封顶 1%：ATR 被异常 K 线撑大时（如 BTC ATR 4328）止损会大到开不出单
  const stopPct = Math.min(0.01, Math.max(0.0015, (m.atr1m / m.price) * 1.5));
  if (last.close > hi) return { side: 'BUY', stopPct, takePct: stopPct * 3, score: Math.min(1, volRatio / 3), reason: `突破 ${hi.toFixed(2)} 放量 ${volRatio.toFixed(1)}x` };
  if (last.close < lo) return { side: 'SELL', stopPct, takePct: stopPct * 3, score: Math.min(1, volRatio / 3), reason: `跌破 ${lo.toFixed(2)} 放量 ${volRatio.toFixed(1)}x` };
  return null;
}

function obi(m) {
  // 盘口失衡剥头皮：前 10 档失衡绝对值 ≥ 0.35，且 CVD 同向（主动成交跟盘口一致）
  const imb = m.imbalance(10);
  if (Math.abs(imb) < 0.35) return null;
  // CVD 用最近 1 分钟逐笔净额方向：cvd 为累计值，这里用短期变化近似——
  // 以最近 60 笔逐笔的买卖净额判断，market.trades1m 只保留最近的成交
  const recent = m.trades1m.slice(-60);
  if (recent.length < 20) return null;
  const net = recent.reduce((a, t) => a + (t.buyerMaker ? -t.qty : t.qty), 0);
  const total = recent.reduce((a, t) => a + t.qty, 0);
  const flow = total > 0 ? net / total : 0;
  const stopPct = 0.0012, takePct = 0.0036; // 让利润奔跑：止盈放远到 3 倍止损，靠追踪止盈一路跟
  if (imb > 0.35 && flow > 0.15) return { side: 'BUY', stopPct, takePct, score: Math.min(1, (Math.abs(imb) + Math.abs(flow)) / 1), reason: `盘口失衡 +${imb.toFixed(2)} 主动买 ${flow.toFixed(2)}` };
  if (imb < -0.35 && flow < -0.15) return { side: 'SELL', stopPct, takePct, score: Math.min(1, (Math.abs(imb) + Math.abs(flow)) / 1), reason: `盘口失衡 ${imb.toFixed(2)} 主动卖 ${flow.toFixed(2)}` };
  return null;
}

function wick(m) {
  // 极端插针/清算反抽：5m 内价格偏离 5m 均值超过 2×ATR，且当根 1m 下影/上影极长
  const cs = m.candles5m;
  if (cs.length < 3 || m.atr1m <= 0) return null;
  const last5 = cs[cs.length - 1];
  const mean = cs.slice(-5).reduce((a, c) => a + c.close, 0) / Math.min(5, cs.length);
  const dev = (m.price - mean) / m.price;
  const c1 = m.candles1m[m.candles1m.length - 1];
  if (!c1) return null;
  const body = Math.abs(c1.close - c1.open);
  const lowerWick = Math.min(c1.open, c1.close) - c1.low;
  const upperWick = c1.high - Math.max(c1.open, c1.close);
  const stopPct = 0.002, takePct = 0.006; // 让利润奔跑：止盈放远到 3 倍止损，靠追踪止盈一路跟
  // 急跌 + 长下影 = 反抽做多；急拉 + 长上影 = 反抽做空
  if (dev < -(m.atr1m / m.price) * 2 && lowerWick > body * 2 && lowerWick > m.atr1m * 0.8) {
    return { side: 'BUY', stopPct, takePct, score: Math.min(1, Math.abs(dev) / ((m.atr1m / m.price) * 4)), reason: `急跌插针偏离 ${(dev * 100).toFixed(2)}% 长下影` };
  }
  if (dev > (m.atr1m / m.price) * 2 && upperWick > body * 2 && upperWick > m.atr1m * 0.8) {
    return { side: 'SELL', stopPct, takePct, score: Math.min(1, Math.abs(dev) / ((m.atr1m / m.price) * 4)), reason: `急拉插针偏离 ${(dev * 100).toFixed(2)}% 长上影` };
  }
  return null;
}

const STRATEGIES = { breakout, obi, wick };
function evaluate(market, name) {
  if (name === 'combo') {
    // 组合：任一策略出信号即执行，波动率突破优先于剥头皮，插针只在极端时触发
    return breakout(market) || obi(market) || wick(market);
  }
  const fn = STRATEGIES[name];
  return fn ? fn(market) : null;
}

module.exports = { evaluate, STRATEGIES };
