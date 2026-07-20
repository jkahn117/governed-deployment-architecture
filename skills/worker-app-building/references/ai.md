# Governed AI Capability

Use the optional `ai` capability only when it directly improves the requested
app, such as summarization, classification, extraction, natural-language help, or
content generation. Do not add AI just because the platform supports it.

## Tenant Contract

- Request the `ai` capability only for apps with a real AI feature.
- Tenant Worker code calls the governed service binding as `env.AI.run(model, input)`.
- Add AI usage in tenant source files such as `src/index.ts`; do not edit
  `wrangler.jsonc`, `package.json`, or build/deploy config to add AI.
- Do not bind directly to Workers AI. The platform gatekeeper owns identity,
  quota, model allowlisting, and AI Gateway logging.
- Do not pass or configure `appId`, `tenantId`, AI Gateway ids, or governance
  metadata from tenant code.
- The current allowed model is `@cf/meta/llama-3.1-8b-instruct-fast`.

## Concrete Pattern

For a chatbot over product inventory, keep the platform-owned config unchanged
and add a route like this in `src/index.ts`. The only binding change is the local
TypeScript `Bindings` type so tenant code can call the governed platform binding:

```ts
type Bindings = {
  DB: D1Database;
  ASSETS: Fetcher;
  AI: Ai;
};

app.post("/api/chat", async (context) => {
  const body = await context.req.json<{ question?: unknown }>();

  if (typeof body.question !== "string" || body.question.trim() === "") {
    return context.json({ error: "Question is required." }, 400);
  }

  const { results } = await context.env.DB.prepare(
    "select name, description, price_cents from products order by id",
  ).all<{ name: string; description: string; price_cents: number }>();

  const inventoryContext = (results ?? [])
    .map((product) => `${product.name}: ${product.description} ($${(product.price_cents / 100).toFixed(2)})`)
    .join("\n");

  const aiResult = await context.env.AI.run(
    "@cf/meta/llama-3.1-8b-instruct-fast",
    {
      messages: [
        {
          role: "system",
          content:
            "Answer customer questions using only the provided inventory context.",
        },
        {
          role: "user",
          content: `Inventory:\n${inventoryContext}\n\nQuestion: ${body.question}`,
        },
      ],
    },
  );

  const answer = typeof aiResult.response === "string"
    ? aiResult.response
    : "I could not answer that question right now.";

  return context.json({ answer });
});
```

Do **not** add this to `wrangler.jsonc`:

```json
{
  "ai": {
    "binding": "AI"
  }
}
```

That is direct Workers AI wiring. The GDA control plane grants and binds the
governed AI capability during deploy when the selected template/capability allows
it.

## Quota And UX

- Each app has a daily AI request quota. Treat AI calls as deliberate user actions,
  not background decoration.
- Avoid speculative, hidden, or repeated AI calls on page load.
- Handle quota and model errors visibly in the API/UI so the app still works when
  AI is unavailable.

## Good Fits

- User-triggered drafting, summarization, tagging, search-query expansion, or
  natural-language explanation.
- Admin or authoring workflows where latency and quota use are acceptable.

## Poor Fits

- Static copy, decorative text, deterministic CRUD, or data already available in
  D1.
- Background batch processing, automatic calls on every render, or features that
  require streaming before the gatekeeper supports it.
