import { type JSX, useEffect, useState } from "react";

/**
 * Product catalog UI.
 *
 * Fetches the catalog from the Hono API (`GET /api/products`) served by the
 * same Worker and renders it. Kept deliberately small: it demonstrates the
 * worker-app data path (SPA -> Worker API -> D1) that the static-app starter
 * lacks, without pulling in a UI framework or router.
 */

// Mirror of the API row shape returned by GET /api/products.
type Product = {
  id: number;
  name: string;
  description: string;
  price_cents: number;
};

// Load state for the catalog fetch so the UI can show loading/error/empty.
type CatalogState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; products: Product[] };

function formatPrice(priceCents: number): string {
  return `$${(priceCents / 100).toFixed(2)}`;
}

export function App(): JSX.Element {
  const [state, setState] = useState<CatalogState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;

    // Fetch the catalog on mount; ignore the result if the component unmounts.
    void (async () => {
      try {
        const response = await fetch("/api/products");

        if (!response.ok) {
          throw new Error(`catalog request failed: ${response.status}`);
        }

        const body = (await response.json()) as { products: Product[] };

        if (!cancelled) {
          setState({ status: "ready", products: body.products });
        }
      } catch (error) {
        if (!cancelled) {
          setState({
            status: "error",
            message: error instanceof Error ? error.message : "unknown error",
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="catalog">
      <header className="catalog-header">
        <h1>Product Catalog</h1>
        <p>A governed worker-app starter — Hono API, D1 storage, Vite React UI.</p>
      </header>

      {state.status === "loading" && <p className="catalog-status">Loading catalog…</p>}

      {state.status === "error" && (
        <p className="catalog-status catalog-error">Could not load catalog: {state.message}</p>
      )}

      {state.status === "ready" && state.products.length === 0 && (
        <p className="catalog-status">No products yet. Add rows in migrations/.</p>
      )}

      {state.status === "ready" && state.products.length > 0 && (
        <ul className="product-grid">
          {state.products.map((product) => (
            <li key={product.id} className="product-card">
              <h2>{product.name}</h2>
              <p className="product-description">{product.description}</p>
              <p className="product-price">{formatPrice(product.price_cents)}</p>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
