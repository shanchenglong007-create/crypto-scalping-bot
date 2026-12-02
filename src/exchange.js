'use strict';
// Binance 合约实盘 REST（签名）+ WS 公共流 + 用户数据流。
// 走统一账户 Portfolio Margin API（papi.binance.com）：这把 Key 开了统一账户交易，
// 币安不给它开 FAPI 的 Enable Futures（FAQ：开通统一账户/Portfolio Margin 后，
// FAPI 合约权限开不了），但 PAPI 的 UM 接口是通的（实测 /papi/v1/account 200）。
// 注意：统一账户是组合保证金（全仓模式），没有逐仓切换；风控靠按止损距离算张数、
// 服务端止损止盈、单日熔断来兜底。
// 只在启动时用 REST 拉合约规格与账户对账；行情与执行信号全走 WS。
// 密钥只放内存，不写日志、不写文件。提现/划转类接口一律不调用。
const crypto = require('crypto');
const https = require('https');
const WebSocket = require('ws');
const { config } = require('./config');

function sign(query, secret) {
  return crypto.createHmac('sha256', secret).update(query).digest('hex');
}

function rest(method, path, params = {}, signed = false, base, timeOffset) {
  return new Promise((resolve, reject) => {
    let qs = new URLSearchParams(params).toString();
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (signed) {
      // 用币安服务器时间签名，避免本机时钟漂移报 -1021
      qs += (qs ? '&' : '') + 'timestamp=' + (Date.now() + (timeOffset || 0));
      qs += '&signature=' + sign(qs, config.apiSecret);
      headers['X-MBX-APIKEY'] = config.apiKey;
    }
    const t0 = Date.now();
    const req = https.request((base || config.restBase) + path + (qs ? '?' + qs : ''), { method, headers, timeout: 10000 }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let body; try { body = JSON.parse(data); } catch { body = data; }
        if (res.statusCode >= 400) return reject(new Error('REST ' + res.statusCode + ' ' + path + ' ' + JSON.stringify(body).slice(0, 300)));
        resolve({ body, latencyMs: Date.now() - t0 });
      });
    });
    req.on('timeout', () => req.destroy(new Error('REST timeout ' + path)));
    req.on('error', reject);
    req.end();
  });
}

class Exchange {
  constructor() {
    this.symbolInfos = {}; // symbol -> {stepSize, tickSize, minQty, maxQty, minNotional}
    this.listenKey = null;
    this.latencyMs = null;
    this.hedgeMode = false;
    this.timeOffset = 0;
  }
  symbolInfo(symbol) { return this.symbolInfos[(symbol || config.symbol).toUpperCase()]; }
  async loadSymbolInfo(symbols) {
    const list = Array.isArray(symbols) ? symbols : [symbols || config.symbol];
    const { body } = await this._rest('GET', '/fapi/v1/exchangeInfo', {}, false, config.publicBase);
    for (const symbol of list) {
      const s = (body.symbols || []).find((x) => x.symbol === symbol && x.contractType === 'PERPETUAL');
      if (!s) { console.log('跳过 ' + symbol + '：币安没有该永续合约'); continue; }
      const lot = s.filters.find((f) => f.filterType === 'LOT_SIZE');
      const price = s.filters.find((f) => f.filterType === 'PRICE_FILTER');
      const notional = s.filters.find((f) => f.filterType === 'MIN_NOTIONAL');
      this.symbolInfos[symbol] = {
        stepSize: Number(lot.stepSize), tickSize: Number(price.tickSize),
        minQty: Number(lot.minQty), maxQty: Number(lot.maxQty),
        minNotional: notional ? Number(notional.notional) : 5,
        pricePrecision: s.pricePrecision, quantityPrecision: s.quantityPrecision,
      };
    }
    return this.symbolInfos;
  }
  roundQty(q, symbol) {
    const info = this.symbolInfo(symbol); if (!info || !Number.isFinite(q)) return 0;
    // 必须按 quantityPrecision 定死小数位，否则 0.059000000000000004 这类浮点尾巴会报 -1111
    return Number((Math.floor(q / info.stepSize) * info.stepSize).toFixed(info.quantityPrecision));
  }
  roundPrice(p, symbol) {
    const info = this.symbolInfo(symbol); if (!info || !Number.isFinite(p)) return p;
    return Number((Math.floor(p / info.tickSize) * info.tickSize).toFixed(info.pricePrecision));
  }
  async syncTime() {
    try {
      const { body } = await this._rest('GET', '/fapi/v1/time', {}, false, config.publicBase);
      this.timeOffset = Number(body.serverTime || 0) - Date.now();
      if (Math.abs(this.timeOffset) > 1000) console.log('时钟偏差 ' + this.timeOffset + 'ms，已按币安服务器时间对齐');
    } catch {}
  }
  _rest(method, path, params = {}, signed = false, base) { return rest(method, path, params, signed, base, this.timeOffset); }
  async selfCheck() {
    // 1. 公共连通 2. API Key 有效 3. 账户权益 4. 杠杆
    // PAPI 统一账户没有逐仓切换（组合保证金全仓模式），只设杠杆。
    await this.syncTime();
    const t = await this._rest('GET', '/fapi/v1/time', {}, false, config.publicBase);
    this.latencyMs = t.latencyMs;
    const acct = await this._rest('GET', '/papi/v1/account', {}, true);
    const equity = Number(acct.body.accountEquity || 0);
    const acc = await this._rest('GET', '/papi/v1/um/account', {}, true);
    const positions = (acc.body.positions || []).filter((p) => Number(p.positionAmt) !== 0);
    // 持仓模式：账户若是双向持仓（Hedge），下单必须带 positionSide，否则报 -4061。
    // 先尝试切回单向持仓；有持仓时币安不让切，切失败就保持双向，下单时带 positionSide。
    try {
      const dual = await this._rest('GET', '/papi/v1/um/positionSide/dual', {}, true);
      this.hedgeMode = !!dual.body.dualSidePosition;
      if (this.hedgeMode) {
        await this._rest('POST', '/papi/v1/um/positionSide/dual', { dualSidePosition: 'false' }, true);
        this.hedgeMode = false;
        console.log('持仓模式已切回单向持仓');
      }
    } catch (e) {
      console.log('持仓模式保持双向（有持仓时切不了单向），下单将带 positionSide：' + e.message);
    }
    // 扫描列表里的币逐个设杠杆
    for (const sym of config.symbols) {
      await this._rest('POST', '/papi/v1/um/leverage', { symbol: sym, leverage: config.leverage }, true).catch((e) => {
        console.log('设杠杆跳过 ' + sym + '：' + e.message);
      });
    }
    return { serverTime: t.body.serverTime, equity, positions };
  }
  // 条件单（止损/止盈）：普通 um/order 下 STOP_MARKET 报 -1116；旧 conditional 接口
  // 已于 2026-04-28 下线（404），现用 Algo 接口 POST /papi/v1/um/algo/order，
  // 参数是 algoType=CONDITIONAL + type + triggerPrice + closePosition + clientAlgoId。
  // 2026-12-02 实测：ETH 止损 1672.03 / 止盈 1677.05 下单成功，algoStatus NEW。
  async placeConditionalOrder(o) {
    const p = { symbol: o.symbol || config.symbol, side: o.side, algoType: 'CONDITIONAL', type: o.type, triggerPrice: String(o.stopPrice), closePosition: o.closePosition ? 'true' : 'false', clientAlgoId: o.clientOrderId, recvWindow: 10000 };
    if (this.hedgeMode) p.positionSide = o.positionSide || (o.side === 'BUY' ? 'LONG' : 'SHORT');
    const { body } = await this._rest('POST', '/papi/v1/um/algo/order', p, true);
    return body;
  }
  async getOpenAlgoOrders(symbol) {
    const { body } = await this._rest('GET', '/papi/v1/um/algo/openAlgoOrders', symbol ? { symbol } : {}, true);
    return (body || []).map((x) => ({ symbol: x.symbol, type: x.orderType, side: x.side, triggerPrice: x.triggerPrice, algoStatus: x.algoStatus, algoId: x.algoId }));
  }
  // 账户权益：/papi/v1/account 的 accountEquity。注意两个坑（2026-12-02 实测）：
  // ① /papi/v1/um/account 根本没有 availableBalance/walletBalance 字段；
  // ② /papi/v1/account 的 totalAvailableBalance 恒等于权益、accountInitialMargin 恒为 0，
  // 都不能直接当可用余额。可用余额由引擎按 权益 - 各仓已用保证金（|张数|×均价/杠杆）算。
  async getAvailableBalance() {
    const { body } = await this._rest('GET', '/papi/v1/account', {}, true);
    return { equity: Number(body.accountEquity || 0) };
  }
  async cancelAlgoOrder(algoId) {
    await this._rest('DELETE', '/papi/v1/um/algo/order', { algoId }, true);
    return { ok: true };
  }
  async cancelAlgoOrders(symbol) {
    const syms = symbol ? [symbol] : config.symbols;
    for (const sym of syms) {
      await this._rest('DELETE', '/papi/v1/um/algo/allOpenOrders', { symbol: sym }, true).catch(() => {});
    }
    return { ok: true };
  }
  async placeOrder(o) {
    // o: {symbol, side, type, quantity, price?, stopPrice?, closePosition?, timeInForce?, reduceOnly?, clientOrderId, positionSide?}
    const p = { symbol: o.symbol || config.symbol, side: o.side, type: o.type, quantity: o.quantity, newClientOrderId: o.clientOrderId, recvWindow: 10000 };
    if (this.hedgeMode) {
      // 双向持仓：开仓 BUY=做多、SELL=做空；平仓/止损止盈必须带所平仓位的方向
      p.positionSide = o.positionSide || (o.side === 'BUY' ? 'LONG' : 'SHORT');
    }
    if (o.price != null) p.price = o.price;
    if (o.stopPrice != null) p.stopPrice = o.stopPrice;
    if (o.closePosition) p.closePosition = 'true';
    if (o.timeInForce) p.timeInForce = o.timeInForce;
    if (o.reduceOnly) p.reduceOnly = 'true';
    const { body } = await this._rest('POST', '/papi/v1/um/order', p, true);
    return body;
  }
  async cancelAll(symbol) {
    // 不传 symbol 时逐个取消扫描列表里各币的挂单（PAPI 要求带 symbol）；
    // 条件单（止损/止盈）是 Algo 单，要另外调 algo/allOpenOrders 取消
    const syms = symbol ? [symbol] : config.symbols;
    for (const sym of syms) {
      await this._rest('DELETE', '/papi/v1/um/allOpenOrders', { symbol: sym }, true).catch(() => {});
      await this._rest('DELETE', '/papi/v1/um/algo/allOpenOrders', { symbol: sym }, true).catch(() => {});
    }
    return { ok: true };
  }
  async getPosition(symbol) {
    const sym = symbol || config.symbol;
    const { body } = await this._rest('GET', '/papi/v1/um/positionRisk', { symbol: sym }, true);
    const p = (body || []).find((x) => x.symbol === sym) || {};
    return { symbol: sym, amt: Number(p.positionAmt || 0), entry: Number(p.entryPrice || 0), liq: Number(p.liquidationPrice || 0), unRealized: Number(p.unRealizedProfit || 0), leverage: Number(p.leverage || 0) };
  }
  async getAllPositions() {
    const { body } = await this._rest('GET', '/papi/v1/um/account', {}, true);
    return (body.positions || []).filter((p) => Number(p.positionAmt) !== 0).map((p) => ({
      symbol: p.symbol, amt: Number(p.positionAmt || 0), entry: Number(p.entryPrice || 0),
      liq: 0, unRealized: Number(p.unrealizedProfit || 0), leverage: Number(p.leverage || 0),
    }));
  }
  async getOpenOrders(symbol) {
    const { body } = await this._rest('GET', '/papi/v1/um/openOrders', symbol ? { symbol } : {}, true);
    const regular = body || [];
    let algo = [];
    try { algo = await this.getOpenAlgoOrders(symbol); } catch {}
    return regular.concat(algo);
  }
  async getDailyRealized() {
    // 当日已实现盈亏（incomeType=REALIZED_PNL），用于熔断
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const { body } = await this._rest('GET', '/papi/v1/um/income', { incomeType: 'REALIZED_PNL', startTime: start.getTime(), limit: 100 }, true);
    return (body || []).reduce((s, x) => s + Number(x.income || 0), 0);
  }
  // 用户数据流：订单成交、仓位变化。listenKey 每 30 分钟续租一次。
  async startUserStream(onEvent) {
    const { body } = await this._rest('POST', '/papi/v1/listenKey', {}, true);
    this.listenKey = body.listenKey;
    const ws = new WebSocket(config.wsBase + '/ws/' + this.listenKey);
    ws.on('message', (d) => { try { onEvent(JSON.parse(d.toString())); } catch {} });
    ws.on('error', () => {});
    const keep = setInterval(() => {
      if (!this.listenKey) { clearInterval(keep); return; }
      this._rest('PUT', '/papi/v1/listenKey', {}, true).catch(() => {});
    }, 30 * 60 * 1000);
    ws.on('close', () => clearInterval(keep));
    return ws;
  }
  publicWs(streams, onMessage, onClose) {
    const ws = new WebSocket(config.wsBase + '/ws/' + streams.join('/'));
    ws.on('message', (d) => { try { onMessage(JSON.parse(d.toString())); } catch {} });
    ws.on('error', () => {});
    ws.on('close', () => onClose && onClose());
    return ws;
  }
}

module.exports = { Exchange, rest };
