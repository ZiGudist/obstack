/** The four settings that both batch processors take. One that is left out has
 *  OpenTelemetry's default. */
interface BatchSettings {
  scheduledDelayMillis?: number;
  exportTimeoutMillis?: number;
  maxQueueSize?: number;
  maxExportBatchSize?: number;
}

/**
 * What the standard variables say about batches: `OTEL_BSP_*` for spans and
 * `OTEL_BLRP_*` for logs. OpenTelemetry reads them only for the processors that it
 * makes itself. A value that is not a number above zero is treated as not set, as it
 * is there.
 */
export function batchSettings(prefix: "OTEL_BSP" | "OTEL_BLRP"): BatchSettings {
  return {
    scheduledDelayMillis: positive(`${prefix}_SCHEDULE_DELAY`),
    exportTimeoutMillis: positive(`${prefix}_EXPORT_TIMEOUT`),
    maxQueueSize: positive(`${prefix}_MAX_QUEUE_SIZE`),
    maxExportBatchSize: positive(`${prefix}_MAX_EXPORT_BATCH_SIZE`),
  };
}

function positive(variable: string): number | undefined {
  const value = Number(process.env[variable]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
