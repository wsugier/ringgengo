// RinggenGO! Edge Function „push-senden“: Web-Push für Chat und Postfach.
// Aufruf vom Client nach dem Senden (mit Nutzer-Login). Secret nötig: VAPID_PRIVATE_KEY.
const VAPID_PUBLIC = "BLRiYuQ7eXJuTjOT0pZ24EtQThmaOeyrMqQB4KCOSEgWmqc6d85AEp5kiiyPNUo9nEKaUz3GfhJoeY0wCtoclWs";
const VAPID_SUBJECT = "mailto:info@ringgengo.de";

function b64urlToBytes(s: string): Uint8Array {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64url(b: ArrayBuffer | Uint8Array): string {
  const bytes = b instanceof Uint8Array ? b : new Uint8Array(b);
  let bin = "";
  bytes.forEach((x) => bin += String.fromCharCode(x));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

async function vapidJwt(audience: string, privateKeyB64: string): Promise<string> {
  const pub = b64urlToBytes(VAPID_PUBLIC);
  const jwk = {
    kty: "EC", crv: "P-256",
    x: bytesToB64url(pub.slice(1, 33)),
    y: bytesToB64url(pub.slice(33, 65)),
    d: privateKeyB64,
  };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = bytesToB64url(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = bytesToB64url(new TextEncoder().encode(JSON.stringify({
    aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT,
  })));
  const signingInput = header + "." + payload;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signingInput));
  return signingInput + "." + bytesToB64url(sig);
}

async function encryptPayload(p256dh: string, auth: string, payload: string): Promise<Uint8Array> {
  const uaPublic = b64urlToBytes(p256dh);
  const authSecret = b64urlToBytes(auth);
  const serverKeys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const serverPublicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", serverKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, serverKeys.privateKey, 256));
  const prk = await hmac(authSecret, ecdhSecret);
  const keyInfo = concat(new TextEncoder().encode("WebPush: info" + String.fromCharCode(0)), uaPublic, serverPublicRaw);
  const ikm = await hmac(prk, concat(keyInfo, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk2 = await hmac(salt, ikm);
  const cek = (await hmac(prk2, concat(new TextEncoder().encode("Content-Encoding: aes128gcm" + String.fromCharCode(0)), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk2, concat(new TextEncoder().encode("Content-Encoding: nonce" + String.fromCharCode(0)), new Uint8Array([1])))).slice(0, 12);
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const plain = concat(new TextEncoder().encode(payload), new Uint8Array([2]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, plain));
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([serverPublicRaw.length]), serverPublicRaw, cipher);
}

async function sendPush(sub: { endpoint: string; p256dh: string; auth: string }, payloadText: string, vapidPrivate: string): Promise<number> {
  const audience = new URL(sub.endpoint).origin;
  const jwt = await vapidJwt(audience, vapidPrivate);
  const body = await encryptPayload(sub.p256dh, sub.auth, payloadText);
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      "Authorization": "vapid t=" + jwt + ", k=" + VAPID_PUBLIC,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      "TTL": "86400",
    },
    body: body,
  });
  return res.status;
}

async function deliver(subs: { endpoint: string; p256dh: string; auth: string }[], payloadObj: unknown, vapidPrivate: string, supabaseUrl: string, serviceKey: string): Promise<Response> {
  let sent = 0;
  for (const sub of subs) {
    try {
      const status = await sendPush(sub, JSON.stringify(payloadObj), vapidPrivate);
      if (status >= 200 && status < 300) sent++;
      else if (status === 404 || status === 410) {
        await fetch(supabaseUrl + "/rest/v1/push_subscriptions?endpoint=eq." + encodeURIComponent(sub.endpoint), {
          method: "DELETE",
          headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey },
        });
      }
    } catch (_e) { /* einzelnes Abo überspringen */ }
  }
  return Response.json({ sent: sent });
}

Deno.serve(async (req: Request) => {
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const vapidPrivate = Deno.env.get("VAPID_PRIVATE_KEY")!;
    const authHeader = req.headers.get("Authorization") || "";
    const userRes = await fetch(supabaseUrl + "/auth/v1/user", { headers: { Authorization: authHeader, apikey: serviceKey } });
    if (!userRes.ok) return new Response("unauthorized", { status: 401 });
    const sender = await userRes.json();
    const input = await req.json();
    const svcHeaders = { apikey: serviceKey, Authorization: "Bearer " + serviceKey };

    if (input.kind === "chat") {
      const subs = await fetch(supabaseUrl + "/rest/v1/push_subscriptions?select=*", { headers: svcHeaders }).then((r) => r.json());
      const settings = await fetch(supabaseUrl + "/rest/v1/user_settings?select=user_id,chat_muted", { headers: svcHeaders }).then((r) => r.json()).catch(() => []);
      const muted = new Set((Array.isArray(settings) ? settings : []).filter((x: { chat_muted?: boolean }) => x.chat_muted).map((x: { user_id: string }) => x.user_id));
      const targets = (subs || []).filter((x: { user_id: string }) => x.user_id !== sender.id && !muted.has(x.user_id));
      return await deliver(targets, {
        title: "RinggenGO! – Chat",
        body: (input.sender_name || "Jemand") + " hat im Kanal " + (input.channel_label || "Chat") + " geschrieben.",
        tag: "ringgengo-chat",
        url: "/",
      }, vapidPrivate, supabaseUrl, serviceKey);
    }

    if (input.kind === "postfach") {
      const usersData = await fetch(supabaseUrl + "/auth/v1/admin/users?per_page=200", { headers: svcHeaders }).then((r) => r.json());
      const users = usersData.users || [];
      const nachname = String(input.nachname || "").trim().toLowerCase();
      const briefkasten = String(input.briefkasten || "").trim();
      const recipient = users.find((u: { user_metadata?: Record<string, unknown> }) => {
        const meta = u.user_metadata || {};
        const dn = String(meta.display_name || "");
        const parts = dn.trim().split(/\s+/);
        const last = (parts[parts.length - 1] || "").toLowerCase();
        if (last !== nachname) return false;
        if (briefkasten) return String(meta.briefkastennummer || "") === briefkasten;
        return true;
      });
      if (!recipient) return Response.json({ sent: 0, note: "recipient not found" });
      const pSettings = await fetch(supabaseUrl + "/rest/v1/user_settings?select=postfach_muted&user_id=eq." + recipient.id, { headers: svcHeaders }).then((r) => r.json()).catch(() => []);
      if (Array.isArray(pSettings) && pSettings[0] && pSettings[0].postfach_muted) return Response.json({ sent: 0, note: "postfach muted" });
      const subs = await fetch(supabaseUrl + "/rest/v1/push_subscriptions?select=*&user_id=eq." + recipient.id, { headers: svcHeaders }).then((r) => r.json());
      return await deliver(subs || [], {
        title: "RinggenGO! – Postfach",
        body: (input.sender_name || "Jemand") + " hat dir eine Nachricht geschickt.",
        tag: "ringgengo-postfach",
        url: "/",
      }, vapidPrivate, supabaseUrl, serviceKey);
    }

    if (input.kind === "beitrag") {
      const role = (sender.user_metadata && sender.user_metadata.role) || "";
      if (role !== "admin") return new Response("forbidden", { status: 403 });
      const subs = await fetch(supabaseUrl + "/rest/v1/push_subscriptions?select=*", { headers: svcHeaders }).then((r) => r.json());
      const targets = (subs || []).filter((x: { user_id: string }) => x.user_id !== sender.id);
      return await deliver(targets, {
        title: "RinggenGO! – Aktuelles",
        body: String(input.title || "Neuer Beitrag in Aktuelles"),
        tag: "ringgengo-beitrag",
        url: "/",
      }, vapidPrivate, supabaseUrl, serviceKey);
    }

    return new Response("bad kind", { status: 400 });
  } catch (e) {
    return new Response(String(e), { status: 500 });
  }
});
