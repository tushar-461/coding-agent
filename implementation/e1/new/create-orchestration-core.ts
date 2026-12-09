/**
 *  MIT No Attribution
 *
 *  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy of
 *  the Software without restriction, including without limitation the rights to
 *  use, copy, merge, publish, distribute, sublicense, and/or sell copies of
 *  the Software, and to permit persons to whom the Software is furnished to do so.
 *
 *  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *  SOFTWARE.
 */

/**
 * API graph intake for E1 — seed a dependency DAG without Linear/Jira tickets.
 *
 * Reuses the surface-agnostic executor:
 *   validate request → declarativeGraphSource → discoverOrchestration
 *   → loadOrchestration → releaseReadyChildren (roots only)
 *
 * Dependents stay ``blocked`` on OrchestrationTable until the existing
 * TaskTable-stream reconciler marks predecessors ``succeeded``
 * (COMPLETED with build_passed !== false) and releases them with stacked bases.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyResult } from 'aws-lambda';
import { createTaskCore } from './create-task-core';
import { discoverOrchestration } from './orchestration-discovery';
import { declarativeGraphSource } from './orchestration-graph-source';
import {
  applyTerminalCreateFailures,
  readConcurrencyBudget,
  releaseReadyChildren,
} from './orchestration-release';
import { isIntegrationNode } from './orchestration-integration-node';
import { loadOrchestration, type OrchestrationReleaseContext } from './orchestration-store';
import { lookupRepo } from './repo-config';
import { logger } from './logger';
import { ErrorCode, errorResponse, successResponse } from './response';
import type {
  CreateOrchestrationNode,
  CreateOrchestrationNodeResult,
  CreateOrchestrationRequest,
  CreateOrchestrationResponse,
} from './types';
import { isValidRepo, MAX_TASK_DESCRIPTION_LENGTH } from './validation';
import type { SubIssueNode } from './linear-subissue-fetch';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

/** Hard ceiling for one API graph (Linear discovery uses 100; keep API smaller). */
export const MAX_ORCHESTRATION_NODES = 50;

/** Node ids become DynamoDB SKs and createTaskCore idempotency key segments. */
const NODE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Same charset createTaskCore accepts for Idempotency-Key. */
const ORCHESTRATION_KEY_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

const DEFAULT_BRANCH_PATTERN = /^[a-zA-Z0-9._/-]{1,256}$/;

export interface CreateOrchestrationContext {
  readonly userId: string;
  /** Idempotency / orchestration key from header when body omits it. */
  readonly orchestrationKey?: string;
}

export interface CreateOrchestrationDeps {
  readonly ddb?: DynamoDBDocumentClient;
  readonly tableName?: string;
  readonly createTaskCore?: typeof createTaskCore;
  readonly lookupRepo?: typeof lookupRepo;
  readonly now?: () => string;
  readonly userConcurrencyTableName?: string;
  readonly maxConcurrentTasksPerUser?: number;
  readonly defaultBranchFallback?: string;
}

export interface ValidatedOrchestrationGraph {
  readonly repo: string;
  readonly orchestrationKey: string;
  readonly title?: string;
  readonly description?: string;
  readonly workflowRef?: string;
  readonly defaultBranch: string;
  readonly nodes: readonly SubIssueNode[];
}

/**
 * Validate + normalize an untrusted create-orchestration body.
 * Pure — no I/O — so unit tests cover every rejection without DynamoDB.
 */
export function validateCreateOrchestrationRequest(
  body: CreateOrchestrationRequest,
  headerOrchestrationKey?: string,
): { ok: true; value: ValidatedOrchestrationGraph } | { ok: false; message: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, message: 'Request body must be a JSON object.' };
  }
  if (typeof body.repo !== 'string' || !isValidRepo(body.repo)) {
    return { ok: false, message: "Field 'repo' must be a valid owner/repo string." };
  }

  const orchestrationKey = body.orchestration_key ?? headerOrchestrationKey;
  if (typeof orchestrationKey !== 'string' || !ORCHESTRATION_KEY_PATTERN.test(orchestrationKey)) {
    return {
      ok: false,
      message:
        "Provide 'orchestration_key' in the body or an Idempotency-Key header "
        + '(1–128 chars: letters, digits, underscore, hyphen).',
    };
  }

  if (body.title !== undefined && (typeof body.title !== 'string' || body.title.length > 500)) {
    return { ok: false, message: "Field 'title' must be a string of at most 500 characters." };
  }
  if (
    body.description !== undefined
    && (typeof body.description !== 'string' || body.description.length > MAX_TASK_DESCRIPTION_LENGTH)
  ) {
    return {
      ok: false,
      message: `Field 'description' must be a string of at most ${MAX_TASK_DESCRIPTION_LENGTH} characters.`,
    };
  }
  if (body.workflow_ref !== undefined && typeof body.workflow_ref !== 'string') {
    return { ok: false, message: "Field 'workflow_ref' must be a string when provided." };
  }

  const defaultBranch = body.default_branch ?? 'main';
  if (typeof defaultBranch !== 'string' || !DEFAULT_BRANCH_PATTERN.test(defaultBranch)) {
    return { ok: false, message: "Field 'default_branch' must be a valid git branch name." };
  }

  if (!Array.isArray(body.nodes) || body.nodes.length === 0) {
    return { ok: false, message: "Field 'nodes' must be a non-empty array." };
  }
  if (body.nodes.length > MAX_ORCHESTRATION_NODES) {
    return {
      ok: false,
      message: `Field 'nodes' may contain at most ${MAX_ORCHESTRATION_NODES} entries.`,
    };
  }

  const normalized: SubIssueNode[] = [];
  for (let i = 0; i < body.nodes.length; i += 1) {
    const node = body.nodes[i] as CreateOrchestrationNode;
    if (!node || typeof node !== 'object') {
      return { ok: false, message: `nodes[${i}] must be an object.` };
    }
    if (typeof node.id !== 'string' || !NODE_ID_PATTERN.test(node.id)) {
      return {
        ok: false,
        message:
          `nodes[${i}].id must match ${NODE_ID_PATTERN} `
          + '(start with alphanumeric; letters, digits, underscore, hyphen; max 64).',
      };
    }
    if (node.depends_on !== undefined) {
      if (!Array.isArray(node.depends_on) || node.depends_on.some((d) => typeof d !== 'string')) {
        return { ok: false, message: `nodes[${i}].depends_on must be an array of strings.` };
      }
      for (const dep of node.depends_on) {
        if (!NODE_ID_PATTERN.test(dep)) {
          return { ok: false, message: `nodes[${i}].depends_on contains invalid id '${dep}'.` };
        }
      }
    }
    if (node.title !== undefined && (typeof node.title !== 'string' || node.title.length > 500)) {
      return { ok: false, message: `nodes[${i}].title must be a string of at most 500 characters.` };
    }
    const taskDescription = node.task_description ?? node.title;
    if (typeof taskDescription !== 'string' || taskDescription.trim().length === 0) {
      return {
        ok: false,
        message: `nodes[${i}] needs a non-empty task_description (or title).`,
      };
    }
    if (taskDescription.length > MAX_TASK_DESCRIPTION_LENGTH) {
      return {
        ok: false,
        message: `nodes[${i}].task_description exceeds ${MAX_TASK_DESCRIPTION_LENGTH} characters.`,
      };
    }
    if (node.workflow_ref !== undefined && typeof node.workflow_ref !== 'string') {
      return { ok: false, message: `nodes[${i}].workflow_ref must be a string when provided.` };
    }

    const workflowRef = node.workflow_ref ?? body.workflow_ref;
    normalized.push({
      id: node.id,
      depends_on: [...new Set(node.depends_on ?? [])],
      ...(node.title !== undefined && { title: node.title }),
      description: taskDescription,
      ...(workflowRef !== undefined && {
        channel_metadata: { workflow_ref: workflowRef },
      }),
    });
  }

  return {
    ok: true,
    value: {
      repo: body.repo,
      orchestrationKey,
      ...(body.title !== undefined && { title: body.title }),
      ...(body.description !== undefined && { description: body.description }),
      ...(body.workflow_ref !== undefined && { workflowRef: body.workflow_ref }),
      defaultBranch,
      nodes: normalized,
    },
  };
}

/**
 * Parent ref hashed into orchestration_id. Includes the user so two callers
 * with the same orchestration_key never share a graph (credentials_ref also
 * carries the user for the seed collision guard).
 */
export function apiOrchestrationParentRef(userId: string, orchestrationKey: string): string {
  return `api:${userId}:${orchestrationKey}`;
}

export function apiOrchestrationCredentialsRef(userId: string): string {
  return `api:${userId}`;
}

function toNodeResults(
  children: readonly { sub_issue_id: string; depends_on: readonly string[]; child_status: string; child_task_id?: string; child_branch_name?: string }[],
): CreateOrchestrationNodeResult[] {
  return children
    .filter((c) => !isIntegrationNode(c.sub_issue_id))
    .map((c) => ({
      id: c.sub_issue_id,
      depends_on: c.depends_on,
      child_status: c.child_status,
      ...(c.child_task_id !== undefined && { child_task_id: c.child_task_id }),
      ...(c.child_branch_name !== undefined && { child_branch_name: c.child_branch_name }),
    }));
}

/**
 * Seed + release roots for an API-declared dependency graph.
 */
export async function createOrchestrationCore(
  body: CreateOrchestrationRequest,
  context: CreateOrchestrationContext,
  requestId: string,
  deps: CreateOrchestrationDeps = {},
): Promise<APIGatewayProxyResult> {
  const validated = validateCreateOrchestrationRequest(body, context.orchestrationKey);
  if (!validated.ok) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, validated.message, requestId);
  }
  const graph = validated.value;

  const tableName = deps.tableName ?? process.env.ORCHESTRATION_TABLE_NAME;
  if (!tableName) {
    return errorResponse(
      503,
      ErrorCode.SERVICE_UNAVAILABLE,
      'Orchestration table is not configured.',
      requestId,
    );
  }

  const lookup = deps.lookupRepo ?? lookupRepo;
  const { onboarded } = await lookup(graph.repo);
  if (!onboarded) {
    return errorResponse(
      422,
      ErrorCode.REPO_NOT_ONBOARDED,
      `Repository '${graph.repo}' is not onboarded. Register it with a Blueprint before submitting orchestrations.`,
      requestId,
    );
  }

  const doc = deps.ddb ?? ddb;
  const createTask = deps.createTaskCore ?? createTaskCore;
  const now = (deps.now ?? (() => new Date().toISOString()))();
  const parentIssueRef = apiOrchestrationParentRef(context.userId, graph.orchestrationKey);
  const credentialsRef = apiOrchestrationCredentialsRef(context.userId);

  const releaseContext: OrchestrationReleaseContext = {
    platform_user_id: context.userId,
    channel_source: 'api',
    ...((graph.title !== undefined || graph.description !== undefined) && {
      parent_context: {
        ...(graph.title !== undefined && { title: graph.title }),
        ...(graph.description !== undefined && { description: graph.description }),
      },
    }),
  };

  const discovery = await discoverOrchestration({
    ddb: doc,
    tableName,
    parentIssueRef,
    credentialsRef,
    repo: graph.repo,
    now,
    releaseContext,
    graphSource: declarativeGraphSource(graph.nodes),
  });

  if (discovery.kind === 'single_task') {
    // validateCreateOrchestrationRequest already requires nodes; this is defensive.
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Orchestration graph has no nodes.', requestId);
  }
  if (discovery.kind === 'rejected') {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, discovery.message, requestId);
  }
  if (discovery.kind === 'error') {
    return errorResponse(500, ErrorCode.INTERNAL_ERROR, discovery.message, requestId);
  }

  // Fresh seed or extend-with-no-op / already-existed: load snapshot and release
  // any children still in ``ready`` (roots on first seed; leftovers after throttle).
  const orchestrationId = discovery.orchestrationId;
  let snapshot = await loadOrchestration(doc, tableName, orchestrationId);
  if (!snapshot) {
    logger.error('Orchestration seeded but snapshot missing', { orchestration_id: orchestrationId });
    return errorResponse(500, ErrorCode.INTERNAL_ERROR, 'Orchestration was seeded but could not be loaded.', requestId);
  }

  const concurrencyTable = deps.userConcurrencyTableName ?? process.env.USER_CONCURRENCY_TABLE_NAME;
  const maxConcurrent = deps.maxConcurrentTasksPerUser
    ?? (process.env.MAX_CONCURRENT_TASKS_PER_USER
      ? Number(process.env.MAX_CONCURRENT_TASKS_PER_USER)
      : undefined);
  const budget = concurrencyTable && maxConcurrent !== undefined
    ? await readConcurrencyBudget(doc, concurrencyTable, context.userId, maxConcurrent)
    : undefined;

  const defaultBranch = deps.defaultBranchFallback ?? graph.defaultBranch;
  const results = await releaseReadyChildren(
    doc,
    tableName,
    snapshot.children,
    snapshot.meta.release_context,
    createTask,
    now,
    snapshot.children,
    defaultBranch,
    budget,
  );
  const releasedRootCount = results.filter((r) => r.kind === 'released').length;

  // Deterministic create failures never become tasks, so skip dependents now
  // (same as the Linear seed path) rather than waiting for the reconciler.
  await applyTerminalCreateFailures(
    doc,
    tableName,
    orchestrationId,
    snapshot.children,
    results,
    now,
  );

  // Prefer a fresh load so child_task_id stamps from release are visible.
  const fresh = await loadOrchestration(doc, tableName, orchestrationId);
  if (fresh) snapshot = fresh;

  const alreadyExisted = discovery.kind === 'seeded'
    ? discovery.alreadyExisted
    : true; // extended ⇒ graph already existed

  const response: CreateOrchestrationResponse = {
    orchestration_id: orchestrationId,
    repo: graph.repo,
    already_existed: alreadyExisted,
    released_root_count: releasedRootCount,
    nodes: toNodeResults(snapshot.children),
  };

  logger.info('API orchestration accepted', {
    orchestration_id: orchestrationId,
    repo: graph.repo,
    node_count: graph.nodes.length,
    released_root_count: releasedRootCount,
    already_existed: alreadyExisted,
    request_id: requestId,
  });

  return successResponse(alreadyExisted ? 200 : 201, response, requestId);
}
