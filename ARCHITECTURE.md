# Twiggy Genie architecture

```mermaid
flowchart LR
    Browser["Genie web · chat, cart, tracking"] -->|SSE and session cookie| Genie["Genie dialogue controller"]
    Genie -->|authenticated Streamable HTTP| MCP["/mcp · official SDK"]
    Assistant["External MCP client"] -->|user bearer| MCP
    REST["Commerce REST API"] --> Commerce["Commerce rules"]
    MCP --> Commerce
    Commerce --> Catalog["Read-only JSON catalogue"]
    Commerce --> SQLite["SQLite · accounts, carts, checkout, orders"]
```

## ChatGPT account linking

Twiggy serves MCP protected-resource and authorization-server metadata at its configured public HTTPS origin. The authorization-code flow uses the official MCP SDK for registration, S256 PKCE exchange and revocation. Dynamic clients can register only ChatGPT’s stable callback or a connection-specific ChatGPT callback. Callback matches are exact at authorization and exchange. Both consent outcomes return the original state and the configured issuer.

A ten-minute request cookie identifies a pending consent in this single process. The decision must originate on Twiggy and match the browser session that viewed it. A restart during this step requires a fresh connection attempt. Granting access issues a single-use 90-second code tied to that account, client, redirect URI, PKCE challenge, scope and MCP resource. The database stores digests of client secrets, authorization codes and access and refresh tokens.

The `twiggy:orders` scope permits the eight simulated commerce tools. OAuth access tokens last at most one hour and work only at `/mcp`. With `offline_access`, refresh tokens rotate within a 30-day grant. Reuse of a spent refresh token revokes that grant. Profile disconnect invalidates issued grants and unredeemed authorization codes for the account. Browser sessions and evaluation bearers remain separate. This is a demo authorization server with ChatGPT-specific registration and a single SQLite writer.

## Checkout

Every mutation runs inside a SQLite write transaction. A preview issues one opaque, randomly generated five-minute confirmation per user and cart revision. Only its digest is stored in the confirmation table. Changing the cart invalidates that confirmation. The placement transaction revalidates the whole cart, inserts the order and clears the cart and confirmation together. A retry using the same ID fails and the existing order can be read through tracking.

Over ₹2,000, the first confirmation identifies the high-total preview only. A second preview requires the first ID plus acknowledgement and issues a different placeable ID. In Genie, the controller gates both phases on distinct affirmative turns after their previews. Bare MCP clients implement their own approval UI. A bearer and a valid confirmation prove access and preview state. Demonstrating an individual human clicked approval in an external client would require a trusted client or a separate approval interface.

## Catalogue and constraints

Descriptions are excluded at materialization, before results can enter the tool context. Raw dataset files remain offline server assets. Diet and known allergen metadata come from stable dish IDs. Dietary constraints can narrow the account profile. Ingredient exclusions accumulate in a cart. Search's max price is per dish, while cart caps cover all quantities. Totals are integer rupees and the simulation has no fees.

ETA is prep minutes plus a four-minute handoff and three minutes per kilometre of great-circle distance. Coordinates supplied at signup or token creation represent the delivery location. When coordinates are absent, ETA uses the city centre as a disclosed approximation. Seeded open flags control availability so hidden tests and evals remain deterministic across times of day.

## Dialogue and simulation

The controller recognizes dish, cuisine, diet, allergen, ETA, budget and quantity expressions. It records the selected browsing mode, quantities, restrictions and a revision-bound set of available choices. Cuisine buttons come from open restaurants after filtering. Follow-up comparisons use the displayed prices and delivery times, preserving the original numbering.

The cart tool returns its active restrictions so the agent can use them for later searches. Browsing uses the entire active cart budget across the city. Direct additions use the current restaurant and remaining budget. The agent labels options that would displace cart contents and binds a separate replacement review to the cart revision, dish, quantity, restrictions and expiry. The browser sends the displayed review’s tag with **Replace cart**. Older pages send the button position, which is accepted only with a matching tag. A missing tag or expired review shows the proposed change again. A stale tag is rejected. The agent applies the approved change atomically through MCP. A bare “yes” cannot replace the cart. The resulting preview starts a new checkout confirmation.

For open-ended requests a small Qwen model runs through llama.cpp over a private Unix socket. It receives a short preference phrase and the type of question being answered. Grammar-constrained decoding selects one of nine read-only intents. A second constrained completion can recommend one of the eligible dish names. The server checks that the full sentence contains only an allowed introduction and a listed dish. No model output becomes a cart mutation or order confirmation. The child process receives no service credentials. A single inference slot, bounded context and request timeouts protect commerce when the model is unavailable or busy. No prompts are sent to an external inference service.

For a vague request, Genie asks one question. A specific ordering request can stage eligible items and show the cart. Browse requests return options, and an ordinal reply selects an option against the original constraints and cart revision. Quantity and swap requests use the same cart mutation tool as external clients. A no-match case can offer safe alternatives after the user opts in. Unavailable requested items never silently become other dishes.

When a user gives alternatives or an edit matches several lines, Genie saves the intended action, relevant constraints, ordered choices, cart revision and a five-minute expiry. The next answer can identify the choice by name or number. A changed cart invalidates that choice. The dialogue controller never treats an unresolved choice as approval to place an order.

The browser refreshes the authoritative cart after a chat stream finishes or fails, when the tab becomes visible, and every five seconds while visible and idle. Cart revisions prevent older reads from overwriting newer events. Browser requests carry separate checks for the current account and the previously displayed action. A stale approval in another tab cannot approve a newer preview. Direct MCP clients still own their approval interface.

Order state derives from elapsed server time so the simulator survives restarts. Each stage takes 12 seconds and cancellation closes at out-for-delivery. An authenticated SSE stream polls the tracking tool and sends updates only when status changes.

## Deployment model

Run one Node.js process with a persistent SQLite volume and an HTTPS reverse proxy. The browser uses a strict HttpOnly session cookie. MCP requires a bearer on every request. Sessions have finite lifetimes and the database stores token digests. The Docker image serves both the app and the MCP endpoint. The challenge uses simulated orders, fixed availability and metadata-based allergens. Kitchen cross-contact and geocoding require real restaurant and location integrations.
