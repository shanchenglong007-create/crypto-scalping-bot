'use strict';
// 执行引擎：多仓并行 + 余额驱动 + 追踪止盈 + 紧急全平。
// 自动选币（默认）：同时订阅扫描列表里所有币的 WS 行情，每 500ms 扫一遍，
// 每个出信号的币都单独开一单，不用手动指定交易对；同一时间可同时持多个币的仓。
// 余额驱动：每单占用 perTradeUsdt（默认 10U）保证金，开单前实时查账户可用余额，
// 可用余额 ≥ 10U 就能开，余额用满为止（最多 MAX_CONCURRENT 个仓，默认 8 个）。
// 每单成交后立刻提交交易所服务端 STOP_MARKET 止损单与 TAKE_PROFIT_MARKET 止盈单
// （Algo 接口），本地断网/崩溃后交易所仍会执行。浮盈达标后把止损提到保本以上，
// 追踪只撤该单的止损 Algo 单，止盈单不动。
const fs = require('fs');
const path = require('path');
const { config } = require('./config');
const { evaluate } = require('./strategies');

// 运行状态持久化：点开始后写入 state.json，重启/部署后自动恢复上次状态，
// 不用再点开始；点暂停或紧急全平后写入停，重启后保持停。
const STATE_PATH = path.join(__dirname, '..', 'state.json');
function loadRunningState() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return !!j.running;
  } catch { return false; }
}
function saveRunningState(running) {
  try { fs.writeFileSync(STATE_PATH, JSON.stringify({ running: !!running, updatedAt: new Date().toISOString() })); } catch {}
}

class Engine {
  constructor(exchange, markets, risk) {
    this.ex = exchange;
    // markets: Map(symbol -> Market)，自动选币时为扫描列表，手动时只有 1 个
    this.markets = markets;
    this.risk = risk;
    this.running = false;      // 开始全自动实盘
    this.pauseNew = false;     // 暂停开新单，继续托管现有持仓
    // robotPositions: Map(symbol -> { amt, entry, liq, unRealized, leverage, sig, stopAlgoId, tpAlgoId, trailingStop })
    this.robotPositions = new Map();
    this.activeSymbol = null;  // 兼容字段：第一个机器人仓的币，没有持仓时为 null
    this.positions = [];       // 账户上所有非零持仓（含趋势组合等别的仓）
    this.position = { amt: 0, entry: 0, liq: 0, unRealized: 0 }; // 兼容字段：第一个机器人仓
    this.equity = 0;
    this.availableBalance = 0; // 账户可用余额（开单前实时查）
    this.lastBalanceAt = 0;
    this.dailyRealized = 0;
    this.lastSignal = null;
    this.lastNoBalanceAt = 0;  // 余额不足提示节流
    this.openOrders = [];
    this.entryOrderId = null;
    this.log = [];
    this.failUntil = {}; // symbol -> 时间戳，开仓失败后 60 秒内不再对该币重复下单（防日志刷屏）
    this._ticking = false; // tick 防重入：_open 要等 10 秒，500ms 一次的定时器会重叠跑
    this.opening = new Set(); // 正在开仓中的币，防同一币重复下单
    this.startedAt = Date.now();
  }
  marketFor(symbol) { return this.markets.get(symbol); }
  activeMarket() { return this.activeSymbol ? this.markets.get(this.activeSymbol) : null; }
  note(msg) {
    const line = new Date().toISOString() + ' ' + msg;
    this.log.unshift(line); if (this.log.length > 200) this.log.pop();
    console.log(line);
  }
  _usedMargin() {
    // 已用保证金 = 各机器人仓 |张数|×均价/杠杆（组合保证金下 accountInitialMargin 恒为 0，只能自己算）
    let used = 0;
    for (const pos of this.robotPositions.values()) {
      const lev = pos.leverage || config.leverage;
      used += Math.abs(pos.amt) * (pos.entry || 0) / lev;
    }
    return used;
  }
  async refreshBalance() {
    try {
      const b = await this.ex.getAvailableBalance();
      this.equity = b.equity || this.equity;
      this.availableBalance = Math.max(0, this.equity - this._usedMargin());
      this.lastBalanceAt = Date.now();
    } catch (e) { this.note('查可用余额失败：' + e.message); }
  }
  async sync() {
    try {
      this.positions = await this.ex.getAllPositions();
      // 机器人仓 = 扫描列表里有持仓的币；趋势组合的仓也在里面，只看不碰
      const mine = this.positions.filter((p) => this.markets.has(p.symbol));
      const seen = new Set();
      for (const p of mine) {
        seen.add(p.symbol);
        const prev = this.robotPositions.get(p.symbol) || {};
        const full = await this.ex.getPosition(p.symbol);
        this.robotPositions.set(p.symbol, {
          amt: full.amt, entry: full.entry, liq: full.liq, unRealized: full.unRealized,
          leverage: full.leverage, symbol: p.symbol,
          sig: prev.sig || null, stopAlgoId: prev.stopAlgoId || null,
          tpAlgoId: prev.tpAlgoId || null, trailingStop: prev.trailingStop ?? null,
        });
      }
      for (const sym of [...this.robotPositions.keys()]) {
        if (!seen.has(sym)) this.robotPositions.delete(sym);
      }
      const first = this.robotPositions.values().next().value;
      this.activeSymbol = first ? first.symbol : null;
      this.position = first ? { amt: first.amt, entry: first.entry, liq: first.liq, unRealized: first.unRealized } : { amt: 0, entry: 0, liq: 0, unRealized: 0 };
      this.openOrders = await this.ex.getOpenOrders();
      if (Date.now() - this.lastBalanceAt > 5000) await this.refreshBalance();
      else this.availableBalance = Math.max(0, this.equity - this._usedMargin());
      const acc = await this.ex.getDailyRealized();
      this.dailyRealized = acc;
      this.risk.setDailyRealized(acc);
    } catch (e) { this.note('对账失败：' + e.message); }
  }
  async start() {
    if (this.running) return;
    this.running = true; this.pauseNew = false; saveRunningState(true);
    this.note('开始全自动实盘：' + (config.autoSelect ? '自动选币（扫 ' + config.symbols.length + ' 个币）' : '手动 ' + config.symbol) + ' 策略=' + config.strategy + ' 杠杆=' + config.leverage + 'x 多仓并行（单笔 ' + config.perTradeUsdt + 'U，可用余额≥' + config.perTradeUsdt + 'U 就开，最多 ' + config.maxConcurrent + ' 个仓）统一账户');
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
  pause() { this.pauseNew = true; saveRunningState(false); this.note('暂停开新单，继续托管现有持仓'); }
  resumeNew() { this.pauseNew = false; if (!this.running) { this.running = true; saveRunningState(true); } this.note('恢复开新单'); }
  async emergencyClose() {
    // 一键核：撤全部挂单 + 市价全平机器人仓，1 秒清仓保命
    this.running = false; this.pauseNew = true; saveRunningState(false);
    this.note('紧急全平：撤销挂单并市价平仓');
    try { await this.ex.cancelAll(); } catch (e) { this.note('撤单失败：' + e.message); }
    await this.sync();
    for (const p of this.positions.filter((x) => this.markets.has(x.symbol))) {
      const side = p.amt > 0 ? 'SELL' : 'BUY';
      const cid = this.risk.newClientId('panic');
      await this.ex.placeOrder({ symbol: p.symbol, side, type: 'MARKET', quantity: Math.abs(p.amt), reduceOnly: true, positionSide: p.amt > 0 ? 'LONG' : 'SHORT', clientOrderId: cid }).catch((e) => this.note('全平 ' + p.symbol + ' 失败：' + e.message));
      this.note('已市价全平 ' + p.symbol + ' ' + p.amt);
    }
    this.robotPositions.clear();
    await this.sync();
  }
  async tick() {
    if (!this.running) return;
    if (this._ticking) return; // 上一轮还没跑完（开仓要等 10 秒），跳过本轮
    this._ticking = true;
    try { await this._tickInner(); } finally { this._ticking = false; }
  }
  async _tickInner() {
    // 追踪止盈 + 持仓保护对账：每个机器人仓单独处理
    await this._trailing();
    await this._ensureProtection();
    if (this.pauseNew) return;
    const gate = this.risk.canOpen();
    if (!gate.ok) { this.lastSignal = gate.why; return; }
    // 扫盘：所有行情攒够、出信号的币都列出来，按分数从高到低依次开
    const signals = [];
    for (const [sym, m] of this.markets) {
      if (!m.ready()) continue;
      if (this.robotPositions.has(sym)) continue; // 该币已有机器人仓，不重复开
      if ((this.failUntil[sym] || 0) > Date.now()) continue;
      const sig = evaluate(m, config.strategy);
      if (!sig) continue;
      signals.push({ sym, m, sig });
    }
    signals.sort((a, b) => (b.sig.score || 0) - (a.sig.score || 0));
    if (!signals.length) return;
    for (const s of signals) {
      if (this.robotPositions.size >= config.maxConcurrent) {
        this.lastSignal = '已达最大同时持仓 ' + config.maxConcurrent + ' 个，暂不开新单';
        break;
      }
      // 余额驱动：开单前实时查可用余额，≥ 单笔保证金才开
      await this.refreshBalance();
      if (this.availableBalance < config.perTradeUsdt) {
        this.lastSignal = '可用余额 ' + this.availableBalance.toFixed(2) + 'U 不足 ' + config.perTradeUsdt + 'U，暂不开新单';
        if (Date.now() - this.lastNoBalanceAt > 60000) {
          this.lastNoBalanceAt = Date.now();
          this.note(this.lastSignal);
        }
        break;
      }
      this.lastSignal = s.sym + ' ' + s.sig.reason + ' ' + s.sig.side + ' 分数 ' + (s.sig.score || 0).toFixed(2) + '（可用余额 ' + this.availableBalance.toFixed(2) + 'U）';
      await this._open(s.sig, s.m);
      await this.sync(); // 开完一单立刻对账，刷新持仓与余额
    }
  }
  async _open(sig, m) {
    const sym = m.symbolUpper;
    if (this.opening.has(sym)) return;
    this.opening.add(sym);
    try { await this._openInner(sig, m); } finally { this.opening.delete(sym); }
  }
  async _openInner(sig, m) {
    const sym = m.symbolUpper;
    // 下单前再对账一次：该币已有持仓就不重复开
    try {
      const live = await this.ex.getAllPositions();
      if (live.some((x) => x.symbol === sym)) { this.note(sym + ' 已有持仓，跳过'); return; }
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
      // 市价开仓：信号一到立刻成交，不挂单、不等 10 秒（用户要快）。
      // 代价是吃单手续费比挂单高一点（约 0.05% 对 0.02%，500U 名义约差 0.15U），
      // 换来的是秒级成交、多单并行不再排队等。
      const order = await this.ex.placeOrder({
        symbol: sym, side: sig.side, type: 'MARKET', quantity: qty, clientOrderId: cid,
      });
      this.entryOrderId = order.orderId;
      this.note(`市价开仓 ${sym} ${sig.side} ${qty}（${sig.reason}）`);
      await this._afterFill(sig, qty, price, m);
    } catch (e) {
      this.failUntil[sym] = Date.now() + 60000;
      this.note(sym + ' 开仓失败：' + e.message + '（60 秒内不再试该币）');
    } finally {
      this.risk.inFlight = false;
    }
  }
  // 持仓保护对账：每个机器人仓缺服务端止损/止盈单时立刻补交
  async _ensureProtection() {
    for (const [sym, pos] of this.robotPositions) {
      const hasStop = this.openOrders.some((o) => o.symbol === sym && (o.type === 'STOP_MARKET' || o.type === 'STOP'));
      const hasTake = this.openOrders.some((o) => o.symbol === sym && (o.type === 'TAKE_PROFIT_MARKET' || o.type === 'TAKE_PROFIT'));
      if (hasStop && hasTake) continue;
      const sig = pos.sig || { stopPct: 0.002, takePct: 0.006 }; // 让利润奔跑：默认止盈 3 倍止损
      const entry = pos.entry; if (!entry) continue;
      const long = pos.amt > 0;
      const stopPx = this.ex.roundPrice(long ? entry * (1 - sig.stopPct) : entry * (1 + sig.stopPct), sym);
      const takePx = this.ex.roundPrice(long ? entry * (1 + sig.takePct) : entry * (1 - sig.takePct), sym);
      const stopSide = long ? 'SELL' : 'BUY';
      const ps = long ? 'LONG' : 'SHORT';
      try {
        if (!hasStop) {
          const r = await this.ex.placeConditionalOrder({ symbol: sym, side: stopSide, type: 'STOP_MARKET', stopPrice: stopPx, closePosition: true, positionSide: ps, clientOrderId: this.risk.newClientId('sl') });
          if (r && r.algoId) pos.stopAlgoId = r.algoId;
        }
        if (!hasTake) {
          const r = await this.ex.placeConditionalOrder({ symbol: sym, side: stopSide, type: 'TAKE_PROFIT_MARKET', stopPrice: takePx, closePosition: true, positionSide: ps, clientOrderId: this.risk.newClientId('tp') });
          if (r && r.algoId) pos.tpAlgoId = r.algoId;
        }
        this.note(`${sym} 已补交服务端止损 ${stopPx} / 止盈 ${takePx}`);
      } catch (e) {
        if (String(e.message).includes('-4130')) { await this.sync(); this.note(sym + ' 保护单已存在（-4130），不再重复提交'); }
        else this.note(sym + ' 补交保护单失败：' + e.message);
      }
    }
  }
  async _afterFill(sig, qty, refPrice, m) {
    // 成交后立刻提交服务端硬止损 + 止盈（closePosition，本地断网仍有效）
    const sym = m.symbolUpper;
    await this.sync();
    const pos = this.positions.find((p) => p.symbol === sym);
    if (!pos || pos.amt === 0) { this.note(sym + ' 成交后对账无持仓，可能未成交'); return; }
    const full = await this.ex.getPosition(sym);
    const entry = full.entry || refPrice;
    const long = full.amt > 0;
    const stopPx = this.ex.roundPrice(long ? entry * (1 - sig.stopPct) : entry * (1 + sig.stopPct), sym);
    const takePx = this.ex.roundPrice(long ? entry * (1 + sig.takePct) : entry * (1 - sig.takePct), sym);
    const stopSide = long ? 'SELL' : 'BUY';
    // 对账循环可能已经补交过保护单，先查再下，重复提交会报 -4130
    const hasStop = this.openOrders.some((o) => o.symbol === sym && (o.type === 'STOP_MARKET' || o.type === 'STOP'));
    const hasTake = this.openOrders.some((o) => o.symbol === sym && (o.type === 'TAKE_PROFIT_MARKET' || o.type === 'TAKE_PROFIT'));
    const sl = hasStop ? null : await this.ex.placeConditionalOrder({ symbol: sym, side: stopSide, type: 'STOP_MARKET', stopPrice: stopPx, closePosition: true, positionSide: long ? 'LONG' : 'SHORT', clientOrderId: this.risk.newClientId('sl') });
    const tp = hasTake ? null : await this.ex.placeConditionalOrder({ symbol: sym, side: stopSide, type: 'TAKE_PROFIT_MARKET', stopPrice: takePx, closePosition: true, positionSide: long ? 'LONG' : 'SHORT', clientOrderId: this.risk.newClientId('tp') });
    this.robotPositions.set(sym, {
      amt: full.amt, entry, liq: full.liq, unRealized: full.unRealized, leverage: full.leverage,
      symbol: sym, sig, stopAlgoId: sl && sl.algoId ? sl.algoId : null,
      tpAlgoId: tp && tp.algoId ? tp.algoId : null, trailingStop: null,
    });
    this.note(`${sym} 已提交服务端止损 ${stopPx} / 止盈 ${takePx}（仓 ${full.amt} @${entry}）`);
  }
  async _trailing() {
    for (const [sym, pos] of this.robotPositions) {
      const m = this.markets.get(sym);
      if (!m || pos.amt === 0 || m.price <= 0) continue;
      const entry = pos.entry; if (!entry) continue;
      const long = pos.amt > 0;
      const profitPct = long ? (m.price - entry) / entry : (entry - m.price) / entry;
      if (profitPct < config.trailTriggerPct / 100) continue;
      // 浮盈达标：把止损提至保本价 + 一半浮盈（锁住利润）
      const newStop = long
        ? entry + (m.price - entry) * 0.5
        : entry - (entry - m.price) * 0.5;
      if (pos.trailingStop !== null) {
        if (long && newStop <= pos.trailingStop) continue;
        if (!long && newStop >= pos.trailingStop) continue;
      }
      // 只撤该单的止损 Algo 单（按 algoId），止盈单不动
      try {
        if (pos.stopAlgoId) {
          await this.ex.cancelAlgoOrder(pos.stopAlgoId);
        } else {
          await this.ex.cancelAlgoOrders(sym);
        }
        const stopSide = long ? 'SELL' : 'BUY';
        const stopPx = this.ex.roundPrice(newStop, sym);
        const r = await this.ex.placeConditionalOrder({ symbol: sym, side: stopSide, type: 'STOP_MARKET', stopPrice: stopPx, closePosition: true, positionSide: long ? 'LONG' : 'SHORT', clientOrderId: this.risk.newClientId('tsl') });
        pos.trailingStop = stopPx;
        if (r && r.algoId) pos.stopAlgoId = r.algoId;
        this.note('追踪止盈：' + sym + ' 止损提至 ' + stopPx);
      } catch (e) {
        // -2011 表示要撤的止损单已经没了（仓已被止盈/止损平掉），不是故障，不刷日志
        if (!String(e.message).includes('-2011')) this.note('追踪止盈失败 ' + sym + '：' + e.message);
      }
    }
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
      maxConcurrent: config.maxConcurrent,
      price: m ? m.price : 0, markPrice: m ? m.markPrice : 0,
      position: this.position, positions: this.positions,
      robotPositions: [...this.robotPositions.values()].map((p) => ({
        symbol: p.symbol, amt: p.amt, entry: p.entry, liq: p.liq,
        unRealized: p.unRealized, leverage: p.leverage,
      })),
      equity: this.equity, availableBalance: this.availableBalance,
      dailyRealized: this.dailyRealized,
      circuitBroken: this.risk.circuitBroken,
      cooldownUntil: this.risk.cooldownUntil,
      latencyMs: this.ex.latencyMs, wsReconnects: [...this.markets.values()].reduce((a, x) => a + x.reconnects, 0),
      imbalance: m ? m.imbalance(10) : 0, atr1m: m ? m.atr1m : 0,
      lastSignal: this.lastSignal, log: this.log.slice(0, 30),
    };
  }
}

module.exports = { Engine, loadRunningState, saveRunningState };
