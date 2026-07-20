# Template Registry Package

`@gda/template-registry` contains the platform-owned catalog of supported
application templates.

The registry is deliberately separate from service handlers and build execution.
It gives the control plane one place to answer which app shapes are supported,
which template version is current, which paths tenants may edit, and which build
contract the canonical build must enforce.

Current scope:

- One `Static Site Starter` template backed by the `templates/static-app-starter`
  workspace package.
- A single immutable prototype template version.
- Editable path metadata for `app/`, `components/`, and `public/`.

Deferred scope:

- Arbitrary framework detection.
- Tenant-defined build commands.
- Storage, auth, custom domains, or additional template variants.
