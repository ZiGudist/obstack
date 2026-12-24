// One run of the checks at a time on this computer. A run may use most of Docker's memory, so two
// at once would slow each other down until steps run out of time and good code looks broken.
import { connect, createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Whoever listens here has the turn. The system closes a port together with its process, however
 * that ends, so a run that crashed can't keep the turn the way a lock file would.
 */
const TURN_PORT = 28757;
const HOST = "127.0.0.1";

export const duration = (ms) => {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
};

/** Listens on the port and tells everyone who connects who has the turn. False when it is taken. */
function listen(port, who) {
  return new Promise((done, fail) => {
    const waiting = new Set();
    const server = createServer((socket) => {
      waiting.add(socket);
      socket.on("error", () => {}).on("close", () => waiting.delete(socket));
      socket.unref();
      // Kept open: that it closes is how the others learn that the turn is free.
      socket.write(`${JSON.stringify(who)}\n`);
    });
    server.on("error", (error) => (error.code === "EADDRINUSE" ? done(false) : fail(error)));
    server.listen({ port, host: HOST, exclusive: true }, () => {
      server.unref();
      done(() => {
        for (const socket of waiting) socket.destroy();
        return new Promise((closed) => server.close(closed));
      });
    });
  });
}

/** Stays until the run that has the turn is gone. Calls `met` when that run says who it is. */
function untilGone(port, met) {
  return new Promise((done) => {
    let said = "";
    const socket = connect({ port, host: HOST });
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      if (said.includes("\n")) return;
      said += chunk;
      if (!said.includes("\n")) return;
      try {
        met(JSON.parse(said));
      } catch {
        // Some other program has the port. The reminder below names the port.
      }
    });
    socket.on("error", () => {}).on("close", done);
  });
}

/**
 * Waits for this run's turn, and says for whom it waits. `what` is the command, for the others to
 * read. Returns the function that gives the turn away; the end of the process does that too.
 */
export async function takeTurn({ what, folder }, { port = TURN_PORT, say = console.log, remindMs = 60_000 } = {}) {
  const asked = Date.now();
  const waited = () => duration(Date.now() - asked);
  let holder = null;
  let reminder;
  try {
    for (;;) {
      const giveAway = await listen(port, { what, folder, pid: process.pid, since: Date.now() });
      if (giveAway) {
        if (reminder) say(`It's this run's turn now, after ${waited()}.`);
        return giveAway;
      }
      reminder ??= setInterval(() => {
        say(`Still waiting, for ${waited()} now: ${holder ? `${holder.what}, process ${holder.pid}` : `something has port ${port} and doesn't say what it is`}.`);
      }, remindMs);
      await untilGone(port, (who) => {
        holder = who;
        say(`Waiting for another run of the checks: ${who.what} in ${who.folder}, process ${who.pid}, started ${duration(Date.now() - who.since)} ago. Ctrl-C stops waiting.`);
      });
      holder = null;
      await sleep(200);
    }
  } finally {
    clearInterval(reminder);
  }
}
