import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const IRONPAY_API_URL = 'https://api.ironpayapp.com.br/api/public/v1';

function allowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  const configured = Deno.env.get('ALLOWED_ORIGINS') || Deno.env.get('STORE_BASE_URL') || 'https://bellavia-2-0.vercel.app';
  const allowed = configured.split(',').map((entry) => entry.trim()).filter(Boolean);
  return allowed.some((entry) => {
    try { return new URL(entry).origin === origin; } catch { return false; }
  });
}

async function requireAdmin(req: Request): Promise<boolean> {
  const token = (req.headers.get('authorization') || '').match(/^Bearer\\s+(.+)$/i)?.[1];
  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!token || !url || !anonKey || !serviceKey) return false;
  const authClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await authClient.auth.getUser(token);
  if (error || !data.user) return false;
  const adminClient = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: role, error: roleError } = await adminClient
    .from('user_roles')
    .select('role')
    .eq('user_id', data.user.id)
    .eq('role', 'admin')
    .maybeSingle();
  return !roleError && Boolean(role);
}


// Map Bellavia categories to IronPay category IDs
const categoryMap: Record<string, number> = {
  'camisetas': 1,
  'camisas': 1,
  'polos': 1,
  'regatas': 1,
  'moletons': 1,
  'outros': 1,
};

const normalize = (value: string) => (value || '').trim().toLowerCase();

serve(async (req) => {
  const origin = req.headers.get('origin');
  if (!allowedOrigin(origin)) return new Response('Origin not allowed', { status: 403 });
  const corsHeaders = {
    'Access-Control-Allow-Origin': origin!,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: corsHeaders });
  if (!(await requireAdmin(req))) {
    return new Response(JSON.stringify({ success: false, error: 'Administrator authentication required' }), {
      status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const IRONPAY_API_TOKEN = Deno.env.get('IRONPAY_API_TOKEN');
    if (!IRONPAY_API_TOKEN) {
      throw new Error('IRONPAY_API_TOKEN não configurado');
    }

    const STORE_BASE_URL = Deno.env.get('STORE_BASE_URL');
    if (!STORE_BASE_URL || new URL(STORE_BASE_URL).protocol !== 'https:') {
      throw new Error('STORE_BASE_URL must be configured as an HTTPS origin');
    }
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceKey) throw new Error('Supabase server configuration missing');
    const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

    const body = await req.json();
    const action = body?.action;
    const productId = typeof body?.product?.id === 'string' ? body.product.id : '';
    if (!['create_product', 'update_product', 'delete_product', 'list_products'].includes(action)) {
      return new Response(JSON.stringify({ success: false, error: 'Action not allowed' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    if (action !== 'list_products' && !productId) {
      return new Response(JSON.stringify({ success: false, error: 'Product id is required' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    let product: any = null;
    if (productId) {
      const { data, error } = await supabase.from('products').select('*').eq('id', productId).maybeSingle();
      if (error) throw error;
      if (!data) return new Response(JSON.stringify({ success: false, error: 'Product not found' }), {
        status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
      product = data;
    }

    const salePage = `${STORE_BASE_URL.replace(/\/$/, '')}/produto/${product?.id}`;

    const listProducts = async () => {
      const listResponse = await fetch(
        `${IRONPAY_API_URL}/products?api_token=${IRONPAY_API_TOKEN}`,
        {
          method: 'GET',
          headers: { 'Accept': 'application/json' },
        }
      );

      const listData = await listResponse.json();
      if (!listResponse.ok || listData?.success === false) {
        throw new Error(listData?.message || `Erro ao listar produtos no IronPay: ${JSON.stringify(listData)}`);
      }

      return Array.isArray(listData?.data) ? listData.data : [];
    };

    const resolveExistingProduct = async () => {
      if (product?.ironpay_product_hash) {
        return product.ironpay_product_hash as string;
      }

      const products = await listProducts();
      const bySalePage = products.find((p: any) =>
        typeof p?.sale_page === 'string' && normalize(p.sale_page) === normalize(salePage)
      );
      const byTitle = products.find((p: any) => normalize(p?.title || '') === normalize(product?.name || ''));
      return (bySalePage || byTitle)?.hash as string | undefined;
    };

    const createOffer = async (productHash: string, priceInCents: number) => {
      const offerPayload = {
        title: `${product.name} - Oferta Principal`,
        cover: product.image_url || '',
        amount: priceInCents,
      };

      const offerResponse = await fetch(
        `${IRONPAY_API_URL}/products/${productHash}/offers?api_token=${IRONPAY_API_TOKEN}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify(offerPayload),
        }
      );

      const offerData = await offerResponse.json();
      if (!offerResponse.ok || offerData?.success === false) {
        throw new Error(offerData?.message || `Erro ao criar oferta no IronPay: ${JSON.stringify(offerData)}`);
      }

      const offerHash = offerData?.data?.hash || offerData?.data?.offer_hash;
      if (!offerHash) {
        throw new Error(`Resposta inválida ao criar oferta no IronPay: ${JSON.stringify(offerData)}`);
      }

      return { offerData, offerHash };
    };

    const createProductWithOffer = async () => {
      const priceInCents = Math.round(product.price * 100);

      const productPayload = {
        title: product.name,
        cover: product.image_url || '',
        sale_page: salePage,
        payment_type: 1,
        product_type: 'fisico',
        delivery_type: 2,
        id_category: categoryMap[product.category] || 1,
        amount: priceInCents,
      };

      console.log('Creating product in IronPay:', productPayload);

      const createResponse = await fetch(
        `${IRONPAY_API_URL}/products?api_token=${IRONPAY_API_TOKEN}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify(productPayload),
        }
      );

      const createData = await createResponse.json();
      console.log('IronPay create product response:', createData);

      if (!createResponse.ok || createData?.success === false) {
        throw new Error(createData?.message || `Erro ao criar produto no IronPay: ${JSON.stringify(createData)}`);
      }

      const productHash = createData?.data?.hash;
      if (!productHash) {
        throw new Error(`Resposta inválida ao criar produto no IronPay: ${JSON.stringify(createData)}`);
      }

      console.log('Creating offer in IronPay for product:', productHash);
      const { offerData, offerHash } = await createOffer(productHash, priceInCents);
      console.log('IronPay create offer response:', offerData);

      return { createData, offerData, productHash, offerHash };
    };

    // Create product in IronPay
    if (action === 'create_product') {
      const { createData, offerData, productHash, offerHash } = await createProductWithOffer();

      return new Response(
        JSON.stringify({
          success: true,
          product: createData.data,
          offer: offerData.success ? offerData.data : null,
          ironpay_product_hash: productHash,
          ironpay_offer_hash: offerHash,
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Update product in IronPay
    if (action === 'update_product') {
      console.log('Update product requested:', product.name);

      const priceInCents = Math.round(product.price * 100);
      const productHash = await resolveExistingProduct();

      if (!productHash) {
        console.log('No existing product found in IronPay, falling back to create_product');
        const { createData, offerData, productHash: newProductHash, offerHash } = await createProductWithOffer();

        return new Response(
          JSON.stringify({
            success: true,
            product: createData.data,
            offer: offerData.success ? offerData.data : null,
            ironpay_product_hash: newProductHash,
            ironpay_offer_hash: offerHash,
          }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const updatePayload = {
        title: product.name,
        cover: product.image_url || '',
        sale_page: salePage,
        id_category: categoryMap[product.category] || 1,
        amount: priceInCents,
      };

      const updateResponse = await fetch(
        `${IRONPAY_API_URL}/products/${productHash}?api_token=${IRONPAY_API_TOKEN}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify(updatePayload),
        }
      );

      const updateData = await updateResponse.json();
      console.log('IronPay update product response:', updateData);

      if (!updateResponse.ok || updateData?.success === false) {
        console.log('IronPay update failed, falling back to create_product');
        const { createData, offerData, productHash: newProductHash, offerHash } = await createProductWithOffer();

        return new Response(
          JSON.stringify({
            success: true,
            product: createData.data,
            offer: offerData.success ? offerData.data : null,
            ironpay_product_hash: newProductHash,
            ironpay_offer_hash: offerHash,
          }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { offerData, offerHash } = await createOffer(productHash, priceInCents);
      console.log('IronPay create offer (update) response:', offerData);

      return new Response(
        JSON.stringify({
          success: true,
          product: updateData?.data || { hash: productHash },
          offer: offerData?.data || null,
          ironpay_product_hash: productHash,
          ironpay_offer_hash: offerHash,
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Delete product from IronPay
    if (action === 'delete_product') {
      console.log('Delete product requested:', product.name);
      
      // Try to find and delete the product
      const listResponse = await fetch(
        `${IRONPAY_API_URL}/products?api_token=${IRONPAY_API_TOKEN}`,
        {
          method: 'GET',
          headers: { 'Accept': 'application/json' },
        }
      );
      
      const listData = await listResponse.json();
      
      if (listData.success && listData.data) {
        const existingProduct = listData.data.find((p: any) => 
          p.title === product.name || p.title.includes(product.name)
        );
        
        if (existingProduct) {
          console.log('Found product to delete in IronPay:', existingProduct.hash);
          // Attempt to delete (if IronPay supports it)
          // For now we just log it
          return new Response(
            JSON.stringify({
              success: false,
              error: 'A API de pagamento não confirmou a exclusão remota. O produto pode continuar cadastrado no provedor.',
              product_reference: existingProduct.hash,
            }),
            { status: 501, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
      }
      
      return new Response(
        JSON.stringify({ success: true, message: 'Exclusão registrada' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // List products
    if (action === 'list_products') {
      const response = await fetch(
        `${IRONPAY_API_URL}/products?api_token=${IRONPAY_API_TOKEN}`,
        {
          method: 'GET',
          headers: { 'Accept': 'application/json' },
        }
      );

      const data = await response.json();
      console.log('IronPay list products response:', data);

      return new Response(
        JSON.stringify(data),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({ error: 'Ação inválida' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('IronPay sync failed', { reason: error instanceof Error ? error.name : 'unknown' });
    return new Response(
      JSON.stringify({ error: 'Não foi possível sincronizar o produto.', success: false }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
