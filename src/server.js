'use strict';
// 极简面板：只留 4 个区域，不做花哨图表、不做多余设置页。
// 1 主控开关 2 红色一键核按钮 3 极简参数栏（4 项） 4 实时状态栏
// 参数修改后写入内存并保存到本地 config.json（不含密钥），重启生效。
const http = require('http');
const fs = require('fs');
const path = require('path');
const { config } = require('./config');

const PAGE = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>短线实盘控盘</title><style>
body{font-family:system-ui;background:#0b0e14;color:#e6e6e6;margin:0;padding:16px}
h1{font-size:18px;margin:0 0 12px}.card{background:#151a23;border:1px solid #262d3a;border-radius:10px;padding:14px;margin-bottom:12px}
button{font-size:16px;padding:10px 18px;border-radius:8px;border:0;cursor:pointer}
#start{background:#16a34a;color:#fff}#pause{background:#d97706;color:#fff}
#panic{background:#dc2626;color:#fff;font-size:18px;padding:14px 22px;width:100%}
label{display:block;margin:8px 0}input,select{font-size:16px;padding:6px;width:220px;background:#0b0e14;color:#e6e6e6;border:1px solid #333;border-radius:6px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.cell{background:#0b0e14;border-radius:8px;padding:10px}.cell b{font-size:18px;display:block}
.red{color:#f87171}.green{color:#4ade80}
</style></head><body>
<h1>短线实盘控盘 · <span id="sym"></span></h1>
<div class="card">
<button id="start">▶ 开始全自动实盘</button>
<button id="pause">⏸ 暂停开新单（继续托管现有持仓）</button>
<span id="runState"></span>
</div>
<div class="card"><button id="panic">🛑 紧急全平 + 撤销所有挂单</button></div>
<div class="card"><h3>参数（改完点保存，重启生效）</h3>
<label>交易对 <select id="symbol"><option value="AUTO">自动选币（机器人自己挑）</option></select></label>
<label>短线策略 <select id="strategy"><option value="breakout">波动率突破+放量</option><option value="obi">盘口失衡剥头皮</option><option value="wick">插针清算反抽</option><option value="combo">组合（任一信号）</option></select></label>
<label>杠杆倍数 <input id="leverage" type="number" min="1" max="150" value=""></label>
<label>单笔投入 USDT <input id="perTrade" type="number" min="1" value=""></label>
<label>单笔最大止损 USDT <input id="maxLoss" type="number" min="0.5" step="0.5" value=""></label>
<label>单日熔断亏损 USDT <input id="dailyMax" type="number" min="1" value=""></label>
<button id="save">保存参数</button><span id="saveMsg"></span></div>
<div class="card"><h3>实时状态</h3><div class="grid" id="st"></div><pre id="log" style="white-space:pre-wrap;font-size:12px;max-height:220px;overflow:auto"></pre></div>
<script>
async function api(p,m,b){const r=await fetch(p,{method:m||'GET',headers:{'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});return r.json();}
async function refresh(){const s=await api('/api/status');
document.getElementById('sym').textContent=(s.autoSelect?'自动选币':'手动 '+s.symbol)+(s.activeSymbol?' · 持仓 '+s.activeSymbol:'')+' '+s.strategy+' '+s.leverage+'x';
document.getElementById('runState').textContent=s.running?(s.pauseNew?'运行中 · 已暂停开新单':'运行中 · 全自动'):'已停止';
const c=s.circuitBroken?'<span class=red>已熔断停机</span>':'<span class=green>正常</span>';
document.getElementById('st').innerHTML=
'<div class=cell>账户净值<b>'+s.equity.toFixed(2)+' USDT</b></div>'+
'<div class=cell>当前价格<b>'+s.price.toFixed(2)+'</b></div>'+
'<div class=cell>持仓<b>'+s.position.amt+' @'+s.position.entry+'</b>强平 '+s.position.liq+'</div>'+
'<div class=cell>浮盈亏<b>'+s.position.unRealized.toFixed(2)+' USDT</b></div>'+
'<div class=cell>今日累计盈亏<b>'+s.dailyRealized.toFixed(2)+' USDT</b></div>'+
'<div class=cell>熔断状态<b>'+c+'</b></div>'+
'<div class=cell>API 延迟<b>'+(s.latencyMs??'-')+' ms</b></div>'+
'<div class=cell>盘口失衡<b>'+s.imbalance.toFixed(2)+'</b> WS 重连 '+s.wsReconnects+'</div>'+
'<div class=cell>扫描币种<b style="font-size:12px">'+(s.symbols||[]).map(x=>x.symbol+' '+x.price.toFixed(2)+(x.ready?'':' (攒行情中)')).join('<br>')+'</b></div>';
document.getElementById('log').textContent=(s.log||[]).join('\\n');}
document.getElementById('start').onclick=async()=>{await api('/api/start','POST');refresh();};
document.getElementById('pause').onclick=async()=>{await api('/api/pause','POST');refresh();};
document.getElementById('panic').onclick=async()=>{if(!confirm('确定紧急全平并撤销所有挂单？'))return;await api('/api/panic','POST');refresh();};
document.getElementById('save').onclick=async()=>{const sv=document.getElementById('symbol').value;const b={autoSelect:sv==='AUTO',symbol:sv,strategy:document.getElementById('strategy').value,leverage:+document.getElementById('leverage').value,perTradeUsdt:+document.getElementById('perTrade').value,maxLossUsdt:+document.getElementById('maxLoss').value,dailyMaxLossUsdt:+document.getElementById('dailyMax').value};const r=await api('/api/config','POST',b);document.getElementById('saveMsg').textContent=r.ok?('已保存，立即生效'+(r.needRestart?'（交易对切换需重启）':'')):'保存失败：'+r.error;};
(async()=>{const s=await api('/api/status');const sel=document.getElementById('symbol');(s.symbols||[]).forEach(x=>{if(![...sel.options].some(o=>o.value===x.symbol)){const o=document.createElement('option');o.value=x.symbol;o.textContent=x.symbol;sel.appendChild(o);}});sel.value=s.autoSelect?'AUTO':s.symbol;document.getElementById('strategy').value=s.strategy;document.getElementById('leverage').value=s.leverage;document.getElementById('perTrade').value=s.perTradeUsdt;document.getElementById('maxLoss').value=s.maxLossUsdt;document.getElementById('dailyMax').value=s.dailyMaxLossUsdt;refresh();setInterval(refresh,2000);})();
</script></body></html>`;

function startServer(engine) {
  const server = http.createServer(async (req, res) => {
    // 空间页面是另一个域名，必须允许跨域，否则手机浏览器会拦掉状态/操作请求。
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const url = new URL(req.url, 'http://localhost');
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
    if (url.pathname === '/api/status') return send(200, engine.status());
    if (req.method === 'POST' && url.pathname === '/api/start') { await engine.start(); return send(200, { ok: true }); }
    if (req.method === 'POST' && url.pathname === '/api/pause') { engine.pause(); return send(200, { ok: true }); }
    if (req.method === 'POST' && url.pathname === '/api/resume') { if (engine.resumeNew) engine.resumeNew(); return send(200, { ok: true }); }
    if (req.method === 'POST' && url.pathname === '/api/panic') { await engine.emergencyClose(); return send(200, { ok: true }); }
    if (req.method === 'POST' && url.pathname === '/api/config') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        try {
          const b = JSON.parse(body);
          // autoSelect 单独控制：只传 symbol 时不改自动/手动模式，只改手动备用币
          const autoSelect = b.autoSelect !== undefined ? !!b.autoSelect : (b.symbol ? String(b.symbol).toUpperCase() === 'AUTO' ? true : config.autoSelect : config.autoSelect);
          const cfg = {
            autoSelect,
            symbol: autoSelect ? 'AUTO' : String(b.symbol || config.symbol).toUpperCase(),
            strategy: ['breakout', 'obi', 'wick', 'combo'].includes(b.strategy) ? b.strategy : config.strategy,
            leverage: Math.max(1, Math.min(150, Number(b.leverage) || config.leverage)),
            perTradeUsdt: Math.max(1, Number(b.perTradeUsdt) || config.perTradeUsdt),
            maxLossUsdt: Math.max(0.5, Number(b.maxLossUsdt) || config.maxLossUsdt),
            dailyMaxLossUsdt: Math.max(1, Number(b.dailyMaxLossUsdt) || config.dailyMaxLossUsdt),
          };
          fs.writeFileSync(path.join(__dirname, '..', 'config.json'), JSON.stringify(cfg, null, 2));
          // 立即生效（交易对切换除外，要重启才生效）
          if (engine.applyConfig) await engine.applyConfig(cfg).catch(() => {});
          const needRestart = (cfg.symbol === 'AUTO') !== !!config.autoSelect || (!cfg.autoSelect && cfg.symbol !== config.symbol);
          send(200, { ok: true, saved: cfg, liveApplied: true, needRestart });
        } catch (e) { send(400, { ok: false, error: e.message }); }
      });
      return;
    }
    return send(404, { ok: false, error: 'not found' });
  });
  server.listen(config.port, '127.0.0.1', () => console.log('控盘面板 http://127.0.0.1:' + config.port));
  return server;
}

module.exports = { startServer };
