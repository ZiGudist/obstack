import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

const MIGRATIONS = path.resolve(import.meta.dirname, "../../../../../services/ingest/telemetrymigrations");

/**
 * A database of its own with ingest's telemetry tables, beside the one that
 * `OBSTACK_TEST_POSTGRES_DSN` names. It is for a suite that changes what every reader
 * goes by, such as how far the history of the metrics is filled: suites run side by side
 * in one database.
 *
 * It has to be there before `testing/telemetry.ts` is imported, which reads the address.
 */
export async function ownDatabase(dsn: string): Promise<{ dsn: string; client: Client; drop(): Promise<void> }> {
  const name = `obstack_it_${randomBytes(4).toString("hex")}`;
  const own = new URL(dsn);
  own.pathname = `/${name}`;
  const onServer = async (sql: string) => {
    const server = new Client({ connectionString: dsn });
    await server.connect();
    await server.query(sql).finally(() => server.end());
  };

  await onServer(`CREATE DATABASE ${name}`);
  const client = new Client({ connectionString: own.href });
  await client.connect();
  await client.query("CREATE SCHEMA telemetry; SET search_path TO telemetry, public");
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    await client.query(readFileSync(path.join(MIGRATIONS, file), "utf8"));
  }
  return {
    dsn: own.href,
    client,
    async drop() {
      await client.end();
      await onServer(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}
