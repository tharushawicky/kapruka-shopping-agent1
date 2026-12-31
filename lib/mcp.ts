import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const KAPRUKA_MCP_URL = "https://mcp.kapruka.com/mcp";
const MCP_TIMEOUT_MS = 20_000;

// Calls a tool on the remote Kapruka MCP server and returns its raw text.
// Kapruka reports failures as plain "Error ..." text, so those are thrown here.
async function callMcpTool(toolName: string, params: Record<string, unknown>): Promise<string> {
  const client = new Client({ name: "kapruka-shopping-agent", version: "1.0.0" });

  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(KAPRUKA_MCP_URL)), {
      timeout: MCP_TIMEOUT_MS,
    });
    const response = await client.callTool(
      { name: toolName, arguments: { params: { ...params, response_format: "json" } } },
      undefined,
      { timeout: MCP_TIMEOUT_MS }
    );

    const content = (response.content as Array<{ type: string; text?: string }>)?.[0];
    const text = content?.type === "text" ? content.text ?? "" : "";
    if (response.isError || !text || text.startsWith("Error")) {
      throw new Error(text || `Kapruka returned an empty response for ${toolName}`);
    }
    return text;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Interface representing a Kapruka product
 */
export interface Product {
  id: string;
  name: string;
  summary: string;
  price: {
    amount: number | null;
    currency: string;
  };
  compare_at_price: {
    amount: number;
    currency: string;
  } | null;
  in_stock: boolean;
  stock_level: string;
  image_url: string | null;
  category: {
    id: string;
    name: string;
    slug: string;
  };
  url: string;
}

/**
 * Searches Kapruka catalog for products
 */
export async function searchProducts(
  query: string,
  options: { category?: string | null; minPrice?: number | null; maxPrice?: number | null } = {}
): Promise<Product[]> {
  const text = await callMcpTool("kapruka_search_products", {
    q: query,
    category: options.category || null,
    min_price: options.minPrice ?? null,
    max_price: options.maxPrice ?? null,
    in_stock_only: true,
    limit: 10,
  });
  // An empty search comes back as a sentence rather than JSON
  if (text.startsWith("No products found")) return [];
  return JSON.parse(text).results || [];
}

/**
 * Fetches product category list
 */
export async function browseCategories() {
  const text = await callMcpTool("kapruka_list_categories", { depth: 1 });
  return JSON.parse(text).categories || [];
}

// Resolves free-text input (e.g. "kollupitiya") to a Kapruka delivery city name
async function resolveCity(cityInput: string): Promise<string> {
  const text = await callMcpTool("kapruka_list_delivery_cities", { query: cityInput, limit: 5 });
  if (!text.trimStart().startsWith("{")) return cityInput;
  const cities: Array<{ name: string }> = JSON.parse(text).cities || [];
  const exact = cities.find((c) => c.name.toLowerCase() === cityInput.trim().toLowerCase());
  return (exact || cities[0])?.name || cityInput;
}

/** Today's date in Sri Lanka as YYYY-MM-DD */
export function getSriLankaDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Colombo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/**
 * Gets a delivery quote for a specific city and date.
 * With the cart, Kapruka returns the exact fee checkout will charge.
 */
export async function getDeliveryQuote(
  cityInput: string,
  deliveryDate?: string | null,
  cart: Array<{ product_id: string; quantity: number }> = []
) {
  const city = await resolveCity(cityInput);
  const lines = cart.map(({ product_id, quantity }) => ({ product_id, quantity }));
  const check = async (productId: string | null) =>
    JSON.parse(
      await callMcpTool("kapruka_check_delivery", {
        city,
        delivery_date: deliveryDate || getSriLankaDate(),
        product_id: productId,
        cart: lines.length > 0 ? lines : null,
      })
    );

  // Some items (food, cakes, liquor) only reach certain cities, so every item is checked
  const quotes = await Promise.all(lines.length > 0 ? lines.map((l) => check(l.product_id)) : [check(null)]);
  const blockedIndex = quotes.findIndex((q) => !q.available);
  if (blockedIndex === -1) return quotes[0];
  return { ...quotes[blockedIndex], blocked_product_id: lines[blockedIndex]?.product_id };
}

/**
 * Creates guest checkout order and returns payment link
 */
export async function createGuestCheckout(params: {
  cart: Array<{ product_id: string; quantity: number; icing_text?: string | null }>;
  recipient: { name: string; phone: string };
  delivery: { address: string; city: string; location_type?: string; date: string; instructions?: string | null };
  sender: { name: string; anonymous?: boolean };
  gift_message?: string | null;
}) {
  const text = await callMcpTool("kapruka_create_order", {
    cart: params.cart,
    recipient: {
      name: params.recipient.name,
      phone: params.recipient.phone,
    },
    delivery: {
      address: params.delivery.address,
      city: await resolveCity(params.delivery.city),
      location_type: params.delivery.location_type || "house",
      date: params.delivery.date,
      instructions: params.delivery.instructions || null,
    },
    sender: {
      name: params.sender.name,
      anonymous: params.sender.anonymous || false,
    },
    gift_message: params.gift_message || null,
    currency: "LKR",
  });
  return JSON.parse(text);
}
