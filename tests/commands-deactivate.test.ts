import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDeactivate } from "../src/commands/deactivate";

let home: string;

async function captureStdout<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string }> {
  const originalWrite = process.stdout.write;
  let stdout = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    return { result: await fn(), stdout };
  } finally {
    process.stdout.write = originalWrite;
  }
}

function clientStub(active: boolean) {
  const deactivated: string[] = [];
  const client = {
    getWorkflow: async () => ({ id: "W1", name: "Flow", active, nodes: [], connections: {} }),
    deactivateWorkflow: async (id: string) => {
      deactivated.push(id);
      return { id, name: "Flow", active: false, nodes: [], connections: {} };
    },
  };
  return { client, deactivated };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "n8n-helper-deactivate-home-"));
  process.env.N8N_HELPER_HOME = home;
  process.env.N8N_API_KEY = "K";
  process.env.N8N_BASE_URL = "https://h.co";
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.N8N_HELPER_HOME;
  delete process.env.N8N_API_KEY;
  delete process.env.N8N_BASE_URL;
});

test("runDeactivate previews without --yes", async () => {
  const { client, deactivated } = clientStub(true);
  const { result, stdout } = await captureStdout(() =>
    runDeactivate("https://h.co/workflow/W1", {}, () => client as never),
  );
  expect(result).toBe(0);
  expect(deactivated).toEqual([]);
  const out = JSON.parse(stdout);
  expect(out).toMatchObject({ deactivated: false, wasActive: true, active: true });
  expect(out.hint).toContain("--yes");
});

test("runDeactivate --yes deactivates an active workflow", async () => {
  const { client, deactivated } = clientStub(true);
  const { result, stdout } = await captureStdout(() =>
    runDeactivate("https://h.co/workflow/W1", { yes: true }, () => client as never),
  );
  expect(result).toBe(0);
  expect(deactivated).toEqual(["W1"]);
  expect(JSON.parse(stdout)).toMatchObject({
    deactivated: true,
    wasActive: true,
    active: false,
    workflow: { id: "W1", url: "https://h.co/workflow/W1" },
  });
});

test("runDeactivate is a no-op on an inactive workflow", async () => {
  const { client, deactivated } = clientStub(false);
  const { result, stdout } = await captureStdout(() =>
    runDeactivate("https://h.co/workflow/W1", { yes: true }, () => client as never),
  );
  expect(result).toBe(0);
  expect(deactivated).toEqual([]);
  expect(JSON.parse(stdout)).toMatchObject({ deactivated: false, alreadyInactive: true });
});

test("runDeactivate warns that a callable sub-workflow keeps running when called", async () => {
  const { client } = clientStub(true);
  const sub = {
    ...client,
    getWorkflow: async () => ({
      id: "W1",
      name: "Flow",
      active: true,
      nodes: [{ name: "When Executed", type: "n8n-nodes-base.executeWorkflowTrigger" }],
      connections: {},
    }),
  };
  const { stdout } = await captureStdout(() =>
    runDeactivate("https://h.co/workflow/W1", {}, () => sub as never),
  );
  expect(JSON.parse(stdout).warning).toContain("can still call it");
});

test("runDeactivate gives no warning for a normal trigger workflow", async () => {
  const { client } = clientStub(true);
  const { stdout } = await captureStdout(() =>
    runDeactivate("https://h.co/workflow/W1", {}, () => client as never),
  );
  expect(JSON.parse(stdout).warning).toBeUndefined();
});
