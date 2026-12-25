import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const IRONPAY_API_URL = "https://api.ironpayapp.com.br/api/public/v1";

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

serve(async (req) => {
  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const webhookSecret = Deno.env.get("IRONPAY_WEBHOOK_SECRET");
    const ironpayToken = Deno.env.get("IRONPAY_API_TOKEN");

    if (!supabaseUrl || !serviceRoleKey || !webhookSecret || !ironpayToken) {
      console.error("Webhook security configuration is incomplete");
      return json({ success: false, error: "Webhook is not configured" }, 503);
    }

    const url = new URL(req.url);
    const receivedSecret = req.headers.get("x-ironpay-webhook-secret") || url.searchParams.get("token") || "";
    if (!constantTimeEqual(receivedSecret, webhookSecret)) {
      return json({ success: false, error: "Unauthorized" }, 401);
    }

    const payload = await req.json();
    const transactionHash = payload?.transaction_hash || payload?.hash || payload?.data?.transaction_hash || payload?.data?.hash;
    if (typeof transactionHash !== "string" || transactionHash.length < 8 || transactionHash.length > 128) {
      return json({ success: false, error: "Invalid transaction reference" }, 400);
    }

    const verifyResponse = await fetch(
      `${IRONPAY_API_URL}/transactions/${encodeURIComponent(transactionHash)}?api_token=${encodeURIComponent(ironpayToken)}`,
      { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15000) },
    );
    if (!verifyResponse.ok) {
      console.error("Payment provider verification request failed", { status: verifyResponse.status });
      return json({ success: false, error: "Payment verification unavailable" }, 502);
    }

    const verification = await verifyResponse.json();
    const verifiedTransaction = verification?.data || verification;
    const verifiedHash = verifiedTransaction?.hash || verifiedTransaction?.transaction_hash;
    const verifiedStatus = verifiedTransaction?.status || verifiedTransaction?.payment_status;
    if (verifiedHash && verifiedHash !== transactionHash) {
      return json({ success: false, error: "Transaction reference mismatch" }, 409);
    }
    if (verifiedStatus !== "paid") {
      return json({ success: true, verified: false, status: "not_paid" }, 202);
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: order, error: lookupError } = await supabase
      .from("orders")
      .select("id,status")
      .eq("ironpay_transaction_hash", transactionHash)
      .maybeSingle();

    if (lookupError) throw lookupError;
    if (!order) return json({ success: false, error: "Order not found" }, 404);
    if (order.status === "paid") return json({ success: true, already_paid: true });

    const { error: updateError } = await supabase
      .from("orders")
      .update({
        status: "paid",
        ironpay_payment_status: "paid",
        payment_confirmed_at: new Date().toISOString(),
        ironpay_raw: {
          transaction_hash: transactionHash,
          verified_status: "paid",
          verified_at: new Date().toISOString(),
        },
      })
      .eq("id", order.id);

    if (updateError) throw updateError;
    return json({ success: true, verified: true });
  } catch (error) {
    console.error("IronPay webhook processing failed", {
      reason: error instanceof Error ? error.name : "unknown",
    });
    return json({ success: false, error: "Webhook processing failed" }, 500);
  }
});
