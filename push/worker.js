/* Withy reminders: a tiny Cloudflare Worker that sends the app's notifications on time.
   Setup (all in the Cloudflare dashboard, no command line):
     1. Workers & Pages > Create > Worker. Name it, deploy, then "Edit code" and paste this whole file. Deploy.
     2. Storage & Databases > KV > Create a namespace (any name).
     3. Back in the Worker: Settings > Bindings > Add > KV namespace. Variable name: PUSH. Pick the namespace.
     4. Settings > Trigger events (Cron Triggers) > Add > "* * * * *" (every minute).
     5. Copy the Worker's URL (https://<name>.<you>.workers.dev) and put it in the app.
   The Worker makes its own signing keys the first time it runs and keeps them in KV.
   It stores, per person: their devices' push addresses and the next week of reminders (title, text, time).
   Nothing else about them. Payloads are end-to-end encrypted to each device. */

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const json = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { 'Content-Type': 'application/json', ...CORS } });
const enc = new TextEncoder();
const b64u = buf => { let s = ''; new Uint8Array(buf).forEach(b => s += String.fromCharCode(b)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
const unb64u = str => { str = str.replace(/-/g, '+').replace(/_/g, '/'); while (str.length % 4) str += '='; const bin = atob(str), out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out };
const cat = (...a) => { const n = a.reduce((s, x) => s + x.length, 0), o = new Uint8Array(n); let p = 0; a.forEach(x => { o.set(x, p); p += x.length }); return o };
const validKey = k => typeof k === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(k);

/* ---------- signing keys (VAPID), made once ---------- */
async function vapid(env) {
  let v = await env.PUSH.get('vapid', 'json');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
    v = { jwk, pub: b64u(raw) };
    await env.PUSH.put('vapid', JSON.stringify(v));
  }
  return v;
}
async function vapidHeader(v, endpoint) {
  const aud = new URL(endpoint).origin;
  const h = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const c = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://gentlestart.github.io' })));
  const key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(h + '.' + c));
  return 'vapid t=' + h + '.' + c + '.' + b64u(sig) + ', k=' + v.pub;
}

/* ---------- payload encryption (RFC 8291, aes128gcm) ---------- */
async function hmac(key, data) { const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return new Uint8Array(await crypto.subtle.sign('HMAC', k, data)) }
async function encryptPayload(sub, text, saltIn, asKeys) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const as = asKeys || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const prkKey = await hmac(auth, ecdh);
  const ikm = await hmac(prkKey, cat(enc.encode('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])));
  const salt = saltIn || crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  const head = new Uint8Array(21); head.set(salt, 0); new DataView(head.buffer).setUint32(16, 4096); head[20] = 65;
  return cat(head, asPub, ct);
}
async function sendPush(env, sub, msg) {
  const v = await vapid(env);
  const body = await encryptPayload(sub, JSON.stringify(msg));
  const r = await fetch(sub.endpoint, { method: 'POST', body, headers: { Authorization: await vapidHeader(v, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '1800', Urgency: 'high' } });
  return r.status;
}

/* ---------- per-person record: { subs:[...], items:[{at,title,body,tag}], up } ---------- */
const rec = async (env, k) => (await env.PUSH.get('u:' + k, 'json')) || { subs: [], items: [] };
const put = (env, k, r) => env.PUSH.put('u:' + k, JSON.stringify(r));

async function deliverDue(env) {
  const now = Date.now();
  let cursor;
  do {
    const page = await env.PUSH.list({ prefix: 'u:', cursor });
    for (const k of page.keys) {
      const r = await env.PUSH.get(k.name, 'json'); if (!r || !r.items || !r.items.length) continue;
      const due = r.items.filter(i => i.at <= now), keep = r.items.filter(i => i.at > now);
      if (!due.length) continue;
      const fresh = due.filter(i => now - i.at < 20 * 60 * 1000);   /* skip anything missed by more than 20 minutes */
      const dead = new Set();
      for (const it of fresh) for (const s of r.subs) {
        try { const st = await sendPush(env, s, { title: it.title, body: it.body, tag: it.tag || '' }); if (st === 404 || st === 410) dead.add(s.endpoint) } catch (e) {}
      }
      r.items = keep; r.subs = r.subs.filter(s => !dead.has(s.endpoint));
      await env.PUSH.put(k.name, JSON.stringify(r));
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const path = new URL(req.url).pathname;
    try {
      if (req.method === 'GET' && path === '/key') return json({ key: (await vapid(env)).pub });
      if (req.method !== 'POST') return json({ ok: true, hello: 'Withy reminders' });
      const b = await req.json(); if (!validKey(b.key)) return json({ error: 'bad key' }, 400);
      const r = await rec(env, b.key);
      if (path === '/sub') {
        const s = b.sub; if (!s || !s.endpoint || !s.keys || !s.keys.p256dh || !s.keys.auth) return json({ error: 'bad sub' }, 400);
        r.subs = r.subs.filter(x => x.endpoint !== s.endpoint).concat([{ endpoint: s.endpoint, keys: s.keys }]).slice(-6);
        await put(env, b.key, r); return json({ ok: true });
      }
      if (path === '/unsub') { r.subs = r.subs.filter(x => x.endpoint !== b.endpoint); await put(env, b.key, r); return json({ ok: true }) }
      if (path === '/schedule') {
        const now = Date.now(), items = (Array.isArray(b.items) ? b.items : []).filter(i => i && i.at > now && i.at < now + 8 * 864e5)
          .slice(0, 120).map(i => ({ at: +i.at, title: String(i.title || '').slice(0, 80), body: String(i.body || '').slice(0, 200), tag: String(i.tag || '').slice(0, 60) }));
        r.items = items; r.up = now; await put(env, b.key, r); return json({ ok: true, n: items.length });
      }
      if (path === '/test') {
        let sent = 0; for (const s of r.subs) { try { const st = await sendPush(env, s, { title: 'Withy', body: 'Reminders are working on this device.', tag: 'test' }); if (st < 300) sent++ } catch (e) {} }
        return json({ ok: true, sent, devices: r.subs.length });
      }
      return json({ error: 'not found' }, 404);
    } catch (e) { return json({ error: String(e && e.message || e) }, 500) }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(deliverDue(env)) },
  /* exposed for testing */
  _encryptPayload: encryptPayload, _vapidHeader: vapidHeader
};
