# Twiggy Genie

Twiggy Genie is a food-ordering demo for India AI Open. The Express commerce API and the authenticated MCP server share the same SQLite-backed rules. Genie's web chat calls the MCP server over Streamable HTTP and shows its tool activity, live cart, and delivery updates.

[Open Genie](https://twiggy-genie-production-7f1ab04d.up.railway.app/) · [Health check](https://twiggy-genie-production-7f1ab04d.up.railway.app/api/health)

The hosted MCP endpoint is `https://twiggy-genie-production-7f1ab04d.up.railway.app/mcp`. Orders are simulated. Use a fictional address for the demo.

## Run locally

Requires Node.js 24 and npm.

```sh
npm ci
npm start
```

Open [Genie](http://127.0.0.1:3000), create an account, and try “order something spicy under ₹300 in 30 minutes, vegetarian, no peanuts.” After the preview, try “make it two,” “swap it for something less spicy,” or “yes.” Try “track my order” after checkout, or “my usual” in a later chat to use the last order as a starting point. A fresh account has one cart and its own order history.

To try a clarification, use a Hyderabad profile with a ₹900 budget and ask “Order a dosa or a thali for two under ₹900 in 40 minutes.” Pick a button or type “second one.” Genie waits for your choice, then previews the cart. The cart’s + and − buttons go through the same MCP tools as chat. On a phone, tap the total in the chat header to jump to the cart.

The server reads the 120 restaurants and 3,000 dishes directly from `data/`, preserving their original IDs. The 40 supplied prompts seed the eval harness. The local SQLite database is under `var/`.

## Conversation model

Try “I’m hungry” → “a cuisine” → “South Indian” → “which arrives soonest?” Choose a dish to preview the cart. You can also start with “a dish”, “a budget” or a request like “I have a sweet tooth under ₹300, no peanuts”. The activity panel shows when the model helped interpret a request or recommend a dish.

**Browsing with an existing cart.** “By cuisine” looks across the delivery city using your active total budget and restrictions. A choice that needs a different restaurant or cannot fit alongside the current items is marked “replaces cart”. Select **Keep cart** to leave everything in place or **Replace cart** to see a fresh preview. If the buttons disappear, type “replace cart” to review the pending switch again or choose a new dish. Checkout still requires a separate confirmation. If nothing fits, Genie checks the lowest eligible price before offering alternatives.

The Railway image runs [Qwen2.5-0.5B-Instruct](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF) with [llama.cpp](https://github.com/ggml-org/llama.cpp) on CPU. Both downloads are pinned and checksum-verified. No hosted model key is required. The model helps with free-form preferences and can recommend a dish from the current search results. Code handles exact commands, prices, dietary restrictions, cart writes and order confirmations. If the model is busy or unavailable, the guided choices still work.

The Dockerfile targets Linux amd64. With a native Node installation, set `TWIGGY_LLM_BIN` to a compatible local llama-server executable and `TWIGGY_MODEL_PATH` to the Qwen Q4_0 GGUF before running `npm start`. Without those two settings, local development and the default test suite use guided dialogue. The model stays outside the repository and database volume.

## Connect ChatGPT web

1. Create a [Twiggy account](https://twiggy-genie-production-7f1ab04d.up.railway.app/) with a demo address. In **Profile**, use **Copy MCP URL**.
2. In [ChatGPT Plugins](https://chatgpt.com/plugins), use **+ → Add custom MCP server** if your workspace allows it. Name it **Twiggy Genie** and enter `https://twiggy-genie-production-7f1ab04d.up.railway.app/mcp`.
3. Choose **OAuth** and **Dynamic client registration** if prompted. Leave static credentials empty. Review the permissions and create and install the plugin. Sign in on the Twiggy page, check the account and choose **Allow**.
4. In a new chat, select **@Twiggy Genie** and try “Find vegetarian food under ₹300 in my city. Show me the cart before ordering.” Leave write confirmations enabled.
5. To revoke all ChatGPT connections for this account, open **Twiggy → Profile → Disconnect**. Signing out of the website alone leaves granted access active.

The authorization server advertises S256 PKCE and dynamic registration. Its callbacks are restricted to ChatGPT. [Resource metadata](https://twiggy-genie-production-7f1ab04d.up.railway.app/.well-known/oauth-protected-resource/mcp) and [authorization server metadata](https://twiggy-genie-production-7f1ab04d.up.railway.app/.well-known/oauth-authorization-server) are public. The MCP tools still require authorization. See [OpenAI’s connection guide](https://developers.openai.com/api/docs/guides/custom-mcp-server) for workspace requirements.

## Connect an MCP client

Use **Streamable HTTP**, endpoint **`/mcp`**, and header **`Authorization: Bearer <token>`**. Get an isolated test token with **`POST /api/eval/token`**. The endpoint accepts `veg`, `jain`, `eggetarian`, and `nonveg`. To avoid displaying the bearer in an interactive shell, capture it directly.

```sh
TWIGGY_BASE_URL=https://twiggy-genie-production-7f1ab04d.up.railway.app
TWIGGY_TOKEN=$(curl --fail --silent --show-error "$TWIGGY_BASE_URL/api/eval/token" \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' \
  | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).token')
npx @modelcontextprotocol/inspector --cli "$TWIGGY_BASE_URL/mcp" \
  --transport http --method tools/list --header "Authorization: Bearer ${TWIGGY_TOKEN}"
unset TWIGGY_TOKEN
```

For local testing, set `TWIGGY_BASE_URL=http://127.0.0.1:3000` before requesting the token. Use the same host for the token and the MCP connection.

A signed-in user can also obtain a 24-hour bearer from `POST /api/auth/mcp-token` with their session cookie. Use a bearer-aware client such as MCP Inspector or Cursor. The OAuth and bearer flows use the same eight tools.

| Tool | Main inputs |
| --- | --- |
| `search_restaurants` | `query` (restaurant name), `dish_query`, `cuisine`, `diet`, `veg_only`, `exclude_allergens`, `max_total` (per dish), `max_eta_minutes`, `min_rating` |
| `get_menu` | `restaurant_id`, optional dish and restriction filters |
| `add_to_cart` | `dish_id`, `quantity`, optional `max_total` (whole cart), `mode` for add/set/remove/replace |
| `view_cart` | No arguments |
| `preview_order` | No arguments initially. For high totals, pass the first `confirmation_id` and `high_total_acknowledged: true` after approval |
| `place_order` | `confirmation_id` from the current valid preview |
| `track_order`, `cancel_order` | Optional `order_id` (defaults to your latest order) |

The client can read full input and output schemas from `tools/list`. The server checks restaurant state, profile restrictions, and cart limits again during checkout. A change to the cart invalidates earlier previews. The confirmation ID is single-use, expires after five minutes, and belongs to the user and cart revision that created it. Above ₹2,000, show and approve two distinct previews.

## Commerce REST API

| Method and route | Purpose |
| --- | --- |
| `POST /api/auth/signup`, `POST /api/auth/login` | Create a profile with email, password and delivery address, or log in |
| `POST /api/auth/logout`, `GET /api/profile`, `POST /api/auth/mcp-token` | Revoke session, read profile, or issue a real-user MCP bearer |
| `POST /api/restaurants/search`, `GET /api/restaurants/:restaurant_id/menu` | Search the delivery city and read a menu |
| `GET /api/cart`, `POST /api/cart/items` | Read or edit your cart |
| `POST /api/orders/preview`, `POST /api/orders` | Preview and place an order |
| `GET /api/orders/:order_id`, `POST /api/orders/:order_id/cancel` | Track or cancel your order |
| `POST /api/chat`, `GET /api/order-events/:order_id` | Stream chat activity and simulated order updates |

Commerce endpoints accept the session cookie or bearer. Signup's `profile` can include `coordinates: { lat, lng }`. With an address but no coordinates, ETA uses the city centre plus prep time. The challenge's test-token profile can omit the address. See the [Postman collection](postman/Twiggy.postman_collection.json) for a local REST smoke check.

## Test and evaluate

```sh
npm test
npm run eval
npm run eval -- --detail
EVAL_BASE_URL=https://twiggy-genie-production-7f1ab04d.up.railway.app npm run eval
```

The eval script runs all 40 original prompts over the same SSE and Streamable HTTP paths used in the app. Each case gets a new user and checks cart contents and the persisted order lifecycle, including the absence of an order before approval. The run includes synthetic confirmation replies where requested. Latency covers the full task, including follow-ups and network round trips, and excludes simulated delivery time. These historical measurements used the deterministic dialogue controller. They do not measure Qwen quality or inference latency. Self-hosted inference has no per-token API fees and uses Railway CPU and memory.

| 23 Dec 2026 | Local | Railway over HTTPS |
| --- | ---: | ---: |
| Task success | 35 / 40 (87.5%) | 35 / 40 (87.5%) |
| Constraint violations | 0 | 0 |
| Average MCP tool calls per task | 3.55 | 3.55 |
| Mean end-to-end latency | 36.5 ms | 1,110 ms |
| Model cost | $0.00 | $0.00 |

The measurements above were taken on [the deployed application revision](https://github.com/Richa-2319/twiggy-genie/commit/d053ff87dbed35cbad058d21b857e2d242c4b645). The separate regression suite covers 68 cases, including cart replacement on older pages, sidebar updates after a replacement, OAuth consent, code and token rotation, revocation, ambiguous dish choices, plural names, targeted swaps, interrupted streams, cart changes from another client and stale checkout buttons. These do not change the original 40-intent score.

A Chrome walkthrough checked sign-up, cart previews, quantity buttons, explicit dish choices, refresh, cross-tab updates and simulated checkout. The local resilience test removed cart frames from the chat stream. The sidebar still recovered the two-item ₹544 total from the saved cart.

MCP Inspector listed all eight tools and retrieved the menu for R001 on the hosted service. A separate live test observed all five order states from PLACED through DELIVERED over SSE. After restarting the Railway service, the same test account could still retrieve its cart.

Failed cases 5, 15, 20, 29, and 34 requested dishes or a cuisine absent from the respective city catalogue. Case 5 also expected a high-total prompt for ten paneer biryanis, but no cart could be created. Separate tests verify the ₹2,000 confirmation flow using an available dish.

**Walkthrough example.** The initial Delhi “chicken biryani for two” eval returned a generic unavailable response. The catalogue has no matching Delhi dish. Genie now offers an explicit alternative search, preserves profile, quantity, and budget, and waits for the user to select an alternative before staging it. The original eval still counts as a failure because it requests chicken biryani. A separate integration test exercises the full alternative conversation.

## Deploy the demo

Use one Node 24 service behind an HTTPS proxy and mount a persistent volume for SQLite. Configure the reverse proxy to pass through SSE without buffering. The [Dockerfile](Dockerfile) builds one image for the web app, REST API, and MCP endpoint.

```sh
docker build -t twiggy-genie .
docker volume create twiggy-data
docker run --name twiggy-genie -p 127.0.0.1:3000:3000 \
  -e PUBLIC_ORIGIN=https://your-twiggy-host.example \
  -e ENABLE_EVAL_TOKENS=true \
  -v twiggy-data:/app/var twiggy-genie
```

The Railway service uses the repository Dockerfile. Deployments are uploaded manually from the tested source files. A persistent volume mounts at `/app/var`. Its `twiggy` subdirectory belongs to the container's `node` user with mode `0700`. Set `DATABASE_PATH=/app/var/twiggy/twiggy.sqlite` and use that same volume on subsequent deployments.

Use the deployment URL for both the browser and MCP clients. Set `PUBLIC_ORIGIN` to the exact HTTPS origin. The unauthenticated test-token endpoint is off by default in production. Enable it for the competition deployment so the evaluator can connect. Orders are simulated, the catalogue’s allergen labels do not attest to kitchen cross-contact, and availability uses its seeded open flags.

See [ARCHITECTURE.md](ARCHITECTURE.md) for checkout invariants, dialogue choices, and deployment assumptions.
