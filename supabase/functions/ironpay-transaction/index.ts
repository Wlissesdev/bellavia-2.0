import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const IRONPAY_API_URL = "https://api.ironpayapp.com.br/api/public/v1";

function getAllowedOrigins(): Set<string> {
  const configured = Deno.env.get("ALLOWED_ORIGINS") || Deno.env.get("STORE_BASE_URL") || "https://bellavia-2-0.vercel.app";
  return new Set(configured.split(",").map((value) => value.trim()).filter(Boolean).map((value) => new URL(value).origin));
}

function corsFor(origin: string | null): Record<string, string> | null {
  if (!origin || !getAllowedOrigins().has(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(data: unknown, status: number, cors: Record<string, string>) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function cleanString(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function digits(value: unknown): string {
  return typeof value === "string" ? value.replace(/\D/g, "") : "";
}

function getServiceClient() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("Supabase server configuration missing");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function isAdmin(req: Request): Promise<boolean> {
  const authorization = req.headers.get("authorization") || "";
  const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!token || !url || !anonKey || !serviceKey) return false;

  const authClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: authData, error: authError } = await authClient.auth.getUser(token);
  if (authError || !authData.user) return false;

  const serviceClient = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: role, error: roleError } = await serviceClient
    .from("user_roles")
    .select("role")
    .eq("user_id", authData.user.id)
    .eq("role", "admin")
    .maybeSingle();

  return !roleError && Boolean(role);
}

async function providerRequest(path: string, token: string, init: RequestInit = {}) {
  const separator = path.includes("?") ? "&" : "?";
  return await fetch(`${IRONPAY_API_URL}${path}${separator}api_token=${encodeURIComponent(token)}`, {
    ...init,
    headers: { Accept: "application/json", ...(init.headers || {}) },
    signal: AbortSignal.timeout(20000),
  });
}

serve(async (req) => {
  const cors = corsFor(req.headers.get("origin"));
  if (!cors) return new Response("Origin not allowed", { status: 403 });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405, cors);

  let action = "unknown";
  try {
    const contentLength = Number(req.headers.get("content-length") || "0");
    if (contentLength > 64 * 1024) return json({ success: false, error: "Request too large" }, 413, cors);

    const body = await req.json();
    action = cleanString(body?.action, 40);
    const providerToken = Deno.env.get("IRONPAY_API_TOKEN");
    if (!providerToken) return json({ success: false, error: "Payment service is not configured" }, 503, cors);

    const supabase = getServiceClient();

    // Public access is limited to guest checkout. Admin actions require a valid
    // Supabase session AND an explicit admin role in the database.
    if (action !== "create_transaction" && !(await isAdmin(req))) {
      return json({ success: false, error: "Administrator authentication required" }, 403, cors);
    }

    if (action === "create_transaction") {
      const rawCart = body?.cart;
      const customerInput = body?.customer;
      const paymentMethod = cleanString(body?.payment_method, 20);

      if (!Array.isArray(rawCart) || rawCart.length < 1 || rawCart.length > 10) {
        return json({ success: false, error: "Invalid cart" }, 400, cors);
      }
      if (!["pix", "billet"].includes(paymentMethod)) {
        return json({ success: false, error: "Use PIX or boleto. Card checkout is disabled until secure provider tokenization is configured." }, 400, cors);
      }
      if (!customerInput || typeof customerInput !== "object") {
        return json({ success: false, error: "Invalid customer data" }, 400, cors);
      }

      const customer = {
        name: cleanString(customerInput.name, 100),
        email: cleanString(customerInput.email, 255).toLowerCase(),
        phone: digits(customerInput.phone),
        document: digits(customerInput.document),
        street_name: cleanString(customerInput.street_name, 200),
        number: cleanString(customerInput.number, 10),
        complement: cleanString(customerInput.complement, 100),
        neighborhood: cleanString(customerInput.neighborhood, 100),
        city: cleanString(customerInput.city, 100),
        state: cleanString(customerInput.state, 2).toUpperCase(),
        zip_code: digits(customerInput.zip_code),
      };

      if (customer.name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)
        || customer.phone.length < 10 || customer.phone.length > 13
        || customer.document.length !== 11 || customer.street_name.length < 3
        || !customer.number || customer.neighborhood.length < 2
        || customer.city.length < 2 || customer.state.length !== 2
        || customer.zip_code.length !== 8) {
        return json({ success: false, error: "Check the customer and delivery fields" }, 400, cors);
      }

      const requestedItems = rawCart.map((item: any) => ({
        id: cleanString(item?.id, 64),
        quantity: Number(item?.quantity),
        size: cleanString(item?.size, 20),
        color: cleanString(item?.color, 40),
      }));

      if (requestedItems.some((item: any) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item.id)
        || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 10)) {
        return json({ success: false, error: "Invalid cart item" }, 400, cors);
      }

      const ids = [...new Set(requestedItems.map((item: any) => item.id))];
      const { data: products, error: productsError } = await supabase
        .from("products")
        .select("id,name,price,image_url,sizes,colors,stock,active,ironpay_product_hash,ironpay_offer_hash")
        .in("id", ids)
        .eq("active", true);

      if (productsError) {
        console.error("Checkout catalogue lookup failed");
        return json({ success: false, error: "Unable to verify products right now" }, 503, cors);
      }

      const productById = new Map((products || []).map((product: any) => [product.id, product]));
      if (productById.size !== ids.length) {
        return json({ success: false, error: "A product is no longer available" }, 409, cors);
      }

      let totalAmountCents = 0;
      const orderItems: Array<Record<string, unknown>> = [];
      const providerCart: Array<Record<string, unknown>> = [];

      for (const item of requestedItems) {
        const product: any = productById.get(item.id);
        if (!product || !product.ironpay_product_hash || !product.ironpay_offer_hash) {
          return json({ success: false, error: "A product is not ready for secure checkout. Please contact the store." }, 409, cors);
        }
        const price = Number(product.price);
        const priceCents = Math.round(price * 100);
        if (!Number.isFinite(price) || priceCents < 500 || priceCents > 100000000) {
          return json({ success: false, error: "A product has an invalid price" }, 409, cors);
        }
        if (Number(product.stock) < item.quantity) {
          return json({ success: false, error: "Insufficient stock for a product in your cart" }, 409, cors);
        }
        const sizes = Array.isArray(product.sizes) ? product.sizes : [];
        const colors = Array.isArray(product.colors) ? product.colors : [];
        if ((sizes.length && !sizes.includes(item.size)) || (colors.length && !colors.includes(item.color))) {
          return json({ success: false, error: "A selected product option is unavailable" }, 409, cors);
        }

        totalAmountCents += priceCents * item.quantity;
        orderItems.push({
          id: product.id,
          name: product.name,
          price,
          size: item.size,
          color: item.color,
          quantity: item.quantity,
        });
        providerCart.push({
          product_hash: product.ironpay_product_hash,
          title: product.name,
          cover: product.image_url || null,
          price: priceCents,
          quantity: item.quantity,
          operation_type: 1,
          tangible: true,
        });
      }

      if (!Number.isSafeInteger(totalAmountCents) || totalAmountCents <= 0) {
        return json({ success: false, error: "Invalid order total" }, 400, cors);
      }

      const supabaseUrl = Deno.env.get("SUPABASE_URL");
      const webhookSecret = Deno.env.get("IRONPAY_WEBHOOK_SECRET");
      if (!supabaseUrl || !webhookSecret) {
        return json({ success: false, error: "Secure payment confirmation is not configured" }, 503, cors);
      }

      const webhookUrl = `${supabaseUrl.replace(/\/$/, "")}/functions/v1/ironpay-webhook?token=${encodeURIComponent(webhookSecret)}`;
      const firstProduct: any = productById.get(requestedItems[0].id);
      const transactionPayload = {
        amount: totalAmountCents,
        offer_hash: firstProduct.ironpay_offer_hash,
        payment_method: paymentMethod,
        customer: {
          name: customer.name,
          email: customer.email,
          phone_number: customer.phone,
          document: customer.document,
          street_name: customer.street_name,
          number: customer.number,
          complement: customer.complement,
          neighborhood: customer.neighborhood,
          city: customer.city,
          state: customer.state,
          zip_code: customer.zip_code,
        },
        cart: providerCart,
        expire_in_days: 1,
        transaction_origin: "api",
        installments: 1,
        postback_url: webhookUrl,
      };

      console.info("Creating payment transaction", {
        paymentMethod,
        itemCount: orderItems.length,
        amountCents: totalAmountCents,
      });

      const providerResponse = await providerRequest("/transactions", providerToken, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(transactionPayload),
      });
      const providerData = await providerResponse.json().catch(() => null);
      if (!providerResponse.ok || providerData?.success === false || !providerData?.data) {
        console.error("Payment provider rejected transaction", { status: providerResponse.status });
        return json({ success: false, error: "The payment provider could not create the transaction" }, 502, cors);
      }

      const providerTransaction = providerData.data;
      const transactionHash = providerTransaction.hash || providerTransaction.transaction_hash;
      if (typeof transactionHash !== "string" || !transactionHash) {
        console.error("Payment provider response did not include a transaction identifier");
        return json({ success: false, error: "The payment provider returned an invalid response" }, 502, cors);
      }

      const pixCode = providerTransaction.pix?.pix_qr_code || providerTransaction.pix_code || null;
      const expiresAt = providerTransaction.expires_at || null;
      const { error: orderError } = await supabase.from("orders").insert({
        customer_name: customer.name,
        customer_email: customer.email,
        customer_phone: customer.phone,
        customer_address: [
          customer.street_name, customer.number, customer.complement,
          customer.neighborhood, customer.city, customer.state, customer.zip_code,
        ].filter(Boolean).join(", "),
        items: orderItems,
        total: totalAmountCents / 100,
        pix_code: pixCode,
        ironpay_transaction_hash: transactionHash,
        ironpay_payment_method: paymentMethod,
        ironpay_payment_status: providerTransaction.status || providerTransaction.payment_status || "pending",
        ironpay_expires_at: expiresAt,
        ironpay_raw: {
          transaction_hash: transactionHash,
          status: providerTransaction.status || providerTransaction.payment_status || "pending",
          expires_at: expiresAt,
        },
        status: "pending",
      });

      if (orderError) {
        console.error("Payment was created but the local order record could not be saved");
        return json({ success: false, error: "Payment was created, but the order could not be recorded. Contact the store with your transaction reference.", transaction_reference: transactionHash }, 502, cors);
      }

      return json({ success: true, data: providerTransaction }, 200, cors);
    }

    if (action === "get_transaction") {
      const hash = cleanString(body?.hash, 128);
      if (!hash) return json({ success: false, error: "Transaction reference is required" }, 400, cors);
      const { data: order } = await supabase.from("orders").select("id").eq("ironpay_transaction_hash", hash).maybeSingle();
      if (!order) return json({ success: false, error: "Transaction not found" }, 404, cors);
      const response = await providerRequest(`/transactions/${encodeURIComponent(hash)}`, providerToken);
      const data = await response.json().catch(() => null);
      return json(data || { success: false }, response.ok ? 200 : 502, cors);
    }

    if (action === "refund_transaction") {
      const hash = cleanString(body?.hash, 128);
      const amountCents = Number(body?.amount);
      if (!hash || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
        return json({ success: false, error: "A valid transaction reference and refund amount in cents are required" }, 400, cors);
      }
      const { data: order } = await supabase.from("orders").select("id,total,status").eq("ironpay_transaction_hash", hash).maybeSingle();
      if (!order || order.status !== "paid" || amountCents > Math.round(Number(order.total) * 100)) {
        return json({ success: false, error: "Refund is not allowed for this order" }, 409, cors);
      }
      const response = await providerRequest(`/transactions/${encodeURIComponent(hash)}/refund`, providerToken, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: amountCents }),
      });
      const data = await response.json().catch(() => null);
      return json(data || { success: false }, response.ok ? 200 : 502, cors);
    }

    if (action === "get_offers") {
      const response = await providerRequest("/products", providerToken);
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.success === false) return json({ success: false, error: "Unable to load payment offers" }, 502, cors);
      const offers: Record<string, string> = {};
      if (Array.isArray(data?.data)) {
        for (const product of data.data) {
          if (Array.isArray(product.offers) && product.offers[0]?.hash) offers[product.title] = product.offers[0].hash;
        }
      }
      return json({ success: true, offers }, 200, cors);
    }

    return json({ success: false, error: "Action not allowed" }, 400, cors);
  } catch (error) {
    console.error("IronPay transaction handler failed", {
      action,
      reason: error instanceof Error ? error.name : "unknown",
    });
    return json({ success: false, error: "Unable to process the request right now" }, 500, corsFor(req.headers.get("origin")) || {});
  }
});
