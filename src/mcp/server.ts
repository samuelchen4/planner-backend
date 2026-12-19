// The MCP server (Claude, ChatGPT, …): a thin wrapper over /v1. Each tool is one API call made
// in-process with the caller's own token, so tools can't do anything the API doesn't allow, and
// a capability the tools lack belongs in /v1 first. See planner-app/notes/agent-access-plan.md.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { v1Routes } from '../routes/v1';
import {
  createTaskSchema,
  daysQuerySchema,
  scopeSchema,
  searchQuerySchema,
  updateTaskSchema,
} from '../planner/schemas';

const INSTRUCTIONS = `Planner is the user's day planner: tasks (timed or all-day), lists with items, repeating tasks, and read-only events from their Google/Outlook calendars.
- Dates are local days (YYYY-MM-DD) and times are local 24-hour HH:MM, in the user's time zone. get_day with no date returns today, including today's date.
- Find a task's id with get_day or search_tasks before changing it.
- A repeating task's days each have their own id. When changing or deleting one, ask the user whether they mean just that day or every day (scope this_day / all_days) unless they said.
- Priority: 0 none, 1 low (!), 2 medium (!!), 3 high (!!!).`;

/** Calls a /v1 endpoint as the caller; the response body becomes the tool result. */
type Api = (method: string, path: string, body?: unknown) => Promise<CallToolResult>;

function apiFor(token: string): Api {
  return async (method, path, body) => {
    const res = await v1Routes.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text;
      try {
        message = (JSON.parse(text) as { error?: string }).error ?? text;
      } catch {
        // Not JSON: use as is.
      }
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
    return { content: [{ type: 'text', text }] };
  };
}

const query = (params: Record<string, string | boolean | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
};

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

const id = z.string().describe('The task id (from get_day, search_tasks or get_task).');

/** A server for one request, acting as the holder of `token`. */
export function createMcpServer(token: string): McpServer {
  const api = apiFor(token);
  const server = new McpServer(
    { name: 'planner', title: 'Planner', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    'get_day',
    {
      title: 'Get a day',
      description:
        "What's on a day: scheduled tasks (by time), all-day tasks, and calendar events. Defaults to today.",
      inputSchema: {
        date: z
          .string()
          .optional()
          .describe('YYYY-MM-DD, or "today" / "tomorrow". Omitted: today.'),
      },
      annotations: READ,
    },
    ({ date }) => api('GET', `/days/${encodeURIComponent(date ?? 'today')}`),
  );

  server.registerTool(
    'get_days',
    {
      title: 'Get several days',
      description: 'Each day from `from` to `to` (up to a month): tasks and calendar events.',
      inputSchema: daysQuerySchema.shape,
      annotations: READ,
    },
    (args) => api('GET', `/days${query(args)}`),
  );

  server.registerTool(
    'search_tasks',
    {
      title: 'Search tasks',
      description:
        'Find tasks by words in their title (from a week ago to two months ahead by default; undated tasks and list items always).',
      inputSchema: searchQuerySchema.shape,
      annotations: READ,
    },
    (args) => api('GET', `/tasks${query(args)}`),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get a task',
      description: 'One task with its details, repeat rule and (for lists) its items.',
      inputSchema: { id },
      annotations: READ,
    },
    ({ id }) => api('GET', `/tasks/${encodeURIComponent(id)}`),
  );

  server.registerTool(
    'list_lists',
    {
      title: 'List lists',
      description: "The user's lists (e.g. groceries, packing), with how many items each has.",
      inputSchema: {},
      annotations: READ,
    },
    () => api('GET', '/lists'),
  );

  server.registerTool(
    'create_task',
    {
      title: 'Create a task',
      description:
        'Add a task: all-day (no start_time) or timed, optionally repeating; or an item of a list (list_id).',
      inputSchema: createTaskSchema.shape,
      annotations: WRITE,
    },
    (args) => api('POST', '/tasks', args),
  );

  server.registerTool(
    'add_list_item',
    {
      title: 'Add a list item',
      description: 'Add an item to a list (or a subtask to a task, which makes it a list).',
      inputSchema: {
        list_id: z.string().describe('The list (or task) id.'),
        title: z.string().min(1).describe('The item.'),
      },
      annotations: WRITE,
    },
    ({ list_id, title }) => api('POST', '/tasks', { list_id, title }),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update a task',
      description:
        'Change a task: title, notes, priority, done, date, time, all-day, or how it repeats. Only the fields given change.',
      inputSchema: { id, scope: scopeSchema, ...updateTaskSchema.shape },
      annotations: { ...WRITE, idempotentHint: true },
    },
    ({ id, scope, ...changes }) =>
      api('PATCH', `/tasks/${encodeURIComponent(id)}${query({ scope })}`, changes),
  );

  server.registerTool(
    'complete_task',
    {
      title: 'Check off a task',
      description: 'Mark a task (one day of a repeating one) done, or not done.',
      inputSchema: { id, done: z.boolean().default(true) },
      annotations: { ...WRITE, idempotentHint: true },
    },
    ({ id, done }) => api('PATCH', `/tasks/${encodeURIComponent(id)}`, { done }),
  );

  server.registerTool(
    'delete_task',
    {
      title: 'Delete a task',
      description:
        "Delete a task (and a list's items). A repeating task: just that day, or all days with scope all_days.",
      inputSchema: { id, scope: scopeSchema },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ id, scope }) => api('DELETE', `/tasks/${encodeURIComponent(id)}${query({ scope })}`),
  );

  return server;
}
