# Self-host obstack with one command

```bash
./install.sh             # download the released images
./install.sh --build     # or build them from this checkout
```

The guide is [apps/web/src/content/docs/self-hosting/install/index.mdx](../../apps/web/src/content/docs/self-hosting/install/index.mdx),
which every install also serves at `/docs/self-hosting/install`.

| file | what it is |
|---|---|
| `install.sh` | installs and upgrades; writes `.env` once and keeps it |
| `docker-compose.yml` | the whole install in one file, so `curl … \| sh` needs no checkout |
| `docker-compose.build.yml` | builds the three images from source |

## Releasing

`RELEASE` in `install.sh` is the commit whose images people get. A merge to master changes
nothing for them until it names a newer one:

1. Publish `obstack-web:live-sha-<commit>`, `obstack-ingest:sha-<commit>` and
   `obstack-clickhouse:sha-<commit>` for that commit, each for amd64 and arm64.
2. Set `RELEASE` to it, and try a new install and an upgrade.
3. Set the same commit in the template at Dokploy.

A fix that people need, such as one for security, has reached them only after step 2. A change
to `docker-compose.yml` that needs something new from an image goes out together with it.

Images older than this folder do not know `OBSTACK_BILLING_MODE=off` or
`OBSTACK_REVOKE_DEV_KEY`, and `install.sh` stops obstack if it finds one.

[`deploy/compose`](../compose) is the stack for working on obstack. It has public
passwords and a public API key, so it is not for hosting.
