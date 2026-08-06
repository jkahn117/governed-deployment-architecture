// These arrays keep starter copy easy to replace without changing the route shape.
const featureCards = [
  {
    label: "01",
    title: "Edit the story",
    body: "Replace the starter copy with the product, project, or campaign this app should publish.",
  },
  {
    label: "02",
    title: "Keep the shape",
    body: "Stay inside the supported App Router layout so the control plane can validate and build consistently.",
  },
  {
    label: "03",
    title: "Push to deploy",
    body: "Commit source changes and push to the governed repository. The platform owns the canonical build.",
  },
];

const metrics = [
  { value: "1", label: "starter contract" },
  { value: "0", label: "runtime bindings" },
  { value: "100%", label: "source driven" },
];

export default function HomePage() {
  return (
    <main className="page-shell">
      <header className="site-header" aria-label="Site header">
        <a className="brand-mark" href="/" aria-label="Static App Starter home">
          <span className="brand-icon" aria-hidden="true">
            S
          </span>
          <span>Static Starter</span>
        </a>
        <nav className="nav-links" aria-label="Primary navigation">
          <a href="#shape">Template</a>
          <a href="#flow">Flow</a>
          <a href="#deploy">Deploy</a>
        </nav>
      </header>

      <section className="hero-grid" aria-labelledby="starter-heading">
        <div>
          <p className="eyebrow">Governed deployment ready</p>
          <h1 id="starter-heading" className="hero-title">
            Build a simple site inside a clear platform contract.
          </h1>
          <p className="hero-copy">
            This starter is intentionally small: a content-led App Router page, plain CSS, and no
            tenant-owned deployment wiring. Customize the app, then let the control plane validate,
            build, and deploy it.
          </p>
          <div className="hero-actions" aria-label="Starter actions">
            <a className="button button-primary" href="#shape">
              Start editing
            </a>
            <a className="button button-secondary" href="#deploy">
              Review deploy flow
            </a>
          </div>
        </div>

        <aside className="feature-card" aria-label="Template summary">
          <div className="feature-card-inner">
            <p className="feature-kicker">Prototype baseline</p>
            <h2>Static first. Governed always.</h2>
            <p>
              Keep the first version focused on content and presentation. Storage, auth, bindings,
              and custom Worker code become explicit future template variants.
            </p>
            <div className="metric-strip" aria-label="Template constraints">
              {metrics.map((metric) => (
                <div className="metric" key={metric.label}>
                  <strong>{metric.value}</strong>
                  <span>{metric.label}</span>
                </div>
              ))}
            </div>
          </div>
        </aside>
      </section>

      <section className="section-grid" id="shape" aria-label="Starter guidance">
        {featureCards.map((card) => (
          <article
            className="section-card"
            key={card.label}
            id={card.label === "02" ? "flow" : undefined}
          >
            <span aria-hidden="true">{card.label}</span>
            <h3>{card.title}</h3>
            <p>{card.body}</p>
          </article>
        ))}
      </section>

      <footer className="site-footer" id="deploy">
        <span>Static App Starter v0.1.0</span>
        <span>Local builds are feedback; platform builds create app versions.</span>
      </footer>
    </main>
  );
}
