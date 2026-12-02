'use strict';
// 执行引擎：状态机 + 订单生命周期 + 追踪止盈 + 紧急全平。
// 自动选币（默认）：同时订阅扫描列表里所有币的 WS 行情，每 500ms 扫一遍，
// 哪个币出信号、信号分数最高就开哪个，不用手动指定交易对。
// 手动指定当备用：AUTO_SELECT=false 时只看 config.symbol 那一个币。
// 同一时间只持一个机器人仓、只发一个在途订单（幂等）。开仓成交后立刻提交
// 交易所服务端 STOP_MARKET 止损单与 TAKE_PROFIT_MARKET 止盈单，
// 本地断网/崩溃后交易所仍会执行。浮盈达标后把止损提到保本以上。
const { config } = require('./config');
const { evaluate } = require('./strategies');

class Engine {
  constructor(exchange, markets, risk) {
    this.ex = exchange;
    // markets: Map(symbol -> Market)，自动选币时为扫描列表，手动时只有 1 个
    this.markets = markets;
    this.risk = risk;
    this.running = false;      // 开始全自动实盘
    this.pauseNew = false;     // 暂停开新单，继续托管现有持仓
    this.activeSymbol = null;  // 当前机器人持仓的币，没有持仓时为 null
    this.positions = [];       // 账户上所有非零持仓（含趋势组合等别的仓）
    this.position = { amt: 0, entry: 0, liq: 0, unRealized: 0 }; // 当前机器人仓
    this.equity = 0;
    this.dailyRealized = 0;
    this.lastSignal = null;
    this.openOrders = [];
    this.trailingStop = null;  // 已提至保本以上的追踪止损价
    this.entryOrderId = null;
    this.log = [];
    this.failUntil = {}; // symbol -> 时间戳，开仓失败后 60 秒内不再对该币重复下单（防日志刷屏）
    this.openSig = null; // 开仓用的信号（含止损止盈距离），用于补交服务端保护单
    this.startedAt = Date.now();
  }
  marketFor(symbol) { return this.markets.get(symbol); }
  activeMarket() { return this.activeSymbol ? this.markets.get(this.activeSymbol) : null; }
  note(msg) {
    const line = new Date().toISOString() + ' ' + msg;
    this.log.unshift(line); if (this.log.length > 200) this.log.pop();
    console.log(line);
  }
  async sync() {
    try {
      this.positions = await this.ex.getAllPositions();
      // 机器人仓 = 扫描列表里有持仓的币；趋势组合的仓也在里面，只看不碰
      const mine = this.positions.find((p) => this.markets.has(p.symbol));
      if (mine) {
        this.activeSymbol = mine.symbol;
        const full = await this.ex.getPosition(mine.symbol);
        this.position = full;
      } else {
        this.activeSymbol = null;
        this.position = { amt: 0, entry: 0, liq: 0, unRealized: 0 };
      }
      this.openOrders = await this.ex.getOpenOrders();
      const acc = await this.ex.getDailyRealized();
      this.dailyRealized = acc;
      this.risk.setDailyRealized(acc);
    } catch (e) { this.note('对账失败：' + e.message); }
  }
  async start() {
    if (this.running) return;
    this.running = true; this.pauseNew = false;
    this.note('开始全自动实盘：' + (config.autoSelect ? '自动选币（扫 ' + config.symbols.length + ' 个币）' : '手动 ' + config.symbol) + ' 策略=' + config.strategy + ' 杠杆=' + config.leverage + 'x 统一账户');
  }
  async applyConfig(cfg) {
    // 参数保存后立即生效，不用重启：策略/杠杆/单笔/止损/熔断都读内存配置。
    // 只有交易对（自动/手动切换）要重启才生效，因为要重订行情。
    config.strategy = cfg.strategy;
    config.leverage = cfg.leverage;
    config.perTradeUsdt = cfg.perTradeUsdt;
    config.maxLossUsdt = cfg.maxLossUsdt;
    config.dailyMaxLossUsdt = cfg.dailyMaxLossUsdt;
    for (const sym of config.symbols) {
      await this.ex._rest('POST', '/papi/v1/um/leverage', { symbol: sym, leverage: cfg.leverage }, true).catch(() => {});
    }
    this.note(`参数已即时生效：策略=${cfg.strategy} 杠杆=${cfg.leverage}x 单笔=${cfg.perTradeUsdt}U 单笔止损=${cfg.maxLossUsdt}U 熔断=${cfg.dailyMaxLossUsdt}U`);
  }
  pause() { this.pauseNew = true; this.note('暂停开新单，继续托管现有持仓'); }
  resumeNew() { this.pauseNew = false; this.note('恢复开新单'); }
  async emergencyClose() {
    // 一键核：撤全部挂单 + 市价全平机器人仓，1 秒清仓保命
    this.running = false; this.pauseNew = true;
    this.note('紧急全平：撤销挂单并市价平仓');
    try { await this.ex.cancelAll(); } catch (e) { this.note('撤单失败：' + e.message); }
    await this.sync();
    for (const p of this.positions.filter((x) => this.markets.has(x.symbol))) {
      const side = p.amt > 0 ? 'SELL' : 'BUY';
      const cid = this.risk.newClientId('panic');
      await this.ex.placeOrder({ symbol: p.symbol, side, type: 'MARKET', quantity: Math.abs(p.amt), reduceOnly: true, positionSide: p.amt > 0 ? 'LONG' : 'SHORT', clientOrderId: cid }).catch((e) => this.note('全平 ' + p.symbol + ' 失败：' + e.message));
      this.note('已市价全平 ' + p.symbol + ' ' + p.amt);
    }
    await this.sync();
  }
  async tick() {
    if (!this.running) return;
    // 追踪止盈：浮盈达标后把止损提至保本以上（只管当前机器人仓）
    await this._trailing();
    // 持仓保护对账：有仓缺止损/止盈单就补交
    await this._ensureProtection();
    if (this.pauseNew) return;
    if (this.position.amt !== 0) return; // 同一时间只持一个机器人仓
    const gate = this.risk.canOpen();
    if (!gate.ok) { this.lastSignal = gate.why; return; }
    // 扫盘选币：所有行情攒够的币都算信号，分数最高的胜出；刚开仓失败的币 60 秒内跳过
    let best = null;
    for (const [sym, m] of this.markets) {
      if (!m.ready()) continue;
      if ((this.failUntil[sym] || 0) > Date.now()) continue;
      const sig = evaluate(m, config.strategy);
      if (!sig) continue;
      const score = sig.score || 0;
      if (!best || score > best.sig.score) best = { sym, m, sig };
    }
    if (!best) return;
    this.lastSignal = best.sym + ' ' + best.sig.reason + ' ' + best.sig.side + ' 分数 ' + (best.sig.score || 0).toFixed(2);
    await this._open(best.sig, best.m);
  }
  async _open(sig, m) {
    const sym = m.symbolUpper;
    // 下单前再对账一次：扫描列表里已有任何持仓就不开新单（防对账失败时误判为空仓）
    try {
      const live = await this.ex.getAllPositions();
      if (live.some((x) => this.markets.has(x.symbol))) { this.note('下单前对账发现已有持仓，放弃开新单'); return; }
    } catch {}
    const price = m.price;
    const qty = this.risk.sizeFor(price, sig.stopPct, this.ex, sym);
    if (!qty || qty <= 0) {
      this.failUntil[sym] = Date.now() + 60000;
      this.note(`${sym} 开仓量为 0，放弃（价 ${price} 止损 ${(sig.stopPct * 100).toFixed(2)}% 单笔 ${config.perTradeUsdt}U 杠杆 ${config.leverage}x，60 秒内不再试该币）`);
      return;
    }
    const cid = this.risk.newClientId('open');
    if (!cid) return;
    this.risk.inFlight = true;
    try {
      // 优先 Post-Only/Maker 挂单：买在 bestBid，卖在 bestAsk，GTX 不吃单
      const limitPx = this.ex.roundPrice(sig.side === 'BUY' ? m.bestBid() : m.bestAsk(), sym);
      const order = await this.ex.placeOrder({
        symbol: sym, side: sig.side, type: 'LIMIT', quantity: qty, price: limitPx,
        timeInForce: 'GTX', clientOrderId: cid,
      });
      this.entryOrderId = order.orderId;
      this.note(`挂单开仓 ${sym} ${sig.side} ${qty} @${limitPx}（${sig.reason}）`);
      // 10 秒未成交则撤单，避免挂单悬在盘口
      await new Promise((r) => setTimeout(r, 10000));
      const orders = await this.ex.getOpenOrders(sym);
      const still = orders.find((o) => String(o.orderId) === String(order.orderId));
      if (still) { await this.ex.cancelAll(sym); this.note(sym + ' 挂单 10 秒未成交，已撤单'); return; }
      await this._afterFill(sig, qty, price, m);
    } catch (e) {
      this.failUntil[sym] = Date.now() + 60000;
      this.note(sym + ' 开仓失败：' + e.message + '（60 秒内不再试该币）');
    } finally {
      this.risk.inFlight = false;
    }
  }
  // 持仓保护对账：有仓但缺服务端止损/止盈单时立刻补交（如下单时条件单失败、或重启后仓还在单没了）
  async _ensureProtection() {
    if (this.position.amt === 0 || !this.activeSymbol) return;
    const sym = this.activeSymbol;
    const hasStop = this.openOrders.some((o) => o.symbol === sym && (o.type === 'STOP_MARKET' || o.type === 'STOP'));
    const hasTake = this.openOrders.some((o) => o.symbol === sym && (o.type === 'TAKE_PROFIT_MARKET' || o.type === 'TAKE_PROFIT'));
    if (hasStop && hasTake) return;
    const sig = this.openSig || { stopPct: 0.002, takePct: 0.003 };
    const entry = this.position.entry; if (!entry) return;
    const long = this.position.amt > 0;
    const stopPx = this.ex.roundPrice(long ? entry * (1 - sig.stopPct) : entry * (1 + sig.stopPct), sym);
    const takePx = this.ex.roundPrice(long ? entry * (1 + sig.takePct) : entry * (1 - sig.takePct), sym);
    const stopSide = long ? 'SELL' : 'BUY';
    const ps = long ? 'LONG' : 'SHORT';
    try {
      if (!hasStop) await this.ex.placeConditionalOrder({ symbol: sym, side: stopSide, type: 'STOP_MARKET', stopPrice: stopPx, closePosition: true, positionSide: ps, clientOrderId: this.risk.newClientId('sl') });
      if (!hasTake) await this.ex.placeConditionalOrder({ symbol: sym, side: stopSide, type: 'TAKE_PROFIT_MARKET', stopPrice: takePx, closePosition: true, positionSide: ps, clientOrderId: this.risk.newClientId('tp') });
      this.note(`${sym} 已补交服务端止损 ${stopPx} / 止盈 ${takePx}`);
    } catch (e) { this.note(sym + ' 补交保护单失败：' + e.message); }
  }
  async _afterFill(sig, qty, refPrice, m) {
    // 成交后立刻提交服务端硬止损 + 止盈（closePosition，本地断网仍有效）
    const sym = m.symbolUpper;
    await this.sync();
    const pos = this.positions.find((p) => p.symbol === sym);
    if (!pos || pos.amt === 0) { this.note(sym + ' 成交后对账无持仓，可能未成交'); return; }
    this.activeSymbol = sym;
    const full = await this.ex.getPosition(sym);
    this.position = full;
    const entry = full.entry || refPrice;
    const long = full.amt > 0;
    this.openSig = sig;
    const stopPx = this.ex.roundPrice(long ? entry * (1 - sig.stopPct) : entry * (1 + sig.stopPct), sym);
    const takePx = this.ex.roundPrice(long ? entry * (1 + sig.takePct) : entry * (1 - sig.takePct), sym);
    const stopSide = long ? 'SELL' : 'BUY';
    await this.ex.placeConditionalOrder({ symbol: sym, side: stopSide, type: 'STOP_MARKET', stopPrice: stopPx, closePosition: true, positionSide: long ? 'LONG' : 'SHORT', clientOrderId: this.risk.newClientId('sl') });
    await this.ex.placeConditionalOrder({ symbol: sym, side: stopSide, type: 'TAKE_PROFIT_MARKET', stopPrice: takePx, closePosition: true, positionSide: long ? 'LONG' : 'SHORT', clientOrderId: this.risk.newClientId('tp') });
    this.trailingStop = null;
    this.note(`${sym} 已提交服务端止损 ${stopPx} / 止盈 ${takePx}（仓 ${full.amt} @${entry}）`);
  }
  async _trailing() {
    const m = this.activeMarket();
    if (!m || this.position.amt === 0 || m.price <= 0) return;
    const entry = this.position.entry; if (!entry) return;
    const long = this.position.amt > 0;
    const profitPct = long ? (m.price - entry) / entry : (entry - m.price) / entry;
    if (profitPct < config.trailTriggerPct / 100) return;
    // 浮盈达标：把止损提至保本价 + 一半浮盈（锁住利润）
    const newStop = long
      ? entry + (m.price - entry) * 0.5
      : entry - (entry - m.price) * 0.5;
    if (this.trailingStop !== null) {
      if (long && newStop <= this.trailingStop) return;
      if (!long && newStop >= this.trailingStop) return;
    }
    // 撤掉旧止损止盈，重提一对（止损上移，止盈不变）
    try {
      await this.ex.cancelAll(this.activeSymbol);
      const stopSide = long ? 'SELL' : 'BUY';
      const stopPx = this.ex.roundPrice(newStop, this.activeSymbol);
      await this.ex.placeConditionalOrder({ symbol: this.activeSymbol, side: stopSide, type: 'STOP_MARKET', stopPrice: stopPx, closePosition: true, positionSide: long ? 'LONG' : 'SHORT', clientOrderId: this.risk.newClientId('tsl') });
      this.trailingStop = stopPx;
      this.note('追踪止盈：' + this.activeSymbol + ' 止损提至 ' + stopPx);
    } catch (e) { this.note('追踪止盈失败：' + e.message); }
  }
  status() {
    const m = this.activeMarket();
    const syms = [...this.markets.values()].map((x) => ({
      symbol: x.symbolUpper, price: x.price, ready: x.ready(),
      imbalance: Number(x.imbalance(10).toFixed(2)), atr1m: x.atr1m,
    }));
    return {
      running: this.running, pauseNew: this.pauseNew,
      autoSelect: config.autoSelect,
      symbol: config.autoSelect ? 'AUTO' : config.symbol,
      activeSymbol: this.activeSymbol,
      symbols: syms,
      strategy: config.strategy, leverage: config.leverage,
      perTradeUsdt: config.perTradeUsdt, maxLossUsdt: config.maxLossUsdt,
      dailyMaxLossUsdt: config.dailyMaxLossUsdt,
      price: m ? m.price : 0, markPrice: m ? m.markPrice : 0,
      position: this.position, positions: this.positions, equity: this.equity,
      dailyRealized: this.dailyRealized,
      circuitBroken: this.risk.circuitBroken,
      cooldownUntil: this.risk.cooldownUntil,
      latencyMs: this.ex.latencyMs, wsReconnects: [...this.markets.values()].reduce((a, x) => a + x.reconnects, 0),
      imbalance: m ? m.imbalance(10) : 0, atr1m: m ? m.atr1m : 0,
      lastSignal: this.lastSignal, log: this.log.slice(0, 30),
    };
  }
}

module.exports = { Engine };
