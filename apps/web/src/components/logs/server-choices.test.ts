import assert from "node:assert/strict";
import test from "node:test";
import { LISTING, TOO_LONG, serverChoices } from "./server-choices";

// run with: npm test --workspace apps/web

const line = (host: string, pod = "") => ({ host, pod });

test("without a sign of a server there is no filter for one, also when listing them took too long", () => {
  for (const hosts of [undefined, null, []]) {
    assert.equal(serverChoices({ chosen: "", lines: [line(""), line("cart-1", "cart-1")], hosts }), null, String(hosts));
  }
});

test("a chosen server or a line that names one is enough to have the filter from the start", () => {
  assert.deepEqual(serverChoices({ chosen: "web-1", lines: [], hosts: undefined }), { names: [], note: LISTING });
  assert.deepEqual(serverChoices({ chosen: "web-1", lines: [], hosts: null }), { names: [], note: TOO_LONG });
  const lines = [line("web-2"), line("fw01"), line("web-2"), line("node-a", "cart-1")];
  assert.deepEqual(serverChoices({ chosen: "", lines, hosts: undefined }), { names: ["fw01", "node-a", "web-2"], note: LISTING });
  assert.deepEqual(serverChoices({ chosen: "", lines, hosts: null }), { names: ["fw01", "node-a", "web-2"], note: TOO_LONG });
});

test("once they are listed, the filter has them all and says nothing", () => {
  assert.deepEqual(serverChoices({ chosen: "", lines: [], hosts: ["fw01", "web-1"] }), { names: ["fw01", "web-1"], note: null });
  // The list can be a minute old: a server that has only just started is on a line.
  assert.deepEqual(serverChoices({ chosen: "", lines: [line("new-1")], hosts: ["fw01", "web-1"] })?.names, ["fw01", "new-1", "web-1"]);
});
