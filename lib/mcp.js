import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { encode } from '@toon-format/toon';
import { z } from 'zod';
import * as store from './store.js';

// Every connecting agent receives this. It is what makes agents read before
// working and write after deciding, without the user asking each time.
const INSTRUCTIONS = `Tabula is the user's persistent memory, shared across all of their AI apps and agents.
- At the start of a task, call resume (with the project name if you know it) before asking the user for context they may have already given another agent.
- When the user makes a decision, states a preference, settles architecture, hits a mistake worth avoiding, or leaves work unfinished, call remember right away. Write one dense, self-contained line with no filler.
- When something changes, pass replaces with the old id so there is one current version.
- Mark finished tasks with update_task. Use recall for anything the resume brief did not include.
- Never store secrets, API keys, passwords or private keys.
Results are in TOON, a compact table format: a header line names the fields, each following line is one row.`;

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : encode(value) }] });
const kind = z.enum(store.KINDS);

export function buildServer(uid, source) {
  const s = new McpServer({ name: 'tabula', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  s.registerTool('resume', {
    title: 'Resume where the user left off',
    description: 'Get the current state of a project: architecture, decisions, mistakes to avoid, open tasks, plus what is known about the user. Call with no project to list projects. Call this first.',
    inputSchema: { project: z.string().max(80).optional().describe('Project name. Omit to list projects.') },
    annotations: { readOnlyHint: true },
  }, async (a) => text(await store.resume(uid, a)));

  s.registerTool('remember', {
    title: 'Save a memory',
    description: 'Save one fact to the shared memory. kind: preference or fact (about the user, usually no project), decision, architecture, mistake, task (project state). One dense line.',
    inputSchema: {
      content: z.string().min(3).max(600).describe('One self-contained line. Include the reason for decisions.'),
      kind,
      project: z.string().max(80).optional().describe('Project name. Omit for things true of the user everywhere.'),
      replaces: z.number().int().optional().describe('Id of the memory this one updates.'),
    },
  }, async (a) => {
    const r = await store.remember(uid, { ...a, source });
    if (r.error) return text(r.error);
    return text(r.duplicate ? `Already stored as ${r.id}.` : `Saved as ${r.id}.`);
  });

  s.registerTool('recall', {
    title: 'Search memory',
    description: 'Search stored memories by keywords. Use when the resume brief lacks something.',
    inputSchema: {
      query: z.string().min(2).max(200),
      project: z.string().max(80).optional(),
      kind: kind.optional(),
      limit: z.number().int().min(1).max(20).optional(),
    },
    annotations: { readOnlyHint: true },
  }, async (a) => {
    const rows = await store.recall(uid, a);
    return text(rows.length ? { results: rows } : 'No matching memories.');
  });

  s.registerTool('update_task', {
    title: 'Mark a task done or reopen it',
    description: 'Set a task memory to done, or back to open.',
    inputSchema: { id: z.number().int(), status: z.enum(['done', 'open']) },
  }, async ({ id, status }) => text((await store.setTask(uid, id, status === 'done')) ? `Task ${id} is ${status}.` : `No task with id ${id}.`));

  s.registerTool('forget', {
    title: 'Delete a memory',
    description: 'Permanently delete one memory by id. Only when the user asks.',
    inputSchema: { id: z.number().int() },
    annotations: { destructiveHint: true },
  }, async ({ id }) => text((await store.forget(uid, id)) ? `Deleted ${id}.` : `No memory with id ${id}.`));

  return s;
}
