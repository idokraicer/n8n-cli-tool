import { N8nClient } from "../client";
import { resolveInstance } from "../config";
import { emitError, emitJson, resolveOutputMode, toCliError } from "../format";
import { resolveWorkflowRef } from "../name-resolve";
import type { ResolvedInstance, WorkflowDefinition } from "../types";
import { buildWorkflowUrl, parseN8nUrl } from "../url";

export interface DeactivateOpts {
  yes?: boolean;
  instance?: string;
  json?: boolean;
  text?: boolean;
  quiet?: boolean;
}

/** True when other workflows can call this one; n8n runs such calls even when it is inactive. */
export function isCallableSubWorkflow(workflow: WorkflowDefinition): boolean {
  return (workflow.nodes ?? []).some(
    (node) => node.type === "n8n-nodes-base.executeWorkflowTrigger" && !node.disabled,
  );
}

type ClientFactory = (instance: ResolvedInstance) => N8nClient;

const defaultClientFactory: ClientFactory = (instance) =>
  new N8nClient({ baseUrl: instance.baseUrl, apiKey: instance.apiKey });

export async function runDeactivate(
  ref: string,
  opts: DeactivateOpts,
  clientFactory: ClientFactory = defaultClientFactory,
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
    const basePayload = {
      instance: instance.host,
      workflow: {
        id,
        name: workflow.name,
        url: buildWorkflowUrl(instance.baseUrl, id),
      },
      ...(isCallableSubWorkflow(workflow)
        ? {
            warning:
              "This workflow has an Execute Workflow Trigger. Other workflows can still call it while it is inactive, so deactivating does not stop those runs.",
          }
        : {}),
    };

    if (!workflow.active) {
      emitJson({
        ...basePayload,
        deactivated: false,
        alreadyInactive: true,
        wasActive: false,
        active: false,
      });
      return 0;
    }

    if (!opts.yes) {
      emitJson({
        ...basePayload,
        deactivated: false,
        alreadyInactive: false,
        wasActive: true,
        active: true,
        hint:
          "Preview only — nothing was deactivated. Re-run with --yes to deactivate the workflow (its triggers stop firing).",
      });
      return 0;
    }

    const result = await client.deactivateWorkflow(id);
    emitJson({
      ...basePayload,
      deactivated: true,
      alreadyInactive: false,
      wasActive: true,
      active: result.active ?? false,
    });
    return 0;
  } catch (err) {
    emitError(toCliError(err), mode);
    return 2;
  }
}
