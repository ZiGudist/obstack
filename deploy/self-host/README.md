# Self-host obstack with one command

```bash
./install.sh             # pull the released images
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

`RELEASE` in `install.sh` is the commit whose images people get. It is empty until
the first release: CI must have published `obstack-web:live-sha-<commit>`,
`obstack-ingest:sha-<commit>` and `obstack-clickhouse:sha-<commit>` for a commit that
includes this folder. Older images do not know `OBSTACK_BILLING_MODE=off` or
`OBSTACK_REVOKE_DEV_KEY`, and `install.sh` stops obstack if it finds one.

Until then the guide and the root README install from a clone, which builds the images.
With the first release, lead with `curl -fsSL <raw URL of install.sh> | sh` in both.

[`deploy/compose`](../compose) is the stack for working on obstack. It has public
passwords and a public API key, so it is not for hosting.
