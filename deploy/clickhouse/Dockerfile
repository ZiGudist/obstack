# obstack-clickhouse: the pinned ClickHouse plus obstack's two config files, for
# hosts that can't mount files from this repository. Published to ghcr.io by CI.
#
# Build it from the ROOT of the repository, so that the COPY paths resolve:
#   docker build -t obstack-clickhouse -f deploy/clickhouse/Dockerfile .
#
# obstack-users.xml creates the two users and stays a single source: this copies
# the file that deploy/compose mounts. It reads both passwords from the container's
# environment, OBSTACK_CLICKHOUSE_INGEST_PASSWORD and OBSTACK_CLICKHOUSE_WEB_PASSWORD.
#
# D350: that file also keeps the base image's `default` user on loopback. The base
# image does so itself only while neither CLICKHOUSE_USER nor CLICKHOUSE_PASSWORD is
# set; setting either makes `default` a superuser anyone on the network can reach.
# The file holds regardless, but do NOT set those two on this image.
#
# D358: obstack-logs.xml removes ClickHouse's system.*_log tables, which have no TTL
# and would slowly fill a small disk, and keeps query_log for 7 days.
#
# Data is in /var/lib/clickhouse. 8123 is HTTP and answers health checks on /ping.
FROM clickhouse/clickhouse-server:26.3.17.110

COPY deploy/compose/clickhouse/users.d/obstack-users.xml /etc/clickhouse-server/users.d/obstack-users.xml
COPY deploy/clickhouse/config.d/obstack-logs.xml /etc/clickhouse-server/config.d/obstack-logs.xml

EXPOSE 8123 9000
