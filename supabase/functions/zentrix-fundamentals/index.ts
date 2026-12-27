import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "private, max-age=300" },
  });

const supportedStocks = new Set([
  "QQQ","SPY","DIA","AAPL","MSFT","NVDA","AMZN","GOOGL","META","TSLA","AMD",
]);

async function getSiftingData(apiKey: string, path: string) {
  const response = await fetch("https://api.sifting.io" + path, {
    headers: { "X-API-Key": apiKey, "Accept": "application/json" },
    signal: AbortSignal.timeout(12_000),
  });
  const body = await response.text();
  let payload: any;
  try { payload = JSON.parse(body); }
  catch { throw new Error("SiftingIO returned a non-JSON response (HTTP " + response.status + ")."); }
  if (!response.ok) {
    const detail = String(payload?.message ?? payload?.error ?? "Provider request failed").slice(0, 180);
    throw new Error("SiftingIO HTTP " + response.status + ": " + detail);
  }
  return payload;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const publishable = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}").default;
    const secret = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default;
    if (!url || !publishable || !secret) return reply({ error: "Supabase server configuration is incomplete" }, 503);

    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return reply({ error: "Authentication required" }, 401);
    const userClient = createClient(url, publishable, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return reply({ error: "Invalid or expired session" }, 401);

    const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: owner, error: ownerError } = await admin.from("zentrix_owner_access")
      .select("user_id").eq("user_id", userData.user.id).maybeSingle();
    if (ownerError || !owner) return reply({ error: "This Zentrix workspace is private to its owner.", code: "PRIVATE_WORKSPACE" }, 403);

    const body = await req.json();
    const symbol = String(body?.symbol ?? "").trim().toUpperCase();
    if (!supportedStocks.has(symbol)) {
      return reply({ error: "Fundamentals are available only for supported US-listed stocks and ETFs.", supported_symbols: [...supportedStocks] }, 400);
    }

    const apiKey = String(Deno.env.get("SIFTINGIO_API_KEY") ?? "").trim();
    if (!apiKey) return reply({ error: "SiftingIO is not configured. Add SIFTINGIO_API_KEY to Supabase Edge Function Secrets." }, 503);

    const ticker = encodeURIComponent(symbol);
    const [profile, ratios, filings] = await Promise.all([
      getSiftingData(apiKey, "/v1/fnd/stocks/" + ticker + "/profile"),
      getSiftingData(apiKey, "/v1/fnd/stocks/" + ticker + "/ratios"),
      getSiftingData(apiKey, "/v1/fnd/stocks/" + ticker + "/filings?limit=5"),
    ]);

    return reply({
      ok: true,
      provider: "SiftingIO",
      symbol,
      retrieved_at: new Date().toISOString(),
      profile,
      ratios,
      filings,
      coverage_note: "Fundamentals are reported company data derived from SEC filings. They are not live valuation multiples or investment recommendations.",
      unavailable_valuation_multiples: ["P/E", "P/B", "EV/EBITDA"],
    });
  } catch (error) {
    const detail = String((error as any)?.message ?? error).slice(0, 300);
    console.error("ZENTRIX SiftingIO fundamentals request failed", { detail });
    return reply({ error: "SiftingIO fundamentals request failed", detail }, 502);
  }
});
