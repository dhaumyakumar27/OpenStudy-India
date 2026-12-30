/**
 * CAForge Cloudflare Worker Backend
 * Endpoints:
 *   GET  /api/health
 *   POST /api/create-order     (Razorpay order creation — server-authoritative pricing!)
 *   POST /api/verify-payment   (HMAC-SHA256 verification + Supabase user_purchases upsert)
 *   GET  /api/download         (verifies Supabase JWT + active purchase -> streams file from R2 NOTES_BUCKET)
 *
 * Required Worker Secrets (DO NOT commit values!):
 *   RAZORPAY_KEY_ID
 *   RAZORPAY_KEY_SECRET
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 * Optional R2 Binding in wrangler.toml:
 *   NOTES_BUCKET (for paid .zip concise HTML/MD packs)
 */

const PRODUCT_PRICES_PAISE = {
  "fnd-p1-master": { amount: 29900, key: "paid/fnd-p1-master.zip" },
  "fnd-all-pass":  { amount: 79900, key: "paid/fnd-all-pass.zip" },
  "int-all-pass":  { amount: 149900, key: "paid/int-all-pass.zip" },
  "fin-all-pass":  { amount: 249900, key: "paid/fin-all-pass.zip" },
};

function corsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function json(data, status, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(env) },
  });
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function getUserFromJwt(jwt, env) {
  if (!jwt || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${jwt}`, apikey: env.SUPABASE_SERVICE_ROLE_KEY },
  });
  return res.ok ? res.json() : null;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(env) });
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return json({
        ok: true,
        service: "caforge-api",
        has_razorpay: Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET),
        has_supabase: Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY),
        has_r2: Boolean(env.NOTES_BUCKET),
      }, 200, env);
    }

    if (url.pathname === "/api/create-order" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const product = PRODUCT_PRICES_PAISE[body.product_id];
      if (!product) return json({ error: "Invalid product_id" }, 400, env);

      const auth = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") || "";
      const user = await getUserFromJwt(auth, env);
      if (!user) return json({ error: "Authentication required" }, 401, env);

      const basic = btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`);
      const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: product.amount,
          currency: "INR",
          receipt: `cf_${body.product_id}_${Date.now()}`.slice(0, 40),
          notes: { user_id: user.id, product_id: body.product_id },
        }),
      });
      const rzpData = await rzpRes.json();
      if (!rzpRes.ok) return json({ error: rzpData.error?.description || "Razorpay order failed" }, 502, env);
      return json({ order_id: rzpData.id, amount: rzpData.amount, currency: rzpData.currency }, 200, env);
    }

    if (url.pathname === "/api/verify-payment" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature, product_id } = body;
      const product = PRODUCT_PRICES_PAISE[product_id];
      if (!product || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return json({ error: "Missing payment fields" }, 400, env);
      }

      const auth = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") || "";
      const user = await getUserFromJwt(auth, env);
      if (!user) return json({ error: "Authentication required" }, 401, env);

      const expected = await hmacSha256Hex(env.RAZORPAY_KEY_SECRET, `${razorpay_order_id}|${razorpay_payment_id}`);
      if (expected !== razorpay_signature) {
        return json({ error: "Invalid payment signature" }, 403, env);
      }

      const supaRes = await fetch(`${env.SUPABASE_URL}/rest/v1/user_purchases`, {
        method: "POST",
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates",
        },
        body: JSON.stringify({
          user_id: user.id,
          product_id,
          amount_paise: product.amount,
          currency: "INR",
          status: "active",
          razorpay_order_id,
          razorpay_payment_id,
        }),
      });
      if (!supaRes.ok) return json({ error: "Failed to record purchase" }, 502, env);
      return json({ ok: true, unlocked: product_id }, 200, env);
    }

    if (url.pathname === "/api/download" && request.method === "GET") {
      const productId = url.searchParams.get("product") || "";
      const jwt = url.searchParams.get("token") || request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") || "";
      const product = PRODUCT_PRICES_PAISE[productId];
      if (!product) return json({ error: "Unknown product" }, 404, env);

      const user = await getUserFromJwt(jwt, env);
      if (!user) return json({ error: "Sign in required" }, 401, env);

      const check = await fetch(
        `${env.SUPABASE_URL}/rest/v1/user_purchases?user_id=eq.${encodeURIComponent(user.id)}&product_id=eq.${encodeURIComponent(productId)}&status=eq.active&select=id`,
        { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` } }
      );
      const rows = await check.json();
      if (!Array.isArray(rows) || rows.length === 0) {
        return json({ error: "Purchase not found for this account" }, 403, env);
      }

      if (!env.NOTES_BUCKET) return json({ error: "R2 bucket NOTES_BUCKET not bound yet" }, 501, env);
      const obj = await env.NOTES_BUCKET.get(product.key);
      if (!obj) return json({ error: "Pack file not uploaded to R2 yet" }, 404, env);

      return new Response(obj.body, {
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${productId}.zip"`,
          ...corsHeaders(env),
        },
      });
    }

    return json({ error: "Not found" }, 404, env);
  },
};
