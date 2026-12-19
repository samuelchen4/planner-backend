import { beforeAll, describe, expect, it } from 'vitest';

import { app } from '../src/app';
import { createUser, type TestUser } from './helpers';

let alice: TestUser;

beforeAll(async () => {
  alice = await createUser();
  // Alice's zone, as the apps would save it.
  await app.request('/v1/me', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${alice.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ time_zone: 'America/Denver' }),
  });
});

let nextId = 1;
async function rpc(token: string | null, method: string, params: unknown = {}) {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  return { res, body: res.status === 200 ? ((await res.json()) as Record<string, any>) : null }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const callTool = async (name: string, args: Record<string, unknown> = {}) => {
  const { body } = await rpc(alice.token, 'tools/call', { name, arguments: args });
  const result = body!.result as { isError?: boolean; content: { text: string }[] };
  const text = result.content[0]!.text;
  // Errors are the API's reason as plain text; results are its JSON.
  return { isError: !!result.isError, data: result.isError ? text : JSON.parse(text) };
};

describe('discovery', () => {
  it('asks unauthenticated clients to sign in, pointing at the resource metadata', async () => {
    const { res } = await rpc(null, 'initialize');
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toMatch(
      /^Bearer resource_metadata="http:\/\/localhost\/\.well-known\/oauth-protected-resource\/mcp"/,
    );
    expect((await rpc('garbage', 'initialize')).res.status).toBe(401);
  });

  it('names Supabase as the authorization server', async () => {
    const res = await app.request('/.well-known/oauth-protected-resource/mcp');
    expect(await res.json()).toMatchObject({
      resource: 'http://localhost/mcp',
      authorization_servers: [`${process.env.SUPABASE_URL}/auth/v1`],
    });
  });
});

describe('tools', () => {
  it('initializes and lists the tools, reads marked read-only', async () => {
    const init = await rpc(alice.token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect(init.body!.result.serverInfo.name).toBe('planner');
    const { body } = await rpc(alice.token, 'tools/list');
    const tools = body!.result.tools as { name: string; annotations?: Record<string, boolean> }[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      'add_list_item',
      'complete_task',
      'create_task',
      'delete_task',
      'get_day',
      'get_days',
      'get_task',
      'list_lists',
      'search_tasks',
      'update_task',
    ]);
    expect(tools.find((t) => t.name === 'get_day')!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'delete_task')!.annotations?.destructiveHint).toBe(true);
  });

  it('creates, reads, completes and deletes through the API', async () => {
    const created = await callTool('create_task', {
      title: 'Pick up dry cleaning',
      date: '2027-04-02',
      start_time: '17:30',
      priority: 1,
    });
    expect(created.isError).toBe(false);
    expect(created.data).toMatchObject({
      date: '2027-04-02',
      start_time: '17:30',
      end_time: '18:00',
    });

    const day = await callTool('get_day', { date: '2027-04-02' });
    expect(day.data.scheduled.map((t: { title: string }) => t.title)).toEqual([
      'Pick up dry cleaning',
    ]);

    expect((await callTool('complete_task', { id: created.data.id })).data.done).toBe(true);
    expect((await callTool('delete_task', { id: created.data.id })).isError).toBe(false);
    expect((await callTool('get_task', { id: created.data.id })).isError).toBe(true);
  });

  it('reports the API’s reason when a call is refused', async () => {
    const res = await callTool('update_task', { id: crypto.randomUUID(), title: 'x' });
    expect(res.isError).toBe(true);
    expect(res.data).toBe('No such task');
  });

  it('defaults get_day to today', async () => {
    const res = await callTool('get_day');
    expect(res.data.time_zone).toBe('America/Denver');
  });
});
