import { ArrowLeft, ArrowRight, Boxes, FileArchive, Globe, Server } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

// User-facing getting started guide. Mirrors the operator-facing demo flow in
// `docs/demo-flow.md` but strips deployment prerequisites and focuses on the
// end-user steps: install skills, configure the remote MCP server, authenticate,
// and ask an LLM client to build and deploy.
export default function GettingStartedPage() {
  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-12">
      <header className="mb-10 flex items-center gap-3">
        <span className="flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <Boxes className="size-5" />
        </span>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Getting Started
          </h1>
          <p className="text-muted-foreground text-sm">
            Connect your LLM client to the governed deployment platform.
          </p>
        </div>
      </header>

      <div className="flex flex-col gap-8">
        {/* App types overview — helps users pick the right prompt from the start */}
        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">What can I build?</h2>
          <p className="text-muted-foreground text-sm">
            The platform currently supports two kinds of apps. Tell your agent
            which fits your project and the skills will handle the rest.
          </p>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                  <Globe className="size-4 text-primary" />
                  Static site
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-muted-foreground text-xs">
                  Content-led pages, marketing sites, docs, and portfolios.
                  Built from plain HTML/CSS/JS or a static-site generator.
                  No server, no database — just fast, globally cached assets.
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                  <Server className="size-4 text-primary" />
                  Worker app
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-muted-foreground text-xs">
                  Apps that need a server and durable data — product catalogs,
                  blogs, inventory trackers, and similar. Backed by a
                  platform-provisioned D1 database and a Hono API, with a Vite
                  React SPA as the frontend.
                </p>
              </CardContent>
            </Card>
          </div>
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">1. Install the skills</h2>
          <p className="text-muted-foreground text-sm">
            Download the starter bundle and extract it. You get a ready-to-use{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              gda-app/
            </code>{" "}
            folder containing{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              opencode.json
            </code>{" "}
            (MCP server config), a root{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              AGENTS.md
            </code>{" "}
            that tells the agent to authenticate before building, and all four
            platform skills in{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              .opencode/skills/
            </code>
            . Open the folder in your editor and you are ready to go.
          </p>

          <div className="flex flex-wrap items-center gap-4">
            <Button asChild size="lg">
              <a href="/skills/gda-skills.zip" download>
                <FileArchive />
                Download starter bundle (.zip)
              </a>
            </Button>
          </div>
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">
            2. Add the MCP server{" "}
            <span className="text-muted-foreground text-sm font-normal">
              (optional — already included in the bundle)
            </span>
          </h2>
          <p className="text-muted-foreground text-sm">
            If you extracted the bundle above, your{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              opencode.json
            </code>{" "}
            is already configured. If you are adding the platform to an existing
            project instead, create or update your project-local{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              opencode.json
            </code>{" "}
            with the snippet below. Replace the URL with the endpoint your
            operator provided.
          </p>

          <Card>
            <CardContent className="pt-6">
              <pre className="overflow-x-auto rounded-lg bg-muted p-4 text-xs">
                <code>
                  {JSON.stringify(
                    {
                      $schema: "https://opencode.ai/config.json",
                      mcp: {
                        gda: {
                          type: "remote",
                          url: "https://control-plane.example.com/mcp",
                        },
                      },
                    },
                    null,
                    2,
                  )}
                </code>
              </pre>
            </CardContent>
          </Card>
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">3. Authenticate MCP access</h2>
          <p className="text-muted-foreground text-sm">
            This step is required. Without MCP auth, the agent cannot list
            templates, create an app, clone the platform-seeded starter, or
            deploy through the governed control plane. Run the OpenCode auth
            command; it opens a browser to complete Cloudflare Access login and
            stores the MCP OAuth grant locally.
          </p>

          <Card>
            <CardContent className="pt-6">
              <pre className="overflow-x-auto rounded-lg bg-muted p-4 text-xs">
                <code>opencode mcp auth gda</code>
              </pre>
            </CardContent>
          </Card>
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">4. Build and deploy</h2>
          <p className="text-muted-foreground text-sm">
            Describe what you want to build and let the agent take it from
            there. It uses MCP to choose a supported template, prepares a source
            repository that is already seeded from the platform-owned starter,
            adapts the tenant-editable files, pushes source, and runs the
            governed build — all without leaving your editor. The project
            instructions and skills keep it on the right path; the MCP tools give
            it the keys to the platform.
          </p>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Example prompts</CardTitle>
              <CardDescription>
                Be direct about what you want — the agent picks the right app
                type and skill automatically.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <p className="rounded-lg bg-muted p-4 text-sm italic">
                "Build a marketing site for Acme Widgets and deploy it."
              </p>
              <p className="rounded-lg bg-muted p-4 text-sm italic">
                "Create a product catalog app for a boot store with inventory
                tracking and deploy it."
              </p>
            </CardContent>
          </Card>
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">5. Approve and go live</h2>
          <p className="text-muted-foreground text-sm">
            The agent stops at preview-ready and hands you a dashboard link.
            Your app is <strong>not publicly live yet</strong> — a human
            approval is required before it is published. Review the preview,
            then approve the build in the dashboard. Only after approval does
            the platform promote the build to the live URL.
          </p>

          <Card>
            <CardContent className="pt-6 flex items-center justify-between gap-4">
              <p className="text-muted-foreground text-sm">
                Head to your app in the dashboard, open the latest build, and
                click <strong>Approve</strong>.
              </p>
              <Button asChild size="sm">
                <a href="/">
                  Go to dashboard
                  <ArrowRight />
                </a>
              </Button>
            </CardContent>
          </Card>
        </section>

        <div className="pt-4">
          <Button asChild variant="secondary" size="sm">
            <a href="/">
              <ArrowLeft />
              Back to apps
            </a>
          </Button>
        </div>
      </div>
    </main>
  );
}
