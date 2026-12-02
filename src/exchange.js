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

function rest(method, path, params = {}, signed = false, base) {
  return new Promise((resolve, reject) => {
    let qs = new URLSearchParams(params).toString();
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (signed) {
      qs += (qs ? '&' : '') + 'timestamp=' + Date.now();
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
    this.symbolInfo = null; // {stepSize, tickSize, minQty, maxQty, minNotional}
    this.listenKey = null;
    this.latencyMs = null;
  }
  async loadSymbolInfo(symbol) {
    const { body } = await rest('GET', '/fapi/v1/exchangeInfo', {}, false, config.publicBase);
    const s = (body.symbols || []).find((x) => x.symbol === symbol && x.contractType === 'PERPETUAL');
    if (!s) throw new Error('找不到永续合约 ' + symbol);
    const lot = s.filters.find((f) => f.filterType === 'LOT_SIZE');
    const price = s.filters.find((f) => f.filterType === 'PRICE_FILTER');
    const notional = s.filters.find((f) => f.filterType === 'MIN_NOTIONAL');
    this.symbolInfo = {
      stepSize: Number(lot.stepSize), tickSize: Number(price.tickSize),
      minQty: Number(lot.minQty), maxQty: Number(lot.maxQty),
      minNotional: notional ? Number(notional.notional) : 5,
      pricePrecision: s.pricePrecision, quantityPrecision: s.quantityPrecision,
    };
    return this.symbolInfo;
  }
  roundQty(q) { const st = this.symbolInfo.stepSize; return Math.floor(q / st) * st; }
  roundPrice(p) { const tk = this.symbolInfo.tickSize; return Math.floor(p / tk) * tk; }
  async selfCheck() {
    // 1. 公共连通 2. API Key 有效 3. 账户权益 4. 杠杆
    // PAPI 统一账户没有逐仓切换（组合保证金全仓模式），只设杠杆。
    const t = await rest('GET', '/fapi/v1/time', {}, false, config.publicBase);
    this.latencyMs = t.latencyMs;
    const acct = await rest('GET', '/papi/v1/account', {}, true);
    const equity = Number(acct.body.accountEquity || 0);
    const acc = await rest('GET', '/papi/v1/um/account', {}, true);
    const positions = (acc.body.positions || []).filter((p) => Number(p.positionAmt) !== 0);
    await rest('POST', '/papi/v1/um/leverage', { symbol: config.symbol, leverage: config.leverage }, true);
    return { serverTime: t.body.serverTime, equity, positions };
  }
  async placeOrder(o) {
    // o: {side, type, quantity, price?, stopPrice?, closePosition?, timeInForce?, reduceOnly?, clientOrderId}
    const p = { symbol: config.symbol, side: o.side, type: o.type, quantity: o.quantity, newClientOrderId: o.clientOrderId, recvWindow: 5000 };
    if (o.price != null) p.price = o.price;
    if (o.stopPrice != null) p.stopPrice = o.stopPrice;
    if (o.closePosition) p.closePosition = 'true';
    if (o.timeInForce) p.timeInForce = o.timeInForce;
    if (o.reduceOnly) p.reduceOnly = 'true';
    const { body } = await rest('POST', '/papi/v1/um/order', p, true);
    return body;
  }
  async cancelAll() { return rest('DELETE', '/papi/v1/um/allOpenOrders', { symbol: config.symbol }, true); }
  async getPosition() {
    const { body } = await rest('GET', '/papi/v1/um/positionRisk', { symbol: config.symbol }, true);
    const p = (body || []).find((x) => x.symbol === config.symbol) || {};
    return { amt: Number(p.positionAmt || 0), entry: Number(p.entryPrice || 0), liq: Number(p.liquidationPrice || 0), unRealized: Number(p.unRealizedProfit || 0), leverage: Number(p.leverage || 0) };
  }
  async getOpenOrders() {
    const { body } = await rest('GET', '/papi/v1/um/openOrders', { symbol: config.symbol }, true);
    return body || [];
  }
  async getDailyRealized() {
    // 当日已实现盈亏（incomeType=REALIZED_PNL），用于熔断
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const { body } = await rest('GET', '/papi/v1/um/income', { incomeType: 'REALIZED_PNL', startTime: start.getTime(), limit: 100 }, true);
    return (body || []).reduce((s, x) => s + Number(x.income || 0), 0);
  }
  // 用户数据流：订单成交、仓位变化。listenKey 每 30 分钟续租一次。
  async startUserStream(onEvent) {
    const { body } = await rest('POST', '/papi/v1/listenKey', {}, true);
    this.listenKey = body.listenKey;
    const ws = new WebSocket(config.wsBase + '/ws/' + this.listenKey);
    ws.on('message', (d) => { try { onEvent(JSON.parse(d.toString())); } catch {} });
    ws.on('error', () => {});
    const keep = setInterval(() => {
      if (!this.listenKey) { clearInterval(keep); return; }
      rest('PUT', '/papi/v1/listenKey', {}, true).catch(() => {});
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
