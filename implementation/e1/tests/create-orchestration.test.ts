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

import type { APIGatewayProxyEvent } from 'aws-lambda';

const mockCore = jest.fn();
jest.mock('../../src/handlers/shared/create-orchestration-core', () => ({
  createOrchestrationCore: (...args: unknown[]) => mockCore(...args),
}));

jest.mock('ulid', () => ({ ulid: jest.fn(() => 'REQULID000000000000000000') }));

import { handler } from '../../src/handlers/create-orchestration';

function makeEvent(overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent {
  return {
    body: JSON.stringify({
      repo: 'acme/app',
      orchestration_key: 'demo',
      nodes: [{ id: 'a', task_description: 'Do A' }],
    }),
    headers: {},
    multiValueHeaders: {},
    httpMethod: 'POST',
    isBase64Encoded: false,
    path: '/v1/orchestrations',
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: '/orchestrations',
    requestContext: {
      accountId: '123456789012',
      apiId: 'api-id',
      authorizer: { claims: { sub: 'user-123' } },
      httpMethod: 'POST',
      identity: {
        sourceIp: '1.2.3.4',
        userAgent: 'test/1.0',
        accessKey: null,
        accountId: null,
        apiKey: null,
        apiKeyId: null,
        caller: null,
        clientCert: null,
        cognitoAuthenticationProvider: null,
        cognitoAuthenticationType: null,
        cognitoIdentityId: null,
        cognitoIdentityPoolId: null,
        principalOrgId: null,
        user: null,
        userArn: null,
      },
      path: '/v1/orchestrations',
      protocol: 'HTTPS',
      requestId: 'gw-req-1',
      requestTimeEpoch: 0,
      resourceId: 'res-id',
      resourcePath: '/orchestrations',
      stage: 'v1',
    },
    ...overrides,
  };
}

describe('POST /v1/orchestrations handler', () => {
  beforeEach(() => {
    mockCore.mockReset();
    mockCore.mockResolvedValue({
      statusCode: 201,
      headers: {},
      body: JSON.stringify({ data: { orchestration_id: 'orch_test' } }),
    });
  });

  test('requires authentication', async () => {
    const event = makeEvent({
      requestContext: {
        ...makeEvent().requestContext,
        authorizer: {},
      },
    });
    const result = await handler(event);
    expect(result.statusCode).toBe(401);
    expect(mockCore).not.toHaveBeenCalled();
  });

  test('rejects non-JSON bodies', async () => {
    const result = await handler(makeEvent({ body: '{not-json' }));
    expect(result.statusCode).toBe(400);
    expect(mockCore).not.toHaveBeenCalled();
  });

  test('delegates to createOrchestrationCore with user + idempotency key', async () => {
    const result = await handler(makeEvent({
      headers: { 'Idempotency-Key': 'header-key' },
    }));
    expect(result.statusCode).toBe(201);
    expect(mockCore).toHaveBeenCalledWith(
      expect.objectContaining({ repo: 'acme/app' }),
      { userId: 'user-123', orchestrationKey: 'header-key' },
      'REQULID000000000000000000',
    );
  });
});
