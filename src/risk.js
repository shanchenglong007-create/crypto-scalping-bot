'use strict';
// 硬风控：底层强绑定，策略与引擎都绕不过。
// 1. 强制逐仓（自检时已设，见 exchange.selfCheck）
// 2. 按止损距离动态算张数：qty = 允许亏的 USDT / (止损距离 × 价格)，再按步长与最小名义值修正
// 3. 单日熔断：当日已实现亏损 ≤ -DAILY_MAX_LOSS_USDT 时停机锁仓，当天不再开新单
// 4. 连续止损冷静期：连续 N 次止损后暂停 COOLDOWN_MINUTES 分钟
// 5. 下单幂等：同一信号只发一次 clientOrderId，in-flight 时拒绝重复开仓
const { config } = require('./config');

class Risk {
  constructor() {
    this.dailyRealized = 0; // 当日已实现盈亏（启动时从交易所拉）
    this.consecLosses = 0;
    this.cooldownUntil = 0;
    this.circuitBroken = false;
    this.usedClientIds = new Set();
    this.inFlight = false;
  }
  setDailyRealized(v) { this.dailyRealized = v; this._checkCircuit(); }
  addRealized(pnl) {
    this.dailyRealized += pnl;
    if (pnl < 0) this.consecLosses += 1; else if (pnl > 0) this.consecLosses = 0;
    if (this.consecLosses >= config.cooldownLosses) {
      this.cooldownUntil = Date.now() + config.cooldownMinutes * 60 * 1000;
      this.consecLosses = 0;
    }
    this._checkCircuit();
  }
  _checkCircuit() { if (this.dailyRealized <= -Math.abs(config.dailyMaxLossUsdt)) this.circuitBroken = true; }
  canOpen() {
    if (this.circuitBroken) return { ok: false, why: '单日熔断已触发，当日已实现亏损 ' + this.dailyRealized.toFixed(2) + ' USDT' };
    if (Date.now() < this.cooldownUntil) return { ok: false, why: '连续止损冷静期，剩余 ' + Math.ceil((this.cooldownUntil - Date.now()) / 60000) + ' 分钟' };
    if (this.inFlight) return { ok: false, why: '已有订单在途，防重复开仓' };
    return { ok: true };
  }
  // 按止损距离算张数。stopDistPct 为小数（如 0.002 = 0.2%）。
  // 名义价值 = perTradeUsdt × leverage；数量同时受“允许亏 / 止损距离”约束。
  sizeFor(price, stopDistPct, exchange, symbol) {
    const info = exchange.symbolInfo(symbol);
    const riskQty = config.maxLossUsdt / (price * stopDistPct);
    const notionalQty = (config.perTradeUsdt * config.leverage) / price;
    let qty = Math.min(riskQty, notionalQty);
    qty = exchange.roundQty(qty, symbol);
    if (!info || qty < info.minQty) return 0;
    if (qty * price < info.minNotional) return 0;
    return qty;
  }
  newClientId(tag) {
    const id = 'scalp-' + tag + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    if (this.usedClientIds.has(id)) return null;
    this.usedClientIds.add(id);
    if (this.usedClientIds.size > 1000) { const [f] = this.usedClientIds; this.usedClientIds.delete(f); }
    return id;
  }
}

module.exports = { Risk };
