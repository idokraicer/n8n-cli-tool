import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { N8nClient } from "../client";
import { isCallableSubWorkflow } from "./deactivate";
import { getHome, resolveInstance } from "../config";
import { emitError, emitJson, resolveOutputMode, toCliError } from "../format";
import { resolveWorkflowRef } from "../name-resolve";
import { CliError, type ResolvedInstance } from "../types";
import { buildWorkflowUrl, parseN8nUrl } from "../url";

export interface DeleteOpts {
  confirm?: string;
  instance?: string;
  json?: boolean;
  text?: boolean;
  quiet?: boolean;
}

type ClientFactory = (instance: ResolvedInstance) => N8nClient;

const defaultClientFactory: ClientFactory = (instance) =>
  new N8nClient({ baseUrl: instance.baseUrl, apiKey: instance.apiKey });

export const CONFIRM_TTL_MS = 10 * 60 * 1000;

interface PendingDelete {
  token: string;
  host: string;
  workflowId: string;
  revision?: string;
  expiresAt: number;
}

function pendingPath(): string {
  return join(getHome(), "pending-deletes.json");
}

function loadPending(now: number): PendingDelete[] {
  const path = pendingPath();
  if (!existsSync(path)) return [];
  try {
    const rows = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(rows)) return [];
    return (rows as PendingDelete[]).filter((row) => row.expiresAt > now);
  } catch {
    return [];
  }
}

/**
 * Re-reads the file right before writing so a parallel run's token is not
 * overwritten by a stale copy.
 */
function updatePending(
  now: number,
  change: (rows: PendingDelete[]) => PendingDelete[],
): void {
  mkdirSync(getHome(), { recursive: true });
  const rows = change(loadPending(now));
  writeFileSync(pendingPath(), JSON.stringify(rows, null, 2), { mode: 0o600 });
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function runDelete(
  ref: string,
  opts: DeleteOpts,
  clientFactory: ClientFactory = defaultClientFactory,
  now: () => number = Date.now,
): Promise<number> {
  const mode = resolveOutputMode(opts);

  try {
    const parsed = parseN8nUrl(ref);
    const instance = resolveInstance({
      host: opts.instance ?? parsed?.host,
      baseUrl: parsed?.baseUrl,
    });
    const client = clientFactory(instance);
    const resolved = await resolveWorkflowRef(ref, {
      host: instance.host,
      client,
    });
    const workflow = await client.getWorkflow(resolved.id);
    const id = String(workflow.id ?? resolved.id);
    // versionId alone misses renames/settings edits; updatedAt catches them.
    const revisionParts = [workflow.versionId, workflow.updatedAt].filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    );
    const revision = revisionParts.length ? revisionParts.join("|") : undefined;
    const basePayload = {
      instance: instance.host,
      workflow: {
        id,
        name: workflow.name,
        url: buildWorkflowUrl(instance.baseUrl, id),
        active: workflow.active ?? false,
      },
      ...(isCallableSubWorkflow(workflow)
        ? {
            warning:
              "This workflow has an Execute Workflow Trigger. Any workflow that calls it will fail once it is deleted.",
          }
        : {}),
    };

    const start = now();
    const pending = loadPending(start);

    if (!opts.confirm) {
      const token = randomBytes(4).toString("hex");
      updatePending(start, (rows) => [
        ...rows.filter((row) => !(row.host === instance.host && row.workflowId === id)),
        { token, host: instance.host, workflowId: id, revision, expiresAt: start + CONFIRM_TTL_MS },
      ]);
      const confirmCommand = `n8n-helper delete ${shellQuote(id)} --instance ${shellQuote(instance.host)} --confirm ${token}`;
      emitJson({
        ...basePayload,
        deleted: false,
        confirmationRequired: true,
        message: `Are you sure you want to permanently delete workflow "${workflow.name}" (${id})${workflow.active ? ", which is currently ACTIVE" : ""}? This cannot be undone. To delete it, run the confirm command within ${CONFIRM_TTL_MS / 60000} minutes.`,
        confirmCommand,
        expiresInMinutes: CONFIRM_TTL_MS / 60000,
      });
      return 0;
    }

    const match = pending.find(
      (row) =>
        row.token === opts.confirm &&
        row.host === instance.host &&
        row.workflowId === id,
    );
    if (!match) {
      throw new CliError(
        "bad-arguments",
        `Confirmation token "${opts.confirm}" is invalid or expired for workflow ${id}. Nothing was deleted.`,
        undefined,
        "Run `n8n-helper delete <workflow>` without --confirm to get a fresh confirm command.",
      );
    }

    // One-time token: consume it before deleting.
    updatePending(start, (rows) => rows.filter((row) => row.token !== match.token));

    if (match.revision !== revision) {
      throw new CliError(
        "conflict",
        `Workflow ${id} changed since the delete was requested. Nothing was deleted.`,
        undefined,
        "Review the workflow, then run `n8n-helper delete <workflow>` again for a fresh confirm command.",
      );
    }

    try {
      await client.deleteWorkflow(id);
    } catch (err) {
      // The workflow may still exist: give the token back so the same
      // confirm command can be retried (the revision check still applies).
      updatePending(start, (rows) => [...rows, match]);
      throw err;
    }
    emitJson({
      ...basePayload,
      deleted: true,
      hint: "Run `n8n-helper sync` to drop it from the local catalog.",
    });
    return 0;
  } catch (err) {
    emitError(toCliError(err), mode);
    return 2;
  }
}
