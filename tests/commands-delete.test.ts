import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIRM_TTL_MS, runDelete } from "../src/commands/delete";

let home: string;

async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  let stdout = "";
  let stderr = "";
  const sink = (append: (s: string) => void) =>
    ((chunk: string | Uint8Array) => {
      append(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
  process.stdout.write = sink((s) => (stdout += s));
  process.stderr.write = sink((s) => (stderr += s));
  try {
    return { result: await fn(), stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function clientStub() {
  const deleted: string[] = [];
  const state = { versionId: "v1", updatedAt: "2026-01-01T00:00:00.000Z" };
  const client = {
    getWorkflow: async () => ({
      id: "W1",
      name: "Old Flow",
      active: true,
      versionId: state.versionId,
      updatedAt: state.updatedAt,
      nodes: [],
      connections: {},
    }),
    deleteWorkflow: async (id: string) => {
      deleted.push(id);
      return {};
    },
  };
  return { client, deleted, state };
}

function tokenFrom(stdout: string): string {
  const out = JSON.parse(stdout);
  return out.confirmCommand.match(/--confirm (\S+)/)[1];
}

const REF = "https://h.co/workflow/W1";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "n8n-helper-delete-home-"));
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

test("first run asks for confirmation and deletes nothing", async () => {
  const { client, deleted } = clientStub();
  const { result, stdout } = await capture(() => runDelete(REF, {}, () => client as never));
  expect(result).toBe(0);
  expect(deleted).toEqual([]);
  const out = JSON.parse(stdout);
  expect(out).toMatchObject({ deleted: false, confirmationRequired: true });
  expect(out.message).toContain("Are you sure");
  expect(out.message).toContain("ACTIVE");
  expect(out.confirmCommand).toMatch(/^n8n-helper delete W1 --instance h\.co --confirm [0-9a-f]{8}$/);
});

test("second run with the token deletes, and the token is single-use", async () => {
  const { client, deleted } = clientStub();
  const first = await capture(() => runDelete(REF, {}, () => client as never));
  const token = tokenFrom(first.stdout);

  const second = await capture(() => runDelete(REF, { confirm: token }, () => client as never));
  expect(second.result).toBe(0);
  expect(deleted).toEqual(["W1"]);
  expect(JSON.parse(second.stdout)).toMatchObject({ deleted: true, workflow: { id: "W1" } });

  const third = await capture(() => runDelete(REF, { confirm: token }, () => client as never));
  expect(third.result).toBe(2);
  expect(deleted).toEqual(["W1"]);
});

test("a wrong token deletes nothing", async () => {
  const { client, deleted } = clientStub();
  await capture(() => runDelete(REF, {}, () => client as never));
  const { result } = await capture(() => runDelete(REF, { confirm: "deadbeef" }, () => client as never));
  expect(result).toBe(2);
  expect(deleted).toEqual([]);
});

test("an expired token deletes nothing", async () => {
  const { client, deleted } = clientStub();
  const t0 = 1_000_000;
  const first = await capture(() => runDelete(REF, {}, () => client as never, () => t0));
  const token = tokenFrom(first.stdout);
  const { result } = await capture(() =>
    runDelete(REF, { confirm: token }, () => client as never, () => t0 + CONFIRM_TTL_MS + 1),
  );
  expect(result).toBe(2);
  expect(deleted).toEqual([]);
});

test("refuses when the workflow changed between the two runs", async () => {
  const { client, deleted, state } = clientStub();
  const first = await capture(() => runDelete(REF, {}, () => client as never));
  const token = tokenFrom(first.stdout);
  state.versionId = "v2";
  const { result, stderr, stdout } = await capture(() =>
    runDelete(REF, { confirm: token }, () => client as never),
  );
  expect(result).toBe(2);
  expect(deleted).toEqual([]);
  expect(stderr + stdout).toContain("changed since");
});

test("refuses when only updatedAt changed (e.g. a rename)", async () => {
  const { client, deleted, state } = clientStub();
  const first = await capture(() => runDelete(REF, {}, () => client as never));
  const token = tokenFrom(first.stdout);
  state.updatedAt = "2026-01-02T00:00:00.000Z";
  const { result } = await capture(() => runDelete(REF, { confirm: token }, () => client as never));
  expect(result).toBe(2);
  expect(deleted).toEqual([]);
});

test("a failed DELETE gives the token back so the same confirm command can be retried", async () => {
  const { client, deleted } = clientStub();
  let failNext = true;
  const flaky = {
    ...client,
    deleteWorkflow: async (id: string) => {
      if (failNext) {
        failNext = false;
        throw new Error("socket hang up");
      }
      return client.deleteWorkflow(id);
    },
  };
  const first = await capture(() => runDelete(REF, {}, () => flaky as never));
  const token = tokenFrom(first.stdout);

  const failed = await capture(() => runDelete(REF, { confirm: token }, () => flaky as never));
  expect(failed.result).toBe(2);
  expect(deleted).toEqual([]);

  const retried = await capture(() => runDelete(REF, { confirm: token }, () => flaky as never));
  expect(retried.result).toBe(0);
  expect(deleted).toEqual(["W1"]);
});

test("pending confirmations for different workflows do not overwrite each other", async () => {
  const a = clientStub();
  const b = {
    ...clientStub().client,
    getWorkflow: async () => ({ id: "W2", name: "Other", active: false, nodes: [], connections: {} }),
  };
  const firstA = await capture(() => runDelete(REF, {}, () => a.client as never));
  await capture(() => runDelete("https://h.co/workflow/W2", {}, () => b as never));
  const { result } = await capture(() =>
    runDelete(REF, { confirm: tokenFrom(firstA.stdout) }, () => a.client as never),
  );
  expect(result).toBe(0);
  expect(a.deleted).toEqual(["W1"]);
});

test("warns when deleting a workflow other workflows can call", async () => {
  const { client } = clientStub();
  const sub = {
    ...client,
    getWorkflow: async () => ({
      ...(await client.getWorkflow()),
      nodes: [{ name: "When Executed", type: "n8n-nodes-base.executeWorkflowTrigger" }],
    }),
  };
  const { stdout } = await capture(() => runDelete(REF, {}, () => sub as never));
  expect(JSON.parse(stdout).warning).toContain("Execute Workflow Trigger");
});
