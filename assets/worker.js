// QQ -> Cloudflare Worker + D1 queue -> Muse -> Worker -> QQ
// Secrets (wrangler secret put): QQ_BOT_SECRET, QUEUE_TOKEN
// Vars: QQ_APP_ID, ALLOWED_OPENIDS (people), ALLOWED_GROUPS (groups); empty = allow all. Bindings: DB (D1).

let keyCache = null;
let tokenCache = { value: null, expiresAt: 0 };

async function deriveKeys(secret) {
  if (keyCache && keyCache.secret === secret) return keyCache;
  let seedStr = secret;
  while (seedStr.length < 32) seedStr += secret;
  const seed = new TextEncoder().encode(seedStr.slice(0, 32));
  const prefix = Uint8Array.from(
    '302e020100300506032b657004220420'.match(/../g).map(h => parseInt(h, 16)));
  const pkcs8 = new Uint8Array(prefix.length + seed.length);
  pkcs8.set(prefix); pkcs8.set(seed, prefix.length);
  const privateKey = await crypto.subtle.importKey(
    'pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', privateKey);
  const rawPub = Uint8Array.from(atob(jwk.x.replace(/-/g, '+').replace(/_/g, '/')
    .padEnd(Math.ceil(jwk.x.length / 4) * 4, '=')), c => c.charCodeAt(0));
  const publicKey = await crypto.subtle.importKey(
    'raw', rawPub, { name: 'Ed25519' }, false, ['verify']);
  keyCache = { secret, privateKey, publicKey };
  return keyCache;
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const unhex = s => Uint8Array.from(s.match(/../g).map(h => parseInt(h, 16)));
const json = (obj, status = 200) => new Response(JSON.stringify(obj),
  { status, headers: { 'content-type': 'application/json' } });

function authed(req, env) {
  return req.headers.get('authorization') === `Bearer ${env.QUEUE_TOKEN}`;
}

async function adminAuthed(req, env) {
  if (authed(req, env)) return true;
  const pw = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (!pw || !env.ADMIN_PW_HASH) return false;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pw));
  return hex(digest) === env.ADMIN_PW_HASH;
}

async function qqAccessToken(env) {
  if (tokenCache.value && Date.now() < tokenCache.expiresAt - 60000) return tokenCache.value;
  const r = await fetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId: env.QQ_APP_ID, clientSecret: env.QQ_BOT_SECRET }),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error('getAppAccessToken failed: ' + JSON.stringify(d));
  tokenCache = { value: d.access_token, expiresAt: Date.now() + (d.expires_in || 7200) * 1000 };
  return d.access_token;
}

async function handleWebhook(req, env) {
  const bodyText = await req.text();
  let payload;
  try { payload = JSON.parse(bodyText); } catch { return json({ error: 'bad json' }, 400); }
  const { privateKey, publicKey } = await deriveKeys(env.QQ_BOT_SECRET);

  if (payload.op === 13) { // address validation
    const { plain_token, event_ts } = payload.d || {};
    const sig = await crypto.subtle.sign('Ed25519', privateKey,
      new TextEncoder().encode(String(event_ts) + String(plain_token)));
    return json({ plain_token, signature: hex(sig) });
  }
  if (payload.op === 1) return json({ op: 11, d: payload.d });

  // verify signature for events
  const ts = req.headers.get('x-signature-timestamp') || '';
  const sigHex = req.headers.get('x-signature-ed25519') || '';
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 600) return json({ error: 'stale' }, 401);
  let ok = false;
  try {
    ok = await crypto.subtle.verify('Ed25519', publicKey, unhex(sigHex),
      new TextEncoder().encode(ts + bodyText));
  } catch { ok = false; }
  if (!ok) return json({ error: 'bad signature' }, 401);

  if (payload.op === 0) {
    const d = payload.d || {};
    const id = d.id || payload.id;
    const author = d.author?.user_openid || d.author?.member_openid || d.author?.id || null;
    const allow = (env.ALLOWED_OPENIDS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (allow.length && !allow.includes(author)) return json({ op: 12, d: 0 }); // not whitelisted: ACK and drop
    const allowGroups = (env.ALLOWED_GROUPS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (d.group_openid && allowGroups.length && !allowGroups.includes(d.group_openid))
      return json({ op: 12, d: 0 }); // group not whitelisted: ACK and drop
    const backlog = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM events WHERE author_openid=? AND status IN ('pending','processing')`)
      .bind(author).first();
    if ((backlog?.n || 0) >= 10) return json({ op: 12, d: 0 }); // rate limit: too many unprocessed
    await env.DB.prepare(
      `INSERT OR IGNORE INTO events (id,type,author_openid,group_openid,payload,status,received_at)
       VALUES (?,?,?,?,?,'pending',?)`)
      .bind(id, payload.t || '', author, d.group_openid || null, bodyText, Date.now()).run();
    return json({ op: 12, d: 0 });
  }
  return json({ op: 12, d: 0 });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/health') return json({ ok: true });
      if (url.pathname === '/webhook' && req.method === 'POST') return handleWebhook(req, env);
      if (url.pathname === '/peek') {
        await env.DB.prepare(
          `DELETE FROM events WHERE status='done' AND done_at < ?`)
          .bind(Date.now() - 7 * 24 * 3600 * 1000).run().catch(() => {});
        const row = await env.DB.prepare(
          `SELECT SUM(status='pending') AS pending, SUM(status='processing') AS processing,
                  MIN(CASE WHEN status='pending' THEN received_at END) AS oldest
           FROM events`).first();
        return json({ ok: true, pending: row?.pending || 0,
          processing: row?.processing || 0, oldest_pending_at: row?.oldest || null });
      }
      if (url.pathname === '/stats') {
        const day = Date.now() - 24 * 3600 * 1000;
        const row = await env.DB.prepare(
          `SELECT SUM(status='pending') AS pending, SUM(status='processing') AS processing,
                  SUM(status='done' AND done_at > ?) AS done_24h,
                  SUM(status='done') AS done_total,
                  MAX(done_at) AS last_done_at,
                  MIN(CASE WHEN status='pending' THEN received_at END) AS oldest_pending_at,
                  AVG(CASE WHEN status='done' AND done_at > ? THEN done_at - received_at END) AS avg_ms
           FROM events`).bind(day, day).first();
        const { results: daily } = await env.DB.prepare(
          `SELECT date(done_at/1000,'unixepoch','+8 hours') AS day, COUNT(*) AS n
           FROM events WHERE status='done' AND done_at > ?
           GROUP BY day ORDER BY day`).bind(Date.now() - 7 * 24 * 3600 * 1000).all();
        const { results: hourly } = await env.DB.prepare(
          `SELECT CAST(strftime('%H', done_at/1000,'unixepoch','+8 hours') AS INTEGER) AS hour, COUNT(*) AS n
           FROM events WHERE status='done' AND done_at > ?
           GROUP BY hour ORDER BY hour`).bind(day).all();
        return json({ ok: true, pending: row?.pending || 0, processing: row?.processing || 0,
          done_24h: row?.done_24h || 0, done_total: row?.done_total || 0,
          last_done_at: row?.last_done_at || null,
          oldest_pending_at: row?.oldest_pending_at || null,
          avg_reply_ms: Math.round(row?.avg_ms || 0), daily, hourly });
      }
      if (url.pathname === '/status') {
        return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>QQ 桥接 · 状态</title>
<meta name="description" content="QQ 与 Muse 桥接的运行状态与回复统计">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><circle cx='50' cy='50' r='38' fill='%230071e3'/></svg>">
<style>
*{box-sizing:border-box}body{margin:0;background:#fbfbfd;color:#1d1d1f;
font-family:-apple-system,"SF Pro Display","PingFang SC","Microsoft YaHei",system-ui,sans-serif;
padding:52px 24px 72px}
.wrap{max-width:680px;margin:0 auto}
.eyebrow{font-size:14px;color:#6e6e73}
h1{font-size:clamp(40px,8vw,56px);line-height:1.1;letter-spacing:-.02em;margin:10px 0 8px}
.lede{color:#6e6e73;font-size:18px;line-height:1.5;margin:0 0 40px}
.lede b{color:#1d1d1f;font-weight:600}
.numbers{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:24px;
border-top:1px solid #d2d2d7;padding:28px 0}
.num .v{font-size:38px;font-weight:700;letter-spacing:-.01em;font-variant-numeric:tabular-nums}
.num .v small{font-size:17px;color:#6e6e73;font-weight:500}
.num .k{color:#6e6e73;font-size:14px;margin-top:3px}
section{border-top:1px solid #d2d2d7;padding:28px 0 8px}
section h2{font-size:21px;margin:0 0 4px;letter-spacing:-.01em}
section p{color:#6e6e73;font-size:14px;margin:0 0 20px}
.bars{display:flex;align-items:flex-end;gap:12px;height:132px}
.bar{flex:1;display:flex;flex-direction:column;align-items:center;gap:8px;height:100%;justify-content:flex-end}
.bar i{display:block;width:100%;max-width:54px;background:#d2d2d7;border-radius:5px;min-height:4px;transition:height .6s}
.bar.has i{background:#0071e3}
.bar.today i{opacity:.45}
.bar span{font-size:12px;color:#6e6e73}.bar b{font-size:13px;font-variant-numeric:tabular-nums}
.hours{display:flex;align-items:flex-end;gap:2px;height:52px}
.hours i{flex:1;background:#0071e3;border-radius:3px 3px 0 0;min-height:3px;opacity:.85}
.axis{display:flex;justify-content:space-between;color:#6e6e73;font-size:11px;margin-top:7px}
.links{margin-top:34px;font-size:15px}
.links a{color:#0066cc;text-decoration:none;cursor:pointer}
.links a:hover{text-decoration:underline}
.links span{color:#d2d2d7;margin:0 10px}
.foot{color:#86868b;font-size:12px;margin-top:44px;border-top:1px solid #d2d2d7;padding-top:16px}
@media(prefers-color-scheme:dark){
body{background:#000;color:#f5f5f7}
.eyebrow,.lede,.num .k,section p,.bar span,.axis,.foot{color:#a1a1a6}
.lede b{color:#f5f5f7}
.numbers,section,.foot{border-top-color:#424245}
.bar i{background:#424245}.bar.has i{background:#2997ff}
.hours i{background:#2997ff}.links a{color:#2997ff}.links span{color:#424245}
}
</style></head><body><div class="wrap">
<div class="eyebrow">QQ 桥接</div>
<h1 id="headline">运行正常。</h1>
<p class="lede" id="lede">正在获取状态…</p>
<div class="numbers">
<div class="num"><div class="v" id="pending">–</div><div class="k">待处理</div></div>
<div class="num"><div class="v" id="processing">–</div><div class="k">处理中</div></div>
<div class="num"><div class="v" id="avg">–</div><div class="k">平均回复</div></div>
<div class="num"><div class="v" id="total">–</div><div class="k">累计回复</div></div>
<div class="num"><div class="v" id="last" style="font-size:24px;padding-top:9px">–</div><div class="k">最近回复</div></div>
<div class="num"><div class="v" id="resp">–</div><div class="k">接口响应</div></div>
</div>
<section><h2>近 7 天</h2><p>每天回复的消息数。</p><div class="bars" id="daily"></div></section>
<section><h2>近 24 小时</h2><p id="peak">回复集中在哪些时段。</p><div class="hours" id="hourly"></div>
<div class="axis"><span>0时</span><span>6时</span><span>12时</span><span>18时</span><span>23时</span></div></section>
<section><h2>接口响应</h2><p id="latinfo">最近 30 次刷新耗时。</p><div class="hours" id="lat"></div></section>
<div class="links"><a id="copy">复制状态摘要</a><span>|</span><a id="refresh">立即刷新</a></div>
<div class="foot">每 10 秒自动刷新 · 只统计数量，不含消息内容 · <span id="updated"></span></div>
</div>
<script>
let lats=[],lastSummary='';
async function load(){
 try{
  const t0=performance.now();
  const d=await (await fetch('/stats')).json();
  const ms=Math.round(performance.now()-t0);
  headline.textContent=d.pending>0?'有消息在排队。':'运行正常。';
  lede.innerHTML='过去 24 小时，回复了 <b>'+d.done_24h+' 条</b>消息。'
  +(d.oldest_pending_at?' 最早一条已等待 <b>'+Math.max(1,Math.round((Date.now()-d.oldest_pending_at)/1000))+' 秒</b>。':'');
  pending.textContent=d.pending;processing.textContent=d.processing;
  total.textContent=d.done_total;
  avg.innerHTML=(d.avg_reply_ms/1000).toFixed(1)+'<small> 秒</small>';
  resp.innerHTML=ms+'<small> ms</small>';
  last.textContent=d.last_done_at?new Date(d.last_done_at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'无';
  updated.textContent='更新于 '+new Date().toLocaleTimeString('zh-CN');
  const map={};(d.daily||[]).forEach(x=>map[x.day]=x.n);
  const days=[];
  for(let i=6;i>=0;i--){const dt=new Date(Date.now()-i*864e5);
    const key=dt.toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
    days.push({label:i===0?'今天':(dt.getMonth()+1)+'/'+dt.getDate(),n:map[key]||0,today:i===0});}
  const max=Math.max(1,...days.map(x=>x.n));
  const weekTotal=days.reduce((a,x)=>a+x.n,0);
  document.querySelector('section p').textContent='7 天共回复 '+weekTotal+' 条，日均 '+(weekTotal/7).toFixed(1)+' 条。';
  daily.innerHTML=days.map(x=>'<div class="bar'+(x.n>0?' has':'')+(x.today?' today':'')+'"><b>'+(x.n||'')+'</b><i style="height:'+Math.max(4,x.n/max*82)+'%"></i><span>'+x.label+'</span></div>').join('');
  const hm={};(d.hourly||[]).forEach(x=>hm[x.hour]=x.n);
  const hmax=Math.max(1,...Object.values(hm));
  const peakHour=Object.entries(hm).sort((a,b)=>b[1]-a[1])[0];
  peak.textContent=peakHour?('最忙的是 '+peakHour[0]+' 时，回复了 '+peakHour[1]+' 条。'):'回复集中在哪些时段。';
  hourly.innerHTML=Array.from({length:24},(_,h)=>'<i title="'+h+'时: '+(hm[h]||0)+'" style="height:'+Math.max(4,(hm[h]||0)/hmax*100)+'%;opacity:'+((hm[h]||0)>0?.85:.18)+'"></i>').join('');
  lats.push(ms);if(lats.length>30)lats.shift();
  const mx=Math.max(1,...lats);
  lat.innerHTML=lats.map(x=>'<i title="'+x+'ms" style="height:'+Math.max(5,x/mx*100)+'%;background:#34c759"></i>').join('');
  latinfo.textContent='最新 '+ms+'ms · 平均 '+Math.round(lats.reduce((a,b)=>a+b,0)/lats.length)+'ms · 最高 '+mx+'ms';
  lastSummary='QQ桥接状态 待处理:'+d.pending+' 处理中:'+d.processing+' 24h已回复:'+d.done_24h+' 平均耗时:'+(d.avg_reply_ms/1000).toFixed(1)+'秒 累计:'+d.done_total;
 }catch(e){
  headline.textContent='连不上。';
  lede.textContent='状态获取失败，10 秒后自动重试。';
 }
}
copy.onclick=async()=>{try{await navigator.clipboard.writeText(lastSummary);
 copy.textContent='已复制 ✓';setTimeout(()=>copy.textContent='复制状态摘要',1500);}
 catch(e){copy.textContent='复制失败';}};
refresh.onclick=load;
load();setInterval(load,10000);
</script></body></html>
`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname === '/admin') {
        return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>QQ 桥接 · 管理</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#fbfbfd;color:#1d1d1f;
font-family:-apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;padding:48px 24px 72px}
.wrap{max-width:680px;margin:0 auto}
.eyebrow{font-size:14px;color:#6e6e73}
h1{font-size:clamp(34px,7vw,48px);letter-spacing:-.02em;margin:8px 0 8px}
.lede{color:#6e6e73;font-size:16px;margin:0 0 32px}
input{font:inherit;font-size:16px;width:100%;padding:14px 16px;border:1px solid #d2d2d7;border-radius:12px;background:#fff}
button{font:inherit;font-size:15px;padding:11px 22px;border-radius:999px;border:0;cursor:pointer;
background:#0071e3;color:#fff}
button.ghost{background:#e8e8ed;color:#1d1d1f}
button.danger{background:#d70015}
.row{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}
section{border-top:1px solid #d2d2d7;padding:26px 0 6px}
section h2{font-size:20px;margin:0 0 14px}
table{width:100%;border-collapse:collapse;font-size:14px}
td,th{text-align:left;padding:9px 6px;border-bottom:1px solid #e8e8ed;color:#3a3a3c}
th{color:#6e6e73;font-weight:500}
.tag{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;background:#e8e8ed}
.tag.done{background:#e3f6e8;color:#137333}.tag.pending{background:#fef3d8;color:#8a5a00}
.tag.processing{background:#e1effe;color:#0055b8}
.msg{color:#6e6e73;font-size:14px;min-height:20px}
@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}
.eyebrow,.lede,.msg,th{color:#a1a1a6}input{background:#1c1c1e;border-color:#424245;color:#f5f5f7}
section{border-top-color:#424245}td,th{border-bottom-color:#2c2c2e;color:#e5e5ea}
button.ghost{background:#2c2c2e;color:#f5f5f7}}
</style></head><body><div class="wrap">
<div class="eyebrow">QQ 桥接</div>
<h1>管理</h1>
<p class="lede">输入管理密码后可以查看最近事件、清理队列。密码只存在本页会话里。</p>
<div id="login">
<input id="token" type="password" placeholder="管理密码" autocomplete="off">
<div class="row"><button id="enter">进入管理</button></div>
<div class="msg" id="loginmsg"></div>
</div>
<div id="panel" style="display:none">
<section><h2>概览</h2><div class="msg" id="overview">–</div></section>
<section><h2>队列操作</h2>
<div class="row">
<button class="ghost" id="requeue">把卡住的处理中放回队列</button>
<button class="danger" id="clear">清空待处理</button>
<button class="ghost" id="reload">刷新</button>
<button class="ghost" id="logout">退出</button>
</div><div class="msg" id="opmsg"></div></section>
<section><h2>白名单</h2><div class="msg" id="wl">–</div></section>
<section><h2>事件记录</h2>
<div class="row">
<button class="ghost" data-f="all">全部</button>
<button class="ghost" data-f="pending">待处理</button>
<button class="ghost" data-f="processing">处理中</button>
<button class="ghost" data-f="done">已回复</button>
<button class="ghost" id="more">加载更多</button>
<button class="ghost" id="csv">导出 CSV</button>
<label style="font-size:14px;color:#6e6e73;align-self:center"><input type="checkbox" id="auto" style="width:auto"> 自动刷新</label>
</div>
<input id="search" placeholder="搜索消息内容" style="margin-bottom:12px">
<table><thead><tr><th>时间</th><th>类型</th><th>状态</th><th>耗时</th><th>内容</th></tr></thead>
<tbody id="rows"></tbody></table></section>
</div>
</div>
<script>
let tok=sessionStorage.getItem('qt')||'',events=[],filter='all',limit=30,autoTimer=null;
async function api(path,method){
 const r=await fetch(path,{method:method||'GET',headers:{authorization:'Bearer '+tok}});
 if(!r.ok)throw new Error(r.status);
 return r.json();
}
async function show(){
 const d=await api('/admin/api?limit='+limit);
 login.style.display='none';panel.style.display='block';
 events=d.events;
 wl.textContent='允许的人：'+d.allowed_people+' 人 · 允许的群：'+d.allowed_groups+' 个';
 const c={pending:0,processing:0,done:0};
 events.forEach(e=>{if(c[e.status]!==undefined)c[e.status]++;});
 overview.textContent='最近 '+events.length+' 条：待处理 '+c.pending+' · 处理中 '+c.processing+' · 已回复 '+c.done;
 render();
}
function render(){
 const q=(document.getElementById('search').value||'').trim();
 const list=events.filter(e=>(filter==='all'||e.status===filter)&&(!q||(e.content||'').includes(q)));
 rows.innerHTML=list.map(e=>'<tr><td>'+new Date(e.received_at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})
  +'</td><td>'+(e.type.includes('GROUP')?'群聊':'单聊')
  +'</td><td><span class="tag '+e.status+'">'+({pending:'待处理',processing:'处理中',done:'已回复'}[e.status]||e.status)
  +'</span></td><td>'+(e.done_at?((e.done_at-e.received_at)/1000).toFixed(1)+' 秒':'–')
  +'</td><td style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="">'
  +String(e.content||'').replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</td></tr>').join('')
  ||'<tr><td colspan="5">没有符合的事件</td></tr>';
}
document.querySelectorAll('[data-f]').forEach(b=>b.onclick=()=>{filter=b.dataset.f;render();});
document.getElementById('search').oninput=render;
more.onclick=()=>{limit=Math.min(200,limit+30);show();};
csv.onclick=()=>{
 const lines=['时间,类型,状态,耗时秒,内容'].concat(events.map(e=>[
  new Date(e.received_at).toISOString(),e.type,e.status,
  e.done_at?((e.done_at-e.received_at)/1000).toFixed(1):'',
  '"'+String(e.content||'').replace(/"/g,'""')+'"'].join(',')));
 const a=document.createElement('a');
 a.href=URL.createObjectURL(new Blob(['\ufeff'+lines.join('\\n')],{type:'text/csv'}));
 a.download='qq-bridge-events.csv';a.click();};
auto.onchange=()=>{clearInterval(autoTimer);
 if(auto.checked)autoTimer=setInterval(()=>show().catch(()=>{}),10000);};
enter.onclick=async()=>{tok=token.value.trim();
 try{await show();sessionStorage.setItem('qt',tok);}
 catch(e){loginmsg.textContent='密码不对，再检查一下。';}};
requeue.onclick=async()=>{const d=await api('/admin/api/requeue','POST');
 opmsg.textContent='已放回 '+d.changed+' 条。';show();};
clear.onclick=async()=>{if(!confirm('确定清空所有待处理消息？'))return;
 const d=await api('/admin/api/clear','POST');
 opmsg.textContent='已清空 '+d.changed+' 条。';show();};
reload.onclick=show;
logout.onclick=()=>{sessionStorage.removeItem('qt');location.reload();};
if(tok)show().catch(()=>{});
</script></body></html>
`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname.startsWith('/admin/api')) {
        if (!(await adminAuthed(req, env))) return json({ error: 'unauthorized' }, 401);
      } else if (!authed(req, env)) return json({ error: 'unauthorized' }, 401);
      if (url.pathname === '/admin/api' && req.method === 'GET') {
        const limit = Math.min(200, Math.max(1,
          parseInt(new URL(req.url).searchParams.get('limit') || '30', 10) || 30));
        const { results } = await env.DB.prepare(
          `SELECT type, status, received_at, done_at, payload FROM events
           ORDER BY received_at DESC LIMIT ?`).bind(limit).all();
        for (const e of results) {
          try { e.content = (JSON.parse(e.payload)?.d?.content || '').slice(0, 200); }
          catch { e.content = ''; }
          delete e.payload;
        }
        const count = v => (v || '').split(',').filter(x => x.trim()).length;
        return json({ ok: true, events: results,
          allowed_people: count(env.ALLOWED_OPENIDS),
          allowed_groups: count(env.ALLOWED_GROUPS) });
      }
      if (url.pathname === '/admin/api/requeue' && req.method === 'POST') {
        const r = await env.DB.prepare(
          `UPDATE events SET status='pending', claimed_at=NULL WHERE status='processing'`).run();
        return json({ ok: true, changed: r.meta?.changes || 0 });
      }
      if (url.pathname === '/admin/api/clear' && req.method === 'POST') {
        const r = await env.DB.prepare(
          `DELETE FROM events WHERE status='pending'`).run();
        return json({ ok: true, changed: r.meta?.changes || 0 });
      }
      if (url.pathname === '/claim' && req.method === 'POST') {
        const cutoff = Date.now() - 10 * 60 * 1000;
        // Atomic claim: one UPDATE ... RETURNING so concurrent pollers never get the same event.
        const { results } = await env.DB.prepare(
          `UPDATE events SET status='processing', claimed_at=?
           WHERE id IN (SELECT id FROM events WHERE status='pending'
             OR (status='processing' AND claimed_at < ?) ORDER BY (payload LIKE '%紧急%' OR payload LIKE '%"content":"!%') DESC, received_at LIMIT 20)
           RETURNING *`)
          .bind(Date.now(), cutoff).all();
        return json({ ok: true, events: results });
      }
      if (url.pathname === '/done' && req.method === 'POST') {
        const { ids = [] } = await req.json();
        for (const id of ids) {
          await env.DB.prepare(
            `UPDATE events SET status='done', done_at=? WHERE id=?`).bind(Date.now(), id).run();
        }
        return json({ ok: true, done: ids.length });
      }
      if (url.pathname === '/reply' && req.method === 'POST') {
        // content: text. format: 'text'|'markdown'. media: {file_type:1 image|2 video|3 voice|4 file,
        // url} or {file_type, file_data: base64}. Also used for proactive messages (omit msg_id).
        const { target_type, target_id, content, msg_id, format, media, keyboard } = await req.json();
        if (!target_id || (!content && !media)) return json({ error: 'target_id and content/media required' }, 400);
        const token = await qqAccessToken(env);
        const base = target_type === 'group'
          ? `https://api.sgroup.qq.com/v2/groups/${target_id}`
          : `https://api.sgroup.qq.com/v2/users/${target_id}`;
        const path = `${base}/messages`;
        let body;
        if (media) {
          const up = await fetch(`${base}/files`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `QQBot ${token}` },
            body: JSON.stringify({ file_type: media.file_type, srv_send_msg: false,
              ...(media.url ? { url: media.url } : { file_data: media.file_data }) }),
          });
          const upData = await up.json().catch(() => ({}));
          if (!up.ok || !upData.file_info) return json({ ok: false, stage: 'upload', result: upData }, 502);
          body = { msg_type: 7, media: { file_info: upData.file_info }, content: content || '' };
        } else if (format === 'markdown') {
          body = { msg_type: 2, markdown: { content } };
        } else {
          body = { content, msg_type: 0 };
        }
        if (keyboard) body.keyboard = keyboard;
        // Split long text into chunks QQ accepts; retry each send once on failure.
        const chunks = (!media && content && content.length > 1800)
          ? content.match(/[\s\S]{1,1800}/g) : [null];
        let last = null;
        for (let i = 0; i < chunks.length; i++) {
          const b = { ...body };
          if (chunks[i] !== null) {
            if (format === 'markdown') b.markdown = { content: chunks[i] };
            else b.content = chunks[i];
            if (i > 0) delete b.keyboard;
          }
          if (msg_id) { b.msg_id = msg_id; b.msg_seq = Math.floor(Math.random() * 100000) + i; }
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const r = await fetch(path, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `QQBot ${token}` },
                body: JSON.stringify(b),
              });
              last = { ok: r.ok, status: r.status, result: await r.json().catch(() => ({})) };
              if (r.ok || r.status < 500) break;
            } catch (e) { last = { ok: false, status: 0, result: String(e) }; }
          }
          if (!last.ok) break;
        }
        return json({ ...last, chunks: chunks.length }, last.ok ? 200 : 502);
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },
};
