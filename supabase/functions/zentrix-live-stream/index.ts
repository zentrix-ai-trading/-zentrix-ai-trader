const corsHeaders: Record<string,string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
Deno.serve((req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  return new Response(JSON.stringify({
    ok: false,
    retired: true,
    error: "This legacy market-data endpoint has been retired. ZENTRIX uses Vela for charting and BiQuote as its sole market-data provider."
  }), {
    status: 410,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
});
