# Glossary

This document defines the core terms used by the governed deployment prototype.
Use these terms consistently in skills, API contracts, policy logic, and audit
records.

## Tenant

The customer or organizational boundary that owns apps, quotas, policy profiles,
domains, and deployment permissions.

In the prototype, assume one authenticated human actor per tenant. Multi-user
tenant membership, roles, groups, and delegated permissions are deferred.

## Actor

The authenticated human who initiates a control-plane action. In the prototype,
the actor maps one-to-one with the tenant.

Model and tool identities may be recorded as context on audit events, but they do
not own apps or replace the authenticated human actor.

## App

A long-lived tenant-owned project. An app groups versions, deployments, domains,
policy configuration, and audit history.

An app is not directly deployed. A specific `AppVersion` is deployed.

In the prototype, each app has a user-selected immutable slug. The control plane
validates slug format, reserved words, and global uniqueness before creating the
app.

After first deployment preparation, each app records the Artifacts source
repository coordinates needed by the skill and developer tooling: namespace,
repository name, deploy branch, and Git remote URL. Repository provisioning is
lazy so unused apps do not create empty Artifacts repositories. When the source
repository is first created, the platform initializes it with the selected
template baseline commit. The control plane issues short-lived credentials for
that repository rather than expecting the skill to keep long-lived repository
state.

## App Slug

The user-facing identifier used to derive the app's platform hostname. In the
prototype, slugs are globally unique and immutable. The public hostname is
derived as `<slug>.<platform-domain>`.

The control plane may suggest available slugs when the requested slug is taken,
but suggestions are optional prototype polish rather than core enforcement.

## Template

A platform-owned contract that defines the supported project shape, build
commands, runtime assumptions, allowed customization surface, and validation
rules.

Each template declares a `kind` that drives its serving runtime and artifact shape. The prototype supports two kinds: `static-app` (a static/content site with a platform-owned Vinext Worker runtime and browser assets) and `worker-app` (a tenant-authored Worker module plus assets and optional platform-provisioned bindings such as D1). Both current starters deploy to `wfp-worker`; their artifact contracts and allowed capabilities differ.

## Template Version

An immutable version of a `Template`. Every `AppVersion` records the template id
and template version used to validate and build it.

The initial source repository commit for an app should come from the selected
template version. That baseline helps developer tooling start from the supported
project shape and makes unrelated local Git histories conflict during the first
push.

## App Version

The immutable deployable unit.

An app version is created from source plus template metadata plus build metadata.
Once created, it must not be modified. Rollback means deploying an older app
version, not mutating the current one.

Each app version should record both source identity and artifact identity.

The control plane performs the canonical build for an app version. Model-run or
client-run builds are useful for feedback, but they are not the deployable
artifact of record.

## Source Identity

The immutable reference to the source tree used to create an `AppVersion`. For
the prototype, Cloudflare Artifacts is the preferred backing service because it
provides managed Git-compatible repositories and versioned file trees.

Source identity should include the Artifacts namespace, repository, commit or
tree reference, and any branch or ref used by the model or control plane.

## Source Submission

The process of moving local source into the app's control-plane managed source
repository. For the prototype, source submission should happen through Git push
to Cloudflare Artifacts rather than source archive upload.

Artifacts push events can trigger control-plane automation through Cloudflare
Queues event subscriptions.

For the prototype, only pushes to the app's configured deploy branch trigger
canonical builds. Other repository events do not start builds.

## Deploy Branch

The Git branch on the app's Artifacts source repository that triggers canonical
builds and deployment. In the prototype, each app has one deploy branch. A
successful push to this branch starts a build through the Artifacts event and
Queues path; successful builds become preview-ready and require human approval
before promotion to the single production deployment target.

## Source Repository Credential

A short-lived credential issued by the control plane for an app's Artifacts
source repository. The credential is scoped to clone, pull, and push source for
that app's deploy branch. Skills and agents should request credentials when
needed and should not store long-lived Git credentials.

## Artifact Identity

The immutable reference to the built deployable output for an `AppVersion`.
Cloudflare Artifacts can provide this identity when the build output is also
stored as a versioned file tree. If only source is stored in Artifacts, the
control plane still needs a separate build artifact digest or manifest hash.

Artifact identity should include the Artifacts namespace, repository, commit or
tree reference, build manifest hash, and template version used to produce it.

Artifact identity is not necessarily a zip file. It is the durable identifier for
the exact deployable file tree. For the prototype, prefer a Cloudflare Artifacts
repo/ref for the built output plus a manifest hash stored in the control plane.
If the platform later packages output as an archive, the archive digest can be
recorded as an additional artifact identity field.

For the current deploy prototype, the manifest hash is also the content address
used by the control plane's `ArtifactStore` to persist and retrieve the built
archive.

## Artifact Archive

The compressed bytes of the built deployable output tree. The archive is produced
from the build sandbox's output directory after the canonical build succeeds and
before the Workflow waits for human approval.

The archive is not returned from Workflow steps. Only the `ArtifactIdentity` is
checkpointed; deployers read the archive later through `ArtifactStore`.

## ArtifactStore

The control-plane storage port for artifact archives, keyed by artifact identity
and currently content-addressed by `manifestHash`.

The prototype uses an in-memory adapter for Node tests and smoke, and an R2
adapter as the durable Worker-side seam. A future Cloudflare Artifacts adapter can
replace R2 without changing build or deploy orchestration.

## Artifact Contract

The data-driven contract for a `Template Version`'s built output (not its
source), declared as `{ deployTarget, requiredFiles, forbiddenPaths }`. After a
successful build, the control plane checks the produced output file tree against
it (`evaluateArtifactContract`) and fails the build before archive or deploy if
the shape is wrong, such as a missing Vinext server entry or worker-app module.
This keeps a mis-shaped template or tenant edit from silently shipping broken or
empty output.

## Build Manifest

A deterministic manifest of the deployable artifact contents, including file
paths, sizes, content hashes, template id, template version, build command, and
build environment metadata. The control plane stores the manifest hash on the
`AppVersion` and may store the full manifest beside the artifact file tree.

## Build Attempt

A control-plane record of a canonical build attempt. Failed build attempts do not
create an `AppVersion`; they only create build/audit records with failure status
and diagnostic context. Successful build attempts produce artifact identity and
allow the control plane to create an immutable `AppVersion`.

Build attempts are started by Artifacts `pushed` events. The prototype avoids a
separate explicit deployment-start operation so Git push to the app's deploy
branch remains the single build trigger. The control plane deduplicates repeated
queue deliveries by app id and source identity.

For the prototype, build attempts are orchestrated by Cloudflare Workflows after
Artifacts events are delivered through Cloudflare Queues.

## Build Session

A transient, user-facing status channel for one `BuildAttempt`. For the
prototype, each build session is backed by a Durable Object that accepts build
status/log events, persists recent events for reconnects, and broadcasts updates
to connected WebSocket clients.

A build session is not the source of durable audit truth and does not replace the
Workflow. After a build reaches a terminal state, the build session should keep a
short grace-period log for reconnects and then delete its stored state through a
Durable Object alarm.

Clients discover build sessions from source identity. After pushing a commit, the
client asks the control plane for the `BuildAttempt` associated with app id,
deploy branch, and source commit. Once available, the control plane returns the
build session WebSocket URL.

## Deployment

The act of promoting one `AppVersion` to a runtime target such as a hostname or
environment. A deployment has status, timestamps, actor context, policy decision
references, and resulting URLs.

For the prototype, each app has one deployment target. Rollback creates a new
deployment that points that target back to an older `AppVersion`.

Deployment is approval-gated in the prototype: a deploy-branch push starts the
canonical build, but production promotion waits for a verified human actor to
approve the preview with `approveBuild`.

For the prototype Git deploy flow, a successful canonical build from the app's
deploy branch produces a preview. After approval, build-promotion policy creates
the `AppVersion` and the Deploy module records deployment to the single
production target.

A failed deployment does not delete the `AppVersion`. It records a failed
deployment event and leaves the deployment target unchanged unless the control
plane explicitly records otherwise.

## Deployment Target

The stable runtime destination for an app. In the prototype, there is only one
deployment target per app, representing the app's public production route. Future
versions may add preview, staging, or multiple hostname targets.

## Platform Hostname

The public subdomain assigned by the platform for an app's single deployment
target. In the prototype, tenants do not bring custom domains. The control plane
owns hostname allocation, routing, and uniqueness under the platform's domain.
The hostname is derived from the immutable app slug.

## Policy Decision

The control plane's allow or deny result for a requested operation. Policy
decisions may evaluate tenant, app, template, app version, hostname, bindings,
quota, and actor context.

## Quota

A hard control-plane limit that protects the prototype from unbounded usage. The
prototype should model and enforce quotas, even if the initial numeric values are
generous.

Phase-one quota dimensions:

- Maximum apps per tenant.
- Maximum retained `AppVersion`s per app.
- Maximum source repository size.
- Maximum built artifact size.
- Maximum canonical build duration.
- Maximum retained deployments and audit events per app.

Quota overflow denies the requested write. The prototype does not auto-prune old
app versions, deployments, or audit events.

## Approval

The human gate between a preview-ready build and production promotion. The
Workflow waits for a `build-approved` event; `approveBuild` sends that event after
validating the build belongs to the caller's tenant. LLM tools must not approve
builds on behalf of the user.

## Binding

A named runtime capability or resource attached to an app or deployment, such as
D1, R2, KV, Durable Objects, or environment variables. Bindings are not part of
the assets-only `static-app` starter. A `worker-app` template may declare one:
the `worker-app-starter` declares a D1 database bound as `DB`. The platform —
not the tenant — owns provisioning; the control plane creates an isolated D1
database at the app's first deploy, persists its id on the `App` record so
re-deploys reuse it, and binds it onto the deployed Worker.

## Audit Event

A durable control-plane record of an action, decision, deployment, or failure.
Audit events should capture actor context, model/tool context when available,
target resources, policy decisions, and outcomes.
