# ClickHouse and ingest on one server

The website and app run on Vercel and Postgres runs on Neon. This folder is the
rest: ClickHouse, ingest and Caddy on one Linux server.

| public name | goes to | who may use it |
|---|---|---|
| `ingest.obstack.dev` | ingest, OTLP/HTTP | anyone with an API key |
| `clickhouse.obstack.dev` | ClickHouse, HTTP queries only | the read-only `obstack_web` user |

Nothing else is published. `./test.sh` proves that on an x86-64 machine with
Docker, or an ARM one that can emulate it (Docker on a Mac can), along with the first start, the restart, and the backup and restore below. It
cannot prove Neon, Let's Encrypt or the server itself.

## What you need

- An **x86-64** server with Ubuntu 24.04. The images are not built for ARM.
- At least **2 vCPU, 4 GB RAM and a 40 GB SSD**. The three containers are capped
  at 3.3 GB together. With more RAM, raise `OBSTACK_CLICKHOUSE_MEMORY` in `.env`
  to about 60% of it.
- A firewall at the provider that allows in TCP 80 and 443 from everywhere and
  TCP 22 from you. Use the provider's: `ufw` does not filter Docker's ports.
- Neon's **direct** connection string. In Neon's Connect dialog, turn
  "Connection pooling" off; the host name must not contain `-pooler`. Ingest
  changes tables at boot, and
  [Neon says](https://neon.com/docs/connect/connection-pooling) to use a direct
  connection for that. Ingest also polls Postgres every few seconds, so this
  Neon compute will never scale to zero.

## Install

Commands on the server run as root in `/opt/obstack`.

**1. DNS.** Point an `A` record for each of the two names at the server. Caddy
needs both, and port 80, to get certificates. Do not add `AAAA` records.
If `ingest.obstack.dev` is still live elsewhere, create the ClickHouse record
now and move the ingest one just before step 5.

**2. Copy this folder.** The server needs no Git and no registry login.

```bash
# on your computer, in the repo
rsync -a --exclude .env --exclude backups deploy/server/ root@SERVER:/opt/obstack/
# on the server
apt-get update && apt-get install -y docker.io docker-compose-v2 postgresql-client
```

**3. Fill in `.env`.**

```bash
cd /opt/obstack && cp .env.example .env && chmod 600 .env
sed -i "s/^OBSTACK_CLICKHOUSE_INGEST_PASSWORD=$/&$(openssl rand -hex 32)/; s/^OBSTACK_CLICKHOUSE_WEB_PASSWORD=$/&$(openssl rand -hex 32)/" .env
nano .env                                         # paste the Neon string between the quotes
grep -c '^OBSTACK_POSTGRES_DSN=.*-pooler' .env    # must print 0
```

**4. Start ClickHouse and ingest, still private, and revoke the public key.**
The migrations create an API key, `ok_dev_local`, that is printed in this repo.
Revoke it before Caddy opens the door.

```bash
docker compose up -d --wait ingest
docker compose logs ingest | grep 'schema migrations applied'    # two lines: clickhouse and postgres
( . ./.env; psql "$OBSTACK_POSTGRES_DSN" -c "UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = 'key_dev_local' RETURNING id, revoked_at" )
```

The last command must print one row with a date. If it does not, stop here.

**5. Open the door, then check it from your computer.**

```bash
docker compose up -d --wait                      # on the server

curl https://clickhouse.obstack.dev/ping         # Ok.
curl -o /dev/null -w '%{http_code}\n' https://clickhouse.obstack.dev/play          # 404
curl -u 'obstack_ingest:ITS_PASSWORD' -d 'SELECT 1' https://clickhouse.obstack.dev # Authentication failed
curl -o /dev/null -w '%{http_code}\n' https://ingest.obstack.dev/v1/traces \
  -H 'Authorization: Bearer ok_dev_local' -H 'content-type: application/json' -d '{}'   # 401
```

If the last one prints `200`, run `docker compose stop caddy` and repeat step 4.
If a certificate does not arrive, `docker compose logs caddy` says why; the
usual reasons are DNS and the firewall. While you sort that out, put
`CADDY_GLOBAL_OPTIONS='acme_ca https://acme-staging-v02.api.letsencrypt.org/directory'`
in `.env`, quotes included, to stay clear of Let's Encrypt's limits.

**6. Point the web app at it.** On Vercel: `CLICKHOUSE_URL=https://clickhouse.obstack.dev`,
`CLICKHOUSE_USER=obstack_web`, and `CLICKHOUSE_PASSWORD` set to
`OBSTACK_CLICKHOUSE_WEB_PASSWORD` from `.env`.

## Upgrade and roll back

Every version is the two `image:` lines in `docker-compose.yml`. To upgrade, set
them to a newer commit's tag and digest (the summary of CI's `images` run on
`master` lists them; the owner in the name is `zigudist`), take a backup, repeat the `rsync` from step 2, and then:

```bash
docker compose pull && docker compose up -d --wait --force-recreate
```

The versions pinned today predate migration `0017_rate_limits.sql`. The web app
refuses every login without that table, so move ingest to a build that includes
it before the web app goes live.

To roll back, restore the old lines and run the same commands. Migrations are
not undone; an older ingest runs against a newer schema as long as the newer
migrations only added things. ClickHouse may not start on data written by a
newer version, so if its line changed, rolling back means restoring the backup.

Never run a second ingest against these databases, here or anywhere else. It is
the only thing that applies migrations, and it takes no lock.

## Back up and restore ClickHouse

```bash
docker compose exec -T clickhouse clickhouse-client --query \
  "BACKUP DATABASE obstack TO Disk('backups', '$(date -u +%F).zip')"
```

The file is in `/opt/obstack/backups`. Copy it off the server, or it is lost with
the server: `rsync -a root@SERVER:/opt/obstack/backups/ ./obstack-backups/`. The
disk needs room for it, and nothing deletes old ones.

To restore, put the file in `backups/` and run this. It **replaces everything**
in ClickHouse. On a new server, do it after step 3, leave out the last line, and
carry on from step 4: the last line also starts Caddy, which must wait until
`ok_dev_local` is revoked.

```bash
chown 101:101 backups/FILE.zip
docker compose up -d --wait clickhouse && docker compose stop ingest
docker compose exec -T clickhouse clickhouse-client --query "DROP DATABASE IF EXISTS obstack SYNC"
docker compose exec -T clickhouse clickhouse-client --query "RESTORE DATABASE obstack FROM Disk('backups', 'FILE.zip')"
docker compose up -d --wait
```

## Day to day

- `docker compose ps` shows health and `docker compose logs -f ingest` shows logs.
- `docker compose exec clickhouse clickhouse-client` opens an admin prompt.
- `docker compose down` keeps the data. `docker compose down -v` **deletes it**.
- To change a password, edit `.env` and run `docker compose up -d --wait`. The
  web password must change on Vercel too.
