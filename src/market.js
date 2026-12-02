'use strict';
// WS 行情层：逐笔成交 + Depth 实时盘口。
// 注意（2026-12-02 实测）：币安 fstream 的 @aggTrade / @markPrice / @kline 流
// 在本机和上海机上都收不到任何消息（depth 与 @trade 正常），所以逐笔成交改走
// @trade（字段与 aggTrade 相同：p/q/m/T），标记价直接用最新成交价。
// 1m/5m K 线由逐笔成交本地合成；ATR/波动率、CVD、盘口失衡都在这里算。
// 断线自动重连（指数退避，上限 30 秒），重连后由 engine 用 REST 对账。
const { Exchange } = require('./exchange');
const { config } = require('./config');

class Market {
  constructor(exchange, symbol) {
    this.ex = exchange;
    this.symbol = (symbol || config.symbol).toLowerCase();
    this.symbolUpper = this.symbol.toUpperCase();
    this.price = 0; this.markPrice = 0; this.latencyMs = null;
    this.bids = []; this.asks = []; // [[price, qty]...]
    this.cvd = 0; // 累计主动买卖差（taker 买 - taker 卖）
    this.trades1m = []; // {t, price, qty, buyerMaker}
    this.candles1m = []; // {open, high, low, close, vol, t}
    this.candles5m = [];
    this.atr1m = 0;
    this.ws = null; this.reconnects = 0; this.lastMsgAt = 0;
  }
  start(onTick) {
    const streams = [
      `${this.symbol}@trade`,
      `${this.symbol}@depth20@100ms`,
    ];
    const connect = () => {
      this.ws = this.ex.publicWs(streams, (m) => {
        this.lastMsgAt = Date.now();
        if (m.e === 'trade') {
          const p = Number(m.p), q = Number(m.q);
          // 坏价过滤：与上一根 K 线收盘价偏离超 3% 的逐笔直接丢掉，防止异常价污染 K 线与 ATR
          const lastC = this.candles1m[this.candles1m.length - 1];
          if (lastC && lastC.close > 0 && Math.abs(p - lastC.close) / lastC.close > 0.03) return;
          this.price = p; this.markPrice = p; // 标记价流不通，用最新成交价代替
          this.cvd += m.m ? -q : q; // m=true 表示买方是 maker，即主动卖
          this.trades1m.push({ t: m.T, price: p, qty: q });
          this._pushCandle(p, q, m.T);
        } else if (m.e === 'depthUpdate') {
          this.bids = (m.b || []).map(([p, q]) => [Number(p), Number(q)]).filter((x) => x[1] > 0);
          this.asks = (m.a || []).map(([p, q]) => [Number(p), Number(q)]).filter((x) => x[1] > 0);
        }
        if (onTick) onTick();
      }, () => {
        // 断线重连
        this.reconnects += 1;
        const wait = Math.min(30000, 1000 * Math.pow(2, this.reconnects));
        setTimeout(connect, wait);
      });
    };
    connect();
  }
  _pushCandle(price, qty, t) {
    const bucket = Math.floor(t / 60000) * 60000;
    let c = this.candles1m[this.candles1m.length - 1];
    if (!c || c.t !== bucket) {
      c = { t: bucket, open: price, high: price, low: price, close: price, vol: 0 };
      this.candles1m.push(c);
      if (this.candles1m.length > 200) this.candles1m.shift();
      this._updateAtr();
      this._roll5m();
    }
    c.high = Math.max(c.high, price); c.low = Math.min(c.low, price); c.close = price; c.vol += qty;
  }
  _updateAtr() {
    const cs = this.candles1m.slice(-15);
    if (cs.length < 2) return;
    let s = 0;
    for (let i = 1; i < cs.length; i++) s += Math.max(cs[i].high - cs[i].low, Math.abs(cs[i].high - cs[i - 1].close), Math.abs(cs[i].low - cs[i - 1].close));
    this.atr1m = s / (cs.length - 1);
  }
  _roll5m() {
    const cs = this.candles1m.slice(-5);
    if (cs.length < 5) return;
    const last5 = this.candles5m[this.candles5m.length - 1];
    const bucket = Math.floor(cs[0].t / 300000) * 300000;
    if (!last5 || last5.t !== bucket) {
      this.candles5m.push({ t: bucket, open: cs[0].open, high: Math.max(...cs.map((c) => c.high)), low: Math.min(...cs.map((c) => c.low)), close: cs[4].close, vol: cs.reduce((a, c) => a + c.vol, 0) });
      if (this.candles5m.length > 100) this.candles5m.shift();
    }
  }
  // 行情是否攒够了（至少 10 根 1m K 线且有价），不够的不参与选币
  ready() { return this.price > 0 && this.candles1m.length >= 5; } // 热身 5 分钟（原来 10 分钟），重启后更快出信号
  // 盘口失衡：(买挂单 - 卖挂单) / 总挂单，+1 极度买盘，-1 极度卖盘
  imbalance(depth = 10) {
    const b = this.bids.slice(0, depth).reduce((a, x) => a + x[1], 0);
    const a = this.asks.slice(0, depth).reduce((a, x) => a + x[1], 0);
    if (b + a === 0) return 0;
    return (b - a) / (b + a);
  }
  bestBid() { return this.bids.length ? this.bids[0][0] : this.price; }
  bestAsk() { return this.asks.length ? this.asks[0][0] : this.price; }
  // 最近 1 分钟放量倍数（相对前 10 根 1m 均量）
  volumeRatio() {
    const cs = this.candles1m.slice(-11, -1);
    if (cs.length < 5) return 1;
    const avg = cs.reduce((a, c) => a + c.vol, 0) / cs.length;
    const cur = this.candles1m[this.candles1m.length - 1];
    return avg > 0 ? (cur ? cur.vol : 0) / avg : 1;
  }
}

module.exports = { Market };
