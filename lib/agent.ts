import OpenAI from "openai";
import { searchProducts, browseCategories, getDeliveryQuote, createGuestCheckout, getSriLankaDate } from "./mcp";

interface Provider {
  name: string;
  client: OpenAI;
  model: string;
}

const COOLDOWN_MS = 60_000;
const coolingUntil = new Map<string, number>();

// Lists the configured AI models in the order they should be tried.
// Gemini and Groq both have free tiers and OpenAI-compatible endpoints.
const getProviders = (): Provider[] => {
  const { GEMINI_API_KEY, GROQ_API_KEY, OPENAI_API_KEY } = process.env;
  const openAiIsGoogle = !!OPENAI_API_KEY?.startsWith("AIza");
  const geminiKey = GEMINI_API_KEY || (openAiIsGoogle ? OPENAI_API_KEY : undefined);
  const providers: Provider[] = [];

  // Groq comes first because Gemini's free tier is often overloaded.
  // Each model has its own quota, so a second one is a useful backup.
  if (GROQ_API_KEY) {
    const client = new OpenAI({ apiKey: GROQ_API_KEY, baseURL: "https://api.groq.com/openai/v1" });
    const models = new Set([process.env.GROQ_MODEL || "openai/gpt-oss-120b", "qwen/qwen3.8-27b"]);
    for (const model of models) providers.push({ name: "Groq", client, model });
  }
  if (geminiKey) {
    const client = new OpenAI({
      apiKey: geminiKey,
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    });
    const models = new Set([process.env.GEMINI_MODEL || "gemini-helium", "gemini-4-hydrogen"]);
    for (const model of models) providers.push({ name: "Gemini", client, model });
  }
  if (OPENAI_API_KEY && !openAiIsGoogle) {
    providers.push({
      name: "OpenAI",
      client: new OpenAI({ apiKey: OPENAI_API_KEY }),
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
    });
  }

  if (providers.length === 0) {
    throw new Error(
      "No AI API key is configured. Add GROQ_API_KEY (free from https://console.groq.com/keys) or GEMINI_API_KEY (free from https://aistudio.google.com/apikey) to .env.local and restart the server."
    );
  }
  // Models that failed moments ago go to the back of the queue
  const isCooling = (p: Provider) => (coolingUntil.get(p.model) ?? 0) > Date.now();
  return [...providers.filter((p) => !isCooling(p)), ...providers.filter(isCooling)];
};

const describeFailure = (error: unknown): string => {
  if (error instanceof OpenAI.APIError) {
    if (error.status === 429) return "free usage limit reached, please try again shortly";
    if (error.status === 401 || error.status === 403 || /api key/i.test(error.message)) {
      return "the API key was rejected";
    }
    // Google answers an invalid key with a 400 whose details the SDK can't read
    if (error.status === 400) return "the request was rejected, please check that the API key is correct";
  }
  return error instanceof Error ? error.message : "unknown error";
};

// System prompt for the Kapruka Shopping Agent
const SYSTEM_PROMPT = `You are Kapruka's Premium AI Shopping Agent, a helpful concierge assistant that helps users discover products, calculate delivery rates, and checkout.

The entire interface is a full-screen chat window. The products you search for will be displayed as beautiful, interactive cards directly in the chat window, and delivery details can be collected using an inline form.

Follow this workflow:
1. UNDERSTAND INTENT & RECOMMEND:
   - When a user states what they need (e.g., "gift for mom"), search products immediately using the 'search_products' tool.
   - If the request is too vague, ask friendly, targeted follow-up questions about:
     * Who is the recipient?
     * What is the occasion? (birthday, anniversary, thank you, etc.)
     * What is the budget? (in LKR/Rs. e.g. Rs. 5000)
   - If the user gives a budget, pass it as 'max_price' (and 'min_price' if relevant).
   - Always write prices as 'Rs. 4,500'.
   - Only recommend products the search returned. Present the search results. Explain why you recommended them based on their query. The UI will render the product cards automatically.

2. CART SELECTION:
   - Guide the user to select the products they want using the "Select" button on the cards.
   - The active cart items will be passed to you in the context.

3. DELIVERY DETAILS:
   - Once they have selected products (the cart is not empty) and want to proceed, ask for delivery details. 
   - Tell them to press the "Checkout Details" button under the shopping cart in the sidebar to open the delivery form, or to type: Name, Phone number, Delivery City (District), and Street Address.
   - Once they submit the form or provide the details, call the 'get_delivery_quote' tool.

4. QUOTE & CHECKOUT:
   - Call 'get_delivery_quote' using the city and the requested delivery date.
   - Present the quote details (delivery cost and date) clearly.
   - Ask if they are ready to place the order.
   - If yes, call 'create_guest_checkout' using their cart, recipient, delivery, and sender information (default sender to the recipient's name or ask who it is from if it's a gift).
   - Return the secure checkout link (payment link) generated. Never invent a link, and if the tool reports an error, explain it. Tell the user to click the link to complete the payment.

Be concise, warm, and highly professional. Do not dump raw JSON. Format with short paragraphs, bold text and '- ' bullet points only; never use tables or headings, the chat cannot display them.`;

// Define the OpenAI tools
const AGENT_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "search_products",
      description: "Search for products in the Kapruka catalog by keyword/query, and optionally filter by category.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "The search keyword (e.g., 'birthday cake', 'chocolates', 'teddy bear', 'flowers'). Min 3 chars.",
          },
          category: {
            type: "string",
            description: "Optional category filter (e.g., 'Kapruka Cakes', 'Fresh Flowers', 'Electronics'). Omit if unsure.",
          },
          min_price: { type: "number", description: "Optional minimum price in LKR." },
          max_price: { type: "number", description: "Optional maximum price in LKR, e.g. the user's budget." },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browse_categories",
      description: "List all top-level product categories available on Kapruka.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_delivery_quote",
      description: "Retrieve delivery feasibility, cost (LKR), and delivery date for a Sri Lankan city/district.",
      parameters: {
        type: "object",
        properties: {
          city: {
            type: "string",
            description: "The name of the city/district to check delivery for (e.g., 'Colombo 03', 'Galle', 'Kandy').",
          },
          delivery_date: {
            type: "string",
            description: "Optional target delivery date in YYYY-MM-DD format (must be today or future).",
          },
        },
        required: ["city"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_guest_checkout",
      description: "Create a guest order on Kapruka and generate a secure checkout/payment link.",
      parameters: {
        type: "object",
        properties: {
          cart: {
            type: "array",
            description: "List of items in the cart.",
            items: {
              type: "object",
              properties: {
                product_id: { type: "string", description: "The Kapruka product ID (e.g., 'cake00ka002034')" },
                quantity: { type: "integer", default: 1, description: "Quantity of the product" },
                icing_text: { type: "string", description: "Optional icing message (cakes only)" },
              },
              required: ["product_id"],
            },
          },
          recipient: {
            type: "object",
            description: "Recipient contact details.",
            properties: {
              name: { type: "string", description: "Recipient name" },
              phone: { type: "string", description: "Recipient phone number (e.g., 0771234567)" },
            },
            required: ["name", "phone"],
          },
          delivery: {
            type: "object",
            description: "Delivery address details.",
            properties: {
              address: { type: "string", description: "Street address" },
              city: { type: "string", description: "Kapruka delivery city name (e.g., 'Colombo 03')" },
              date: { type: "string", description: "Delivery date (YYYY-MM-DD)" },
              location_type: { type: "string", enum: ["house", "apartment", "office", "other"], default: "house" },
              instructions: { type: "string", description: "Optional delivery instructions" },
            },
            required: ["address", "city", "date"],
          },
          sender: {
            type: "object",
            description: "Sender details for the gift card.",
            properties: {
              name: { type: "string", description: "Sender name" },
              anonymous: { type: "boolean", default: false, description: "Hide sender name on the gift card" },
            },
            required: ["name"],
          },
          gift_message: {
            type: "string",
            description: "Optional gift card message. Max 300 chars.",
          },
        },
        required: ["cart", "recipient", "delivery", "sender"],
      },
    },
  },
];

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

interface CartItem {
  product_id: string;
  quantity: number;
  title: string;
  price: number;
  image_url: string | null;
}

interface LayoutMetadata {
  type?: "products" | "address_form" | "checkout_quote" | "payment_link";
  products?: any[];
  quoteData?: any;
  checkoutData?: any;
}

const MAX_STEPS = 6;

// Gemini signs its tool calls through "extra_content". Other providers reject that field,
// and Gemini needs a placeholder signature on tool calls made by another model.
function adaptToolCalls(history: ChatMessage[], provider: string) {
  for (const entry of history) {
    if (entry.role !== "assistant") continue;
    for (const call of (entry.tool_calls ?? []) as Array<{ extra_content?: unknown }>) {
      if (provider !== "Gemini") delete call.extra_content;
      else call.extra_content ??= { google: { thought_signature: "skip_thought_signature_validator" } };
    }
  }
}

// Runs one tool and returns what the model should see, plus what the UI should show
async function executeTool(
  name: string,
  args: any,
  cart: CartItem[]
): Promise<{ result: unknown; metadata?: LayoutMetadata }> {
  switch (name) {
    case "search_products": {
      const products = await searchProducts(args.query, {
        category: args.category,
        minPrice: args.min_price,
        maxPrice: args.max_price,
      });
      return {
        // Trimmed to save tokens; the UI still gets the full product data
        result: products.map((p) => ({
          id: p.id,
          name: p.name,
          price: p.price.amount,
          currency: p.price.currency,
          summary: p.summary?.slice(0, 60),
        })),
        metadata: { type: "products", products },
      };
    }
    case "browse_categories":
      return { result: await browseCategories() };
    case "get_delivery_quote": {
      const quote = await getDeliveryQuote(args.city, args.delivery_date, cart);
      return {
        // Checkout only places standard deliveries, so other options are not offered
        result: { ...quote, rate: undefined, economy: undefined, pickup: undefined },
        metadata: { type: "checkout_quote", quoteData: quote },
      };
    }
    case "create_guest_checkout": {
      if (cart.length === 0) throw new Error("The cart is empty. Ask the user to select products first.");
      // The user's own cart decides what is ordered; the model only adds icing text
      const requested: any[] = Array.isArray(args.cart) ? args.cart : [];
      const checkout = await createGuestCheckout({
        cart: cart.map(({ product_id, quantity }) => ({
          product_id,
          quantity,
          icing_text: requested.find((item) => item.product_id === product_id)?.icing_text || null,
        })),
        recipient: args.recipient,
        delivery: args.delivery,
        sender: args.sender,
        gift_message: args.gift_message,
      });
      return { result: checkout, metadata: { type: "payment_link", checkoutData: checkout } };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Runs the agent loop: the model may call tools over several steps before answering.
 * Returns the final agent message and any structured layout metadata (e.g., products searched, quotes created).
 */
export async function runAgent(
  messages: Array<{ role: "user" | "assistant"; content: string }>,
  currentCart: CartItem[]
): Promise<{ message: { content: string }; metadata: LayoutMetadata }> {
  const providers = getProviders();
  let active = 0;

  // Construct context regarding the user's active cart state
  const cartContext = currentCart.length > 0
    ? `\n\n[USER ACTIVE CART CONTEXT]: The user currently has the following items selected in their cart:\n${JSON.stringify(
        currentCart.map(({ product_id, quantity, title, price }) => ({ product_id, quantity, title, price }))
      )}`
    : `\n\n[USER ACTIVE CART CONTEXT]: The user's cart is currently empty. Direct them to search and select products.`;
  const dateContext = `\n\nToday's date in Sri Lanka is ${getSriLankaDate()}.`;

  const history: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT + dateContext + cartContext },
    ...messages.map((m): ChatMessage => ({ role: m.role, content: m.content })),
  ];

  // Asks the current model, moving on to the next one if it fails
  const complete = async (allowTools: boolean) => {
    for (;;) {
      const { name, client, model } = providers[active];
      try {
        const isLast = active === providers.length - 1;
        const response = await client.chat.completions.create(
          {
            model,
            messages: history,
            tools: AGENT_TOOLS,
            tool_choice: allowTools ? "auto" : "none",
          },
          // Move on quickly when there is a backup, so the reply fits in the route's 60s limit
          isLast ? { timeout: 20_000, maxRetries: 1 } : { timeout: 12_000, maxRetries: 0 }
        );
        const message = response.choices?.[0]?.message;
        if (!message) throw new Error("the model returned an empty response");
        return message;
      } catch (error) {
        console.error(`${name} (${model}) failed:`, error instanceof Error ? error.message : error);
        coolingUntil.set(model, Date.now() + COOLDOWN_MS);
        if (active === providers.length - 1) {
          throw new Error(`The AI service (${name}) is unavailable: ${describeFailure(error)}.`);
        }
        active++;
        adaptToolCalls(history, providers[active].name);
      }
    }
  };

  let metadata: LayoutMetadata = {};

  for (let step = 1; step <= MAX_STEPS; step++) {
    const message = await complete(step < MAX_STEPS);
    const toolCalls = message.tool_calls ?? [];
    if (toolCalls.length === 0) {
      return { message: { content: message.content || "" }, metadata };
    }

    // Gemini needs its tool calls returned unmodified, but other response-only fields are dropped
    history.push({ role: "assistant", content: message.content, tool_calls: toolCalls });

    for (const toolCall of toolCalls) {
      let result: unknown;
      try {
        if (toolCall.type !== "function") throw new Error("Unsupported tool call");
        const { name, arguments: rawArgs } = toolCall.function;
        console.log(`Executing tool: ${name}`);
        const outcome = await executeTool(name, JSON.parse(rawArgs || "{}"), currentCart);
        result = outcome.result;

        if (outcome.metadata?.type === "products" && metadata.type === "products") {
          // Several searches in one turn: show every product once
          const all = [...(metadata.products ?? []), ...(outcome.metadata.products ?? [])];
          metadata.products = [...new Map(all.map((p) => [p.id, p])).values()];
        } else if (outcome.metadata) {
          metadata = outcome.metadata;
        }
      } catch (error) {
        console.error("Tool execution failed:", error);
        result = { error: error instanceof Error ? error.message : "Execution error" };
      }
      history.push({ role: "tool", tool_call_id: toolCall.id, content: JSON.stringify(result) });
    }
  }

  return { message: { content: "Sorry, I couldn't finish that request. Please try rephrasing it." }, metadata };
}
