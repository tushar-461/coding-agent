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

jest.mock('../../../src/handlers/shared/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  apiOrchestrationCredentialsRef,
  apiOrchestrationParentRef,
  createOrchestrationCore,
  validateCreateOrchestrationRequest,
} from '../../../src/handlers/shared/create-orchestration-core';
import { deriveOrchestrationId } from '../../../src/handlers/shared/orchestration-store';

describe('validateCreateOrchestrationRequest', () => {
  const valid = {
    repo: 'acme/app',
    orchestration_key: 'status-column-chain',
    nodes: [
      { id: 'add-status-col', task_description: 'Add status column', depends_on: [] as string[] },
      { id: 'status-api', task_description: 'API using status', depends_on: ['add-status-col'] },
    ],
  };

  test('accepts a linear A→B graph', () => {
    const result = validateCreateOrchestrationRequest(valid);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.nodes).toHaveLength(2);
      expect(result.value.nodes[1].depends_on).toEqual(['add-status-col']);
      expect(result.value.defaultBranch).toBe('main');
    }
  });

  test('accepts orchestration_key from the Idempotency-Key header', () => {
    const { orchestration_key: _omit, ...withoutKey } = valid;
    const result = validateCreateOrchestrationRequest(withoutKey, 'from-header');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.orchestrationKey).toBe('from-header');
  });

  test('rejects missing orchestration key', () => {
    const { orchestration_key: _omit, ...withoutKey } = valid;
    const result = validateCreateOrchestrationRequest(withoutKey);
    expect(result.ok).toBe(false);
  });

  test('rejects empty nodes', () => {
    const result = validateCreateOrchestrationRequest({ ...valid, nodes: [] });
    expect(result.ok).toBe(false);
  });

  test('rejects bad node ids', () => {
    const result = validateCreateOrchestrationRequest({
      ...valid,
      nodes: [{ id: 'bad id!', task_description: 'x' }],
    });
    expect(result.ok).toBe(false);
  });

  test('rejects invalid repo', () => {
    const result = validateCreateOrchestrationRequest({ ...valid, repo: 'not-a-repo' });
    expect(result.ok).toBe(false);
  });

  test('requires task_description or title on each node', () => {
    const result = validateCreateOrchestrationRequest({
      ...valid,
      nodes: [{ id: 'alone', depends_on: [] }],
    });
    expect(result.ok).toBe(false);
  });
});

describe('api orchestration identity helpers', () => {
  test('parent ref includes user + key so tenants do not collide', () => {
    expect(apiOrchestrationParentRef('user-a', 'chain-1')).toBe('api:user-a:chain-1');
    expect(apiOrchestrationCredentialsRef('user-a')).toBe('api:user-a');
    const idA = deriveOrchestrationId(apiOrchestrationParentRef('user-a', 'chain-1'));
    const idB = deriveOrchestrationId(apiOrchestrationParentRef('user-b', 'chain-1'));
    expect(idA).not.toBe(idB);
  });
});

describe('createOrchestrationCore', () => {
  const now = '2026-06-09T12:00:00.000Z';

  test('seeds graph, releases root, leaves dependent blocked', async () => {
    const createTask = jest.fn().mockResolvedValue({
      statusCode: 201,
      body: JSON.stringify({
        data: { task_id: 'TASKROOT', branch_name: 'bgagent/TASKROOT-add-status' },
      }),
    });

    // After release, later loads should show root released.
    let queryCount = 0;
    const ddb = { send: jest.fn() };
    ddb.send.mockImplementation(async (cmd: { _type?: string }) => {
      if (cmd._type === 'Get') return { Item: undefined };
      if (cmd._type === 'BatchWrite' || cmd._type === 'Put' || cmd._type === 'Update') return {};
      if (cmd._type === 'Query') {
        queryCount += 1;
        const rootStatus = queryCount === 1 ? 'ready' : 'released';
        const rootTask = queryCount === 1 ? undefined : 'TASKROOT';
        const rootBranch = queryCount === 1 ? undefined : 'bgagent/TASKROOT-add-status';
        return {
          Items: [
            {
              orchestration_id: 'orch_x',
              sub_issue_id: '#meta',
              parent_issue_ref: 'api:user-1:chain',
              credentials_ref: 'api:user-1',
              repo: 'acme/app',
              platform_user_id: 'user-1',
              channel_source: 'api',
              child_count: 2,
              created_at: now,
              updated_at: now,
            },
            {
              orchestration_id: 'orch_x',
              sub_issue_id: 'add-status-col',
              parent_issue_ref: 'api:user-1:chain',
              credentials_ref: 'api:user-1',
              repo: 'acme/app',
              depends_on: [],
              child_status: rootStatus,
              ...(rootTask && { child_task_id: rootTask }),
              ...(rootBranch && { child_branch_name: rootBranch }),
              created_at: now,
              updated_at: now,
            },
            {
              orchestration_id: 'orch_x',
              sub_issue_id: 'status-api',
              parent_issue_ref: 'api:user-1:chain',
              credentials_ref: 'api:user-1',
              repo: 'acme/app',
              depends_on: ['add-status-col'],
              child_status: 'blocked',
              created_at: now,
              updated_at: now,
            },
          ],
        };
      }
      return {};
    });

    // Wrap commands so our mock sees _type — real SDK command classes won't
    // have it. Patch DocumentClient.send callers by wrapping the fake ddb with
    // a proxy that tags known command constructors used by the store/release.
    const tagged = {
      send: jest.fn(async (command: unknown) => {
        const ctor = (command as { constructor?: { name?: string } })?.constructor?.name ?? '';
        const map: Record<string, string> = {
          GetCommand: 'Get',
          PutCommand: 'Put',
          QueryCommand: 'Query',
          UpdateCommand: 'Update',
          BatchWriteCommand: 'BatchWrite',
        };
        return ddb.send({ _type: map[ctor] ?? ctor, input: (command as { input?: unknown }).input });
      }),
    };

    const result = await createOrchestrationCore(
      {
        repo: 'acme/app',
        orchestration_key: 'chain',
        nodes: [
          { id: 'add-status-col', task_description: 'Add status column' },
          { id: 'status-api', task_description: 'API using status', depends_on: ['add-status-col'] },
        ],
      },
      { userId: 'user-1' },
      'req-1',
      {
        ddb: tagged as never,
        tableName: 'OrchestrationTable',
        createTaskCore: createTask as never,
        lookupRepo: async () => ({ onboarded: true, config: null }),
        now: () => now,
      },
    );

    expect(result.statusCode).toBe(201);
    const payload = JSON.parse(result.body).data;
    expect(payload.released_root_count).toBe(1);
    expect(payload.already_existed).toBe(false);
    expect(createTask).toHaveBeenCalledTimes(1);
    const statusApi = payload.nodes.find((n: { id: string }) => n.id === 'status-api');
    expect(statusApi.child_status).toBe('blocked');
  });

  test('rejects cyclic graphs before persisting', async () => {
    const send = jest.fn();
    const result = await createOrchestrationCore(
      {
        repo: 'acme/app',
        orchestration_key: 'cycle',
        nodes: [
          { id: 'a', task_description: 'A', depends_on: ['b'] },
          { id: 'b', task_description: 'B', depends_on: ['a'] },
        ],
      },
      { userId: 'user-1' },
      'req-2',
      {
        ddb: { send } as never,
        tableName: 'OrchestrationTable',
        lookupRepo: async () => ({ onboarded: true, config: null }),
        now: () => now,
      },
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toMatch(/cycle/i);
    expect(send).not.toHaveBeenCalled();
  });

  test('rejects when repo is not onboarded', async () => {
    const result = await createOrchestrationCore(
      {
        repo: 'acme/app',
        orchestration_key: 'x',
        nodes: [{ id: 'only', task_description: 'Do thing' }],
      },
      { userId: 'user-1' },
      'req-3',
      {
        tableName: 'OrchestrationTable',
        lookupRepo: async () => ({ onboarded: false, config: null }),
      },
    );
    expect(result.statusCode).toBe(422);
  });
});
