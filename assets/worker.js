// QQ -> Cloudflare Worker + D1 queue -> Muse -> Worker -> QQ
// Secrets (wrangler secret put): QQ_BOT_SECRET, QUEUE_TOKEN
// Vars: QQ_APP_ID, ALLOWED_OPENIDS (comma list, empty = allow all). Bindings: DB (D1).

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
      if (!authed(req, env)) return json({ error: 'unauthorized' }, 401);
      if (url.pathname === '/claim' && req.method === 'POST') {
        const cutoff = Date.now() - 10 * 60 * 1000;
        // Atomic claim: one UPDATE ... RETURNING so concurrent pollers never get the same event.
        const { results } = await env.DB.prepare(
          `UPDATE events SET status='processing', claimed_at=?
           WHERE id IN (SELECT id FROM events WHERE status='pending'
             OR (status='processing' AND claimed_at < ?) ORDER BY received_at LIMIT 20)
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
        const { target_type, target_id, content, msg_id, format, media } = await req.json();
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
        if (msg_id) { body.msg_id = msg_id; body.msg_seq = Math.floor(Math.random() * 100000); }
        const r = await fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `QQBot ${token}` },
          body: JSON.stringify(body),
        });
        const d = await r.json().catch(() => ({}));
        return json({ ok: r.ok, status: r.status, result: d }, r.ok ? 200 : 502);
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },
};
