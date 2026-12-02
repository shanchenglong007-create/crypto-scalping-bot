'use strict';
// 执行引擎：状态机 + 订单生命周期 + 追踪止盈 + 紧急全平。
// 同一时间只持一个仓、只发一个在途订单（幂等）。开仓成交后立刻提交
// 交易所服务端 STOP_MARKET 止损单与 TAKE_PROFIT_MARKET 止盈单，
// 本地断网/崩溃后交易所仍会执行。浮盈达标后把止损提到保本以上。
const { config } = require('./config');
const { evaluate } = require('./strategies');

class Engine {
  constructor(exchange, market, risk) {
    this.ex = exchange; this.m = market; this.risk = risk;
    this.running = false;      // 开始全自动实盘
    this.pauseNew = false;     // 暂停开新单，继续托管现有持仓
    this.position = { amt: 0, entry: 0, liq: 0, unRealized: 0 };
    this.equity = 0;
    this.dailyRealized = 0;
    this.lastSignal = null;
    this.openOrders = [];
    this.trailingStop = null;  // 已提至保本以上的追踪止损价
    this.entryOrderId = null;
    this.log = [];
    this.startedAt = Date.now();
  }
  note(msg) {
    const line = new Date().toISOString() + ' ' + msg;
    this.log.unshift(line); if (this.log.length > 200) this.log.pop();
    console.log(line);
  }
  async sync() {
    try {
      const p = await this.ex.getPosition();
      this.position = p;
      this.openOrders = await this.ex.getOpenOrders();
      const acc = await this.ex.getDailyRealized();
      this.dailyRealized = acc;
      this.risk.setDailyRealized(acc);
    } catch (e) { this.note('对账失败：' + e.message); }
  }
  async start() {
    if (this.running) return;
    this.running = true; this.pauseNew = false;
    this.note('开始全自动实盘：' + config.symbol + ' 策略=' + config.strategy + ' 杠杆=' + config.leverage + 'x 逐仓');
  }
  pause() { this.pauseNew = true; this.note('暂停开新单，继续托管现有持仓'); }
  resumeNew() { this.pauseNew = false; this.note('恢复开新单'); }
  async emergencyClose() {
    // 一键核：撤全部挂单 + 市价全平，1 秒清仓保命
    this.running = false; this.pauseNew = true;
    this.note('紧急全平：撤销挂单并市价平仓');
    try { await this.ex.cancelAll(); } catch (e) { this.note('撤单失败：' + e.message); }
    const p = await this.ex.getPosition();
    if (p.amt !== 0) {
      const side = p.amt > 0 ? 'SELL' : 'BUY';
      const cid = this.risk.newClientId('panic');
      await this.ex.placeOrder({ side, type: 'MARKET', quantity: Math.abs(p.amt), reduceOnly: true, clientOrderId: cid });
      this.note('已市价全平 ' + p.amt);
    }
    await this.sync();
  }
  async tick() {
    if (!this.running) return;
    if (this.m.price <= 0) return;
    // 追踪止盈：浮盈达标后把止损提至保本以上
    await this._trailing();
    if (this.pauseNew) return;
    if (this.position.amt !== 0) return; // 同一时间只持一仓
    const gate = this.risk.canOpen();
    if (!gate.ok) { this.lastSignal = gate.why; return; }
    const sig = evaluate(this.m, config.strategy);
    if (!sig) return;
    this.lastSignal = sig.reason + ' ' + sig.side;
    await this._open(sig);
  }
  async _open(sig) {
    const price = this.m.price;
    const qty = this.risk.sizeFor(price, sig.stopPct, this.ex);
    if (!qty || qty <= 0) { this.note('开仓量为 0（止损距离/最小名义值不满足），放弃'); return; }
    const cid = this.risk.newClientId('open');
    if (!cid) return;
    this.risk.inFlight = true;
    try {
      // 优先 Post-Only/Maker 挂单：买在 bestBid，卖在 bestAsk，GTX 不吃单
      const limitPx = this.ex.roundPrice(sig.side === 'BUY' ? this.m.bestBid() : this.m.bestAsk());
      const order = await this.ex.placeOrder({
        side: sig.side, type: 'LIMIT', quantity: qty, price: limitPx,
        timeInForce: 'GTX', clientOrderId: cid,
      });
      this.entryOrderId = order.orderId;
      this.note(`挂单开仓 ${sig.side} ${qty} @${limitPx}（${sig.reason}）`);
      // 10 秒未成交则撤单，避免挂单悬在盘口
      await new Promise((r) => setTimeout(r, 10000));
      const orders = await this.ex.getOpenOrders();
      const still = orders.find((o) => String(o.orderId) === String(order.orderId));
      if (still) { await this.ex.cancelAll(); this.note('挂单 10 秒未成交，已撤单'); return; }
      await this._afterFill(sig, qty, price);
    } catch (e) {
      this.note('开仓失败：' + e.message);
    } finally {
      this.risk.inFlight = false;
    }
  }
  async _afterFill(sig, qty, refPrice) {
    // 成交后立刻提交服务端硬止损 + 止盈（closePosition，本地断网仍有效）
    await this.sync();
    if (this.position.amt === 0) { this.note('成交后对账无持仓，可能未成交'); return; }
    const entry = this.position.entry || refPrice;
    const long = this.position.amt > 0;
    const stopPx = this.ex.roundPrice(long ? entry * (1 - sig.stopPct) : entry * (1 + sig.stopPct));
    const takePx = this.ex.roundPrice(long ? entry * (1 + sig.takePct) : entry * (1 - sig.takePct));
    const stopSide = long ? 'SELL' : 'BUY';
    await this.ex.placeOrder({ side: stopSide, type: 'STOP_MARKET', stopPrice: stopPx, closePosition: true, clientOrderId: this.risk.newClientId('sl') });
    await this.ex.placeOrder({ side: stopSide, type: 'TAKE_PROFIT_MARKET', stopPrice: takePx, closePosition: true, clientOrderId: this.risk.newClientId('tp') });
    this.trailingStop = null;
    this.note(`已提交服务端止损 ${stopPx} / 止盈 ${takePx}（仓 ${this.position.amt} @${entry}）`);
  }
  async _trailing() {
    if (this.position.amt === 0 || this.m.price <= 0) return;
    const entry = this.position.entry; if (!entry) return;
    const long = this.position.amt > 0;
    const profitPct = long ? (this.m.price - entry) / entry : (entry - this.m.price) / entry;
    if (profitPct < config.trailTriggerPct / 100) return;
    // 浮盈达标：把止损提至保本价 + 一半浮盈（锁住利润）
    const newStop = long
      ? entry + (this.m.price - entry) * 0.5
      : entry - (entry - this.m.price) * 0.5;
    if (this.trailingStop !== null) {
      if (long && newStop <= this.trailingStop) return;
      if (!long && newStop >= this.trailingStop) return;
    }
    // 撤掉旧止损止盈，重提一对（止损上移，止盈不变）
    try {
      await this.ex.cancelAll();
      const stopSide = long ? 'SELL' : 'BUY';
      const stopPx = this.ex.roundPrice(newStop);
      await this.ex.placeOrder({ side: stopSide, type: 'STOP_MARKET', stopPrice: stopPx, closePosition: true, clientOrderId: this.risk.newClientId('tsl') });
      this.trailingStop = stopPx;
      this.note('追踪止盈：止损提至 ' + stopPx);
    } catch (e) { this.note('追踪止盈失败：' + e.message); }
  }
  status() {
    return {
      running: this.running, pauseNew: this.pauseNew,
      symbol: config.symbol, strategy: config.strategy, leverage: config.leverage,
      perTradeUsdt: config.perTradeUsdt, maxLossUsdt: config.maxLossUsdt,
      price: this.m.price, markPrice: this.m.markPrice,
      position: this.position, equity: this.equity,
      dailyRealized: this.dailyRealized,
      circuitBroken: this.risk.circuitBroken,
      cooldownUntil: this.risk.cooldownUntil,
      latencyMs: this.ex.latencyMs, wsReconnects: this.m.reconnects,
      imbalance: this.m.imbalance(10), atr1m: this.m.atr1m,
      lastSignal: this.lastSignal, log: this.log.slice(0, 30),
    };
  }
}

module.exports = { Engine };
