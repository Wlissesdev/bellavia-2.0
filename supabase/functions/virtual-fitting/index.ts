import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

const MAX_REQUEST_BYTES = 9 * 1024 * 1024;
const MAX_USER_IMAGE_BYTES = 6 * 1024 * 1024;
const ALLOWED_SIZES = new Set(["PP", "P", "M", "G", "GG", "XGG"]);
const IMAGE_DATA_URL = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

function allowedOrigins(): Set<string> {
  const configured = Deno.env.get("ALLOWED_ORIGINS") || Deno.env.get("STORE_BASE_URL") || "";
  return new Set(configured.split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => new URL(entry).origin));
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLength)
    : "";
}

function validUserImage(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = value.match(IMAGE_DATA_URL);
  if (!match) return false;
  const estimatedBytes = Math.floor((match[2].length * 3) / 4);
  return estimatedBytes > 0 && estimatedBytes <= MAX_USER_IMAGE_BYTES;
}

function validClothingImage(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const imageUrl = new URL(value);
    if (imageUrl.protocol !== "https:") return false;
    const hosts = new Set<string>();
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const storeBaseUrl = Deno.env.get("STORE_BASE_URL");
    const extraHosts = Deno.env.get("ALLOWED_IMAGE_HOSTS") || "";
    for (const candidate of [supabaseUrl, storeBaseUrl, ...extraHosts.split(",")]) {
      if (!candidate) continue;
      try {
        hosts.add(new URL(candidate.includes("://") ? candidate : `https://${candidate}`).hostname);
      } catch {
        // Ignore malformed optional host entries.
      }
    }
    return hosts.has(imageUrl.hostname);
  } catch {
    return false;
  }
}

function json(data: unknown, status: number, cors: Record<string, string>) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

serve(async (req) => {
  const origin = req.headers.get("origin");
  const allowed = allowedOrigins();
  if (!origin || !allowed.has(origin)) return new Response("Origin not allowed", { status: 403 });
  const cors = corsHeaders(origin);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);

  try {
    const contentLength = Number(req.headers.get("content-length") || "0");
    if (contentLength > MAX_REQUEST_BYTES) return json({ error: "Image request is too large." }, 413, cors);

    const body = await req.json();
    const userImage = body?.userImage;
    const clothingImage = body?.clothingImage;
    const clothingName = cleanText(body?.clothingName, 120);
    const selectedSize = cleanText(body?.selectedSize, 3);
    const userHeight = body?.userHeight == null ? null : Number(body.userHeight);

    if (!validUserImage(userImage)) {
      return json({ error: "Envie uma imagem JPEG, PNG ou WebP de até 6 MB." }, 400, cors);
    }
    if (!validClothingImage(clothingImage)) {
      return json({ error: "Imagem do produto inválida ou fora dos domínios autorizados." }, 400, cors);
    }
    if (!clothingName || !ALLOWED_SIZES.has(selectedSize)) {
      return json({ error: "Produto ou tamanho inválido." }, 400, cors);
    }
    if (userHeight !== null && (!Number.isInteger(userHeight) || userHeight < 100 || userHeight > 250)) {
      return json({ error: "Altura inválida." }, 400, cors);
    }

    const apiKey = Deno.env.get("AI_GATEWAY_API_KEY") || Deno.env.get("LOVABLE_API_KEY");
    if (!apiKey) return json({ error: "Serviço de IA não está configurado." }, 503, cors);

    const gateway = Deno.env.get("AI_GATEWAY_URL") || "https://ai.gateway.lovable.dev/v1/chat/completions";
    const gatewayUrl = new URL(gateway);
    if (gatewayUrl.protocol !== "https:" || gatewayUrl.hostname !== "ai.gateway.lovable.dev") {
      return json({ error: "Gateway de IA não autorizado." }, 503, cors);
    }

    const sizeDescriptions: Record<string, string> = {
      PP: "extra small",
      P: "small",
      M: "medium",
      G: "large",
      GG: "extra large",
      XGG: "double extra large",
    };
    const heightContext = userHeight ? ` Altura informada: ${userHeight} cm.` : "";
    const prompt = `Create a product try-on preview using the supplied user photo and product photo. Product: ${clothingName}. Selected size: ${selectedSize} (${sizeDescriptions[selectedSize]}).${heightContext} Preserve the person's identity and render the garment as a product visualization. Do not infer sensitive personal attributes.`;

    const response = await fetch(gatewayUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "google/gemini-3-pro-image-preview",
        messages: [{
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: userImage } },
            { type: "image_url", image_url: { url: clothingImage } },
          ],
        }],
        modalities: ["image", "text"],
      }),
      signal: AbortSignal.timeout(60000),
    });

    if (!response.ok) {
      console.warn("[virtual-fitting] AI gateway returned status", response.status);
      if (response.status === 429) return json({ error: "Limite temporário de geração atingido. Tente novamente mais tarde." }, 429, cors);
      if (response.status === 402) return json({ error: "Serviço de geração indisponível no momento." }, 503, cors);
      return json({ error: "Não foi possível gerar a imagem no momento." }, 502, cors);
    }

    const responseLength = Number(response.headers.get("content-length") || "0");
    if (responseLength > 12 * 1024 * 1024) return json({ error: "Resposta do serviço de IA excedeu o limite." }, 502, cors);

    const data = await response.json();
    let generatedImage: string | null = null;
    const message = data?.choices?.[0]?.message;
    const content = message?.content;

    if (typeof content === "string") {
      const match = content.match(/data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+/);
      if (match && match[0].length <= 12 * 1024 * 1024) generatedImage = match[0];
    }
    if (!generatedImage && Array.isArray(message?.images) && message.images[0]) {
      const image = message.images[0];
      const candidate = image.image_url?.url || image.url;
      if (typeof candidate === "string" && candidate.startsWith("data:image/")) generatedImage = candidate;
    }
    if (!generatedImage && Array.isArray(message?.parts)) {
      for (const part of message.parts) {
        if (part.inline_data?.data && ["image/png", "image/jpeg", "image/webp"].includes(part.inline_data.mime_type)) {
          const candidate = `data:${part.inline_data.mime_type};base64,${part.inline_data.data}`;
          if (candidate.length <= 12 * 1024 * 1024) generatedImage = candidate;
          break;
        }
      }
    }

    if (!generatedImage) {
      console.warn("[virtual-fitting] AI gateway response did not contain an accepted image format");
      return json({ error: "Não foi possível gerar a imagem. Tente novamente." }, 502, cors);
    }

    const description = typeof content === "string" ? cleanText(content, 500) : "Prévia gerada.";
    return json({ generatedImage, description }, 200, cors);
  } catch (error) {
    console.error("[virtual-fitting] Request failed", { reason: error instanceof Error ? error.name : "unknown" });
    return json({ error: "Não foi possível processar a solicitação." }, 500, cors);
  }
});
