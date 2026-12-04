// Minimal MCP client over stdio (JSON-RPC 2.0, newline-delimited). Enough to drive `maestro mcp`:
// initialize → notifications/initialized → tools/call. No SDK dependency on purpose.

import { type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start, stopGracefully } from '../util/exec.js';

export type McpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: string; [k: string]: unknown };

export type McpToolResult = { content: McpContent[]; isError?: boolean };

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class McpStdioClient {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buffer = '';
  readonly stderrLines: string[] = [];

  constructor(
    private readonly cmd: string,
    private readonly args: string[],
    private readonly opts: { env?: NodeJS.ProcessEnv; name?: string; callTimeoutMs?: number } = {},
  ) {}

  async open(): Promise<void> {
    if (this.child) return;
    // One start at a time per host: `maestro mcp` binds the first free local port from 10000 when it starts, and two
    // starting together picked the same one — the second died with BindException ("maestro exited (1)" on 6-slot
    // servers, 2026-10-28). The lock is held until the server answers initialize (a stale one is taken after 90 s).
    const lock = path.join(os.homedir(), '.qa-runner', `${path.basename(this.cmd)}-start.lock`);
    for (let i = 0; i < 240; i++) {
      try {
        mkdirSync(path.dirname(lock), { recursive: true });
        mkdirSync(lock);
        break;
      } catch {
        try {
          if (Date.now() - statSync(lock).mtimeMs > 90_000) {
            rmSync(lock, { recursive: true, force: true });
            continue;
          }
        } catch {
          /* gone */
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    try {
      await this.startAndInit();
    } finally {
      setTimeout(() => {
        try {
          rmSync(lock, { recursive: true, force: true });
        } catch {
          /* gone */
        }
      }, 1000);
    }
  }

  private async startAndInit(): Promise<void> {
    const child = start(this.cmd, this.args, { env: this.opts.env });
    this.child = child;
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => this.onData(chunk));
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => {
      for (const l of chunk.split('\n'))
        if (l.trim()) {
          this.stderrLines.push(l);
          if (this.stderrLines.length > 500) this.stderrLines.shift();
        }
    });
    child.on('exit', (code, signal) => {
      // (its last stderr lines with it: "maestro exited (1)" alone said nothing about why, 2026-10-28)
      const tail = this.stderrLines
        .slice(-3)
        .map((l) => l.trim().slice(0, 160))
        .join(' / ');
      const err = new Error(`${this.cmd} exited (${code ?? signal})${tail ? `: ${tail}` : ''}`);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      this.child = null;
    });
    await this.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: this.opts.name ?? 'qa-mobile', version: '0.1.0' },
      },
      120_000,
    );
    this.notify('notifications/initialized', {});
  }

  async listTools(): Promise<Array<{ name: string; description?: string }>> {
    const r = (await this.request('tools/list', {})) as {
      tools: Array<{ name: string; description?: string }>;
    };
    return r.tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<McpToolResult> {
    return (await this.request(
      'tools/call',
      { name, arguments: args },
      timeoutMs,
    )) as McpToolResult;
  }

  async close(): Promise<void> {
    if (!this.child) return;
    const c = this.child;
    this.child = null;
    await stopGracefully(c);
  }

  get alive(): boolean {
    return this.child !== null;
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs = this.opts.callTimeoutMs ?? 120_000,
  ): Promise<unknown> {
    const child = this.child;
    if (!child || !child.stdin) return Promise.reject(new Error('mcp client not open'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mcp ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  private notify(method: string, params: unknown): void {
    this.child?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: number; result?: unknown; error?: { code: number; message: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        this.stderrLines.push(`[non-json stdout] ${line.slice(0, 200)}`);
        continue;
      }
      if (typeof msg.id !== 'number') continue; // notification / request from server: ignored
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`mcp error ${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result);
    }
  }
}

export function textOf(r: McpToolResult): string {
  return r.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
}
