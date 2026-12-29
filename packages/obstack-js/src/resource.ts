import { arch, hostname } from "node:os";
import { resources } from "@opentelemetry/sdk-node";

/**
 * What OpenTelemetry would send with every span, log line and metric, and nobody expects of two
 * lines: the whole command line, which can have a password in it, the user the program runs as,
 * and where Node is installed. The name is the title of the process, and on Windows that of the
 * console, which shows the command line too. The id of the machine is not asked for at all,
 * because on some systems that starts another program.
 */
const NOT_SENT = ["process.command", "process.command_args", "process.executable.name", "process.executable.path", "process.owner"];

const theProcess: resources.ResourceDetector = {
  detect(config) {
    const { attributes = {} } = resources.processDetector.detect(config);
    return { attributes: Object.fromEntries(Object.entries(attributes).filter(([name]) => !NOT_SENT.includes(name))) };
  },
};

/** OpenTelemetry's names for the kinds of processors that Node calls something else. */
const ARCH: Record<string, string> = { arm: "arm32", ppc: "ppc32", x64: "amd64" };

const theMachine: resources.ResourceDetector = {
  detect: () => ({ attributes: { "host.name": hostname(), "host.arch": ARCH[arch()] ?? arch() } }),
};

/** Undefined where OTEL_NODE_RESOURCE_DETECTORS is set: then that says it, as everywhere else in OpenTelemetry. */
export const resourceDetectors = (): resources.ResourceDetector[] | undefined =>
  process.env.OTEL_NODE_RESOURCE_DETECTORS?.trim() ? undefined : [resources.envDetector, theProcess, theMachine];
