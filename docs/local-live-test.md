# Local Worker Development

The control plane runs locally through Wrangler, but canonical builds start only from the deployed namespace-wide Artifacts event trigger. Local development does not provide a synthetic build-start operation.

## Commands

Install dependencies and run repository checks:

```sh
pnpm install
pnpm run typecheck
pnpm -r --if-present test
```

Regenerate Worker binding types after changing `apps/control-plane/wrangler.example.jsonc`:

```sh
pnpm --filter @gda/control-plane run types
```

Run the local Worker on `http://localhost:8787`:

```sh
pnpm --filter @gda/control-plane run dev
```

The command explicitly enables development identity headers. Local callers must send `x-gda-tenant-id` and `x-gda-actor-id`; deployed environments use Cloudflare Access identity instead.

## Build Verification

Focused Vitest coverage exercises direct Artifacts intake, duplicate claiming, post-checkout source policy, build lifecycle state, approval, promotion, and cleanup without exposing a second production trigger.

Use the deployed real-event smoke when verifying the complete Git push path:

```sh
pnpm run deployment:verify -- --smoke
```

Add `--approve` only when the smoke is intended to publish the deployment. See `docs/deployment.md` for required resources, credentials, and operator safeguards.
