import worker from '../assets/worker.js';
const rows = new Map();
const DB = { prepare(sql){ return { _args:[], bind(...a){this._args=a; return this;},
  async run(){ if(sql.startsWith('INSERT')){ const [id,type,author,group,payload,ts]=this._args;
      if(!rows.has(id)) rows.set(id,{id,type,author_openid:author,group_openid:group,payload,status:'pending',received_at:ts}); }
    if(sql.includes("status='processing'")){ const [ts]=this._args; for(const r of rows.values()) if(r.status==='pending') Object.assign(r,{status:'processing',claimed_at:ts}); }
    if(sql.includes("status='done'")){ const [ts,id]=this._args; Object.assign(rows.get(id),{status:'done',done_at:ts}); }
    return {}; },
  async first(){ const v=[...rows.values()]; return {pending:v.filter(r=>r.status==='pending').length,processing:0,oldest:null}; },
  async all(){ if(sql.includes('RETURNING')){ const [ts]=this._args; const out=[...rows.values()].filter(r=>r.status==='pending');
      for(const r of out) Object.assign(r,{status:'processing',claimed_at:ts}); return {results:out}; }
    return {results:[...rows.values()].filter(r=>r.status==='pending')}; } }; } };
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

// whitelist: stranger dropped, owner kept
const env2 = { ...env, ALLOWED_OPENIDS: 'owner1' };
async function signedEvent(id, author) {
  const t = String(Math.floor(Date.now()/1000));
  const b = JSON.stringify({op:0,t:'C2C_MESSAGE_CREATE',id,d:{id:id+'m',content:'x',author:{user_openid:author}}});
  let rr = await worker.fetch(new Request('https://x/webhook',{method:'POST',body:JSON.stringify({op:13,d:{plain_token:b,event_ts:t}})}), env2);
  const sg = (await rr.json()).signature;
  return worker.fetch(new Request('https://x/webhook',{method:'POST',headers:{'x-signature-timestamp':t,'x-signature-ed25519':sg},body:b}), env2);
}
await signedEvent('e-stranger','stranger9');
console.log('whitelist stranger rows', rows.size);
await signedEvent('e-owner','owner1');
console.log('whitelist owner rows', rows.size);

// --- reply: markdown, media, long-text split (fetch stubbed) ---
const sent = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.includes('getAppAccessToken'))
    return Response.json({ access_token: 'tok', expires_in: 7200 });
  if (u.endsWith('/files'))
    return Response.json({ file_info: 'FI' });
  sent.push(JSON.parse(opts.body));
  return Response.json({ id: 'm' + sent.length });
};
const reply = body => worker.fetch(new Request('https://x/reply', {
  method: 'POST',
  headers: { authorization: 'Bearer qtok', 'content-type': 'application/json' },
  body: JSON.stringify(body),
}), env);
r = await reply({ target_type: 'c2c', target_id: 'u1', content: '**hi**', format: 'markdown' });
console.log('markdown', r.status, sent.at(-1).msg_type);
r = await reply({ target_type: 'c2c', target_id: 'u1', content: '图', media: { file_type: 1, url: 'https://e/a.png' } });
console.log('media', r.status, sent.at(-1).msg_type, sent.at(-1).media.file_info);
const before = sent.length;
r = await reply({ target_type: 'c2c', target_id: 'u1', content: 'x'.repeat(4000), msg_id: 'q1' });
console.log('split', r.status, 'chunks sent', sent.length - before);
r = await worker.fetch(new Request('https://x/stats'), env);
console.log('stats', r.status, JSON.stringify(await r.json()));

// --- group whitelist ---
const env3 = { ...env, ALLOWED_GROUPS: 'group-ok' };
const groupEvent = (id, gid) => {
  const body = JSON.stringify({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', id,
    d: { id: id + 'm', content: 'hi', group_openid: gid, author: { member_openid: 'm1' } } });
  return { body };
};
async function signed(envX, body) {
  const { privateKey } = await (async () => {
    let seed = envX.QQ_BOT_SECRET; while (seed.length < 32) seed += envX.QQ_BOT_SECRET;
    const prefix = Uint8Array.from('302e020100300506032b657004220420'.match(/../g).map(h => parseInt(h, 16)));
    const pkcs8 = new Uint8Array(prefix.length + 32);
    pkcs8.set(prefix); pkcs8.set(new TextEncoder().encode(seed.slice(0, 32)), prefix.length);
    return { privateKey: await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']) };
  })();
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(ts + body));
  return new Request('https://x/webhook', { method: 'POST', body,
    headers: { 'x-signature-timestamp': ts,
      'x-signature-ed25519': [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('') } });
}
const rowsBefore = rows.size;
await worker.fetch(await signed(env3, groupEvent('e-gbad', 'group-bad').body), env3);
await worker.fetch(await signed(env3, groupEvent('e-gok', 'group-ok').body), env3);
console.log('group whitelist bad dropped, ok queued:', rows.size - rowsBefore === 1);
