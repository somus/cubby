# Deployment inventory template

Keep one inventory per deployment, outside this repository: a private note or a private repository. It holds ids and
names, never a secret; for each secret it says where the secret is kept (a password manager item, a keychain service).
A teardown or a recreation deletes and checks resources by these ids ([test-deployment.md](test-deployment.md),
"Teardown").

## What to record

- **Cloudflare**: the account id and the zone id; the Domain, the canonical host (Worker Custom Domain) and the mail
  host.
- **API tokens**: each token's name, id and permissions, and where its value is kept. The CLI token and the Worker's
  `CLOUDFLARE_API_TOKEN` are separate tokens.
- **Account resources**: the Worker and the bridge Worker with their Custom Domain ids; the buckets with their
  locations and lifecycle rules; each queue's id; the Directory's name (`DIRECTORY_NAME`) and region; the Analytics
  Engine dataset; the Email Sending event subscription id; the Access application and policy ids.
- **Zone resources**: each DNS record, Worker route, Email Routing rule or catch-all and Email Sending subdomain the
  deployment uses, with its id and what made it (`domain add`, a Custom Domain, by hand, or before Cubby). Mark the
  records Cubby must never delete.
- **Cubby objects**: the Domain id, the Operator's User and Account ids, test Users, and app-password ids (the id
  revokes a password; it is not the secret).
- **The relay**: its host, directory and how it is run (`cubby relay deploy` or another tool), and which mail hosts
  its `routes.json` serves.
- **Secrets and where each is kept**: the CLI token, the Worker token, `INTERNAL_MARKER`, `BACKUP_KEY` (with a second
  copy: losing it makes every backup unreadable), `IMAP_PREAMBLE_SECRET`, `IMAP_BRIDGE_SECRET`, the alert webhook
  URL, and each app password. `BOOTSTRAP_TOKEN` is spent by setup; delete it from the Worker.
- **History**: dated changes (moves, restores, switches, recreations) with what was kept and what was deleted.
