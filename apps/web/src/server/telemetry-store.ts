import "server-only";

/**
 * Which store holds the traces, logs and metrics: ClickHouse, or the Postgres
 * the product already uses (the ingest service reads the same variable). Read on
 * every call, so a test can run one module against both.
 */
export function postgresTelemetry(): boolean {
  const store = process.env.OBSTACK_TELEMETRY_STORE || "clickhouse";
  if (store !== "clickhouse" && store !== "postgres") {
    throw new Error(`OBSTACK_TELEMETRY_STORE must be "clickhouse" or "postgres", got "${store}"`);
  }
  return store === "postgres";
}

/**
 * The statement for the store in use. The two of a pair take the same
 * parameters and return the same rows, down to the JSON type of each column: the
 * integration suites run against both.
 */
export function forStore(clickhouse: string, postgres: string): string {
  return postgresTelemetry() ? postgres : clickhouse;
}

const POSTGRES_TYPES: Record<string, string> = {
  String: "text",
  UInt8: "bigint",
  UInt32: "bigint",
  UInt64: "bigint",
  Int64: "bigint",
  Float64: "double precision",
  "Array(String)": "text[]",
};

/**
 * Turns ClickHouse's `{name:Type}` placeholders into Postgres's `$n`. The
 * Postgres statements are written with the same ones, so the workspace tripwire
 * in `clickhouse.ts` reads both stores' SQL alike and every value stays bound
 * (D11).
 */
export function bindForPostgres(
  sql: string,
  params: Record<string, unknown>,
): { text: string; values: unknown[] } {
  const names: string[] = [];
  const text = sql.replace(/\{(\w+):([\w()]+)\}/g, (_, name: string, type: string) => {
    if (!(name in params)) throw new Error(`no value for the placeholder {${name}:${type}}`);
    const cast = POSTGRES_TYPES[type];
    if (!cast) throw new Error(`no Postgres type for the placeholder {${name}:${type}}`);
    if (!names.includes(name)) names.push(name);
    return `$${names.indexOf(name) + 1}::${cast}`;
  });
  return { text, values: names.map((name) => storable(params[name])) };
}

/** Postgres text holds no NUL. Ingest replaces it the same way as it writes. */
function storable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(storable);
  return typeof value === "string" ? value.replaceAll("\0", "\uFFFD") : value;
}

/** The store stopped a read because it ran longer than it was given. */
export class ReadTimeout extends Error {
  constructor(cause: unknown) {
    super("the read took longer than it was given", { cause });
    this.name = "ReadTimeout";
  }
}

/** By either store's code: ClickHouse's TIMEOUT_EXCEEDED or Postgres's query_canceled. */
export function isTimeout(error: unknown): boolean {
  return ["159", "57014"].includes((error as { code?: string }).code ?? "");
}
