import worker from '../assets/worker.js';
const rows = new Map();
const DB = { prepare(sql){ return { _args:[], bind(...a){this._args=a; return this;},
  async run(){ if(sql.startsWith('INSERT')){ const [id,type,author,group,payload,ts]=this._args;
      if(!rows.has(id)) rows.set(id,{id,type,author_openid:author,group_openid:group,payload,status:'pending',received_at:ts}); }
    if(sql.includes("status='processing'")){ const [ts,id]=this._args; Object.assign(rows.get(id),{status:'processing',claimed_at:ts}); }
    if(sql.includes("status='done'")){ const [ts,id]=this._args; Object.assign(rows.get(id),{status:'done',done_at:ts}); }
    return {}; },
  async first(){ const v=[...rows.values()]; return {pending:v.filter(r=>r.status==='pending').length,processing:0,oldest:null}; },
  async all(){ return {results:[...rows.values()].filter(r=>r.status==='pending')}; } }; } };
const env = { QQ_BOT_SECRET:'test-secret-123', QUEUE_TOKEN:'qtok', QQ_APP_ID:'1', DB };
let r = await worker.fetch(new Request('https://x/webhook',{method:'POST',body:JSON.stringify({op:13,d:{plain_token:'abc',event_ts:'123'}})}), env);
let d = await r.json(); console.log('op13', d.plain_token, d.signature.length);
const ts = String(Math.floor(Date.now()/1000));
const body = JSON.stringify({op:0,t:'C2C_MESSAGE_CREATE',id:'e1',d:{id:'m1',content:'hi',author:{user_openid:'u1'}}});
r = await worker.fetch(new Request('https://x/webhook',{method:'POST',body:JSON.stringify({op:13,d:{plain_token:body,event_ts:ts}})}), env);
const sig = (await r.json()).signature;
r = await worker.fetch(new Request('https://x/webhook',{method:'POST',headers:{'x-signature-timestamp':ts,'x-signature-ed25519':sig},body}), env);
console.log('event', r.status, await r.text(), 'rows', rows.size);
r = await worker.fetch(new Request('https://x/peek'), env); console.log('peek', await r.text());
r = await worker.fetch(new Request('https://x/claim',{method:'POST',headers:{authorization:'Bearer qtok'}}), env);
console.log('claim', (await r.json()).events.length);
r = await worker.fetch(new Request('https://x/claim',{method:'POST'}), env); console.log('unauth', r.status);
