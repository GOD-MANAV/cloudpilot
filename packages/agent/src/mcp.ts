import type { ChildProcess } from "node:child_process";
import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ActivityLog } from "./activity.js";
import { SandboxFs, spawnAs, type Sandbox } from "./sandbox.js";

export interface McpDeps {
  /** Unprivileged user that AI commands and file access run as. */
  sandbox: Sandbox;
  fqdn: string;
  onActivity: () => void;
  /** Keep the machine on while a command runs; returns the release. */
  hold?: () => () => void;
  /** Live activity feed shown in the app (optional in tests). */
  activity?: ActivityLog;
  actor?: { id: string; label: string };
  /**
   * Power controls, given only to links with the "Start/stop" (machine) permission.
   * Starting can't happen here (a stopped machine has no MCP), so the instructions
   * tell the AI how to start it through the control plane with the same link.
   */
  machine?: {
    keepOn(hours: number | "forever"): void;
    stop(): Promise<string>;
    controlUrl: string;
  };
}

const MAX_OUTPUT = 100_000;

/** Run a shell command with a timeout; output is truncated for the model. */
export function runCommand(
  sandbox: Sandbox,
  cmd: string,
  cwd: string,
  timeoutSec: number,
  hooks: { onSpawn?: (p: ChildProcess) => void; onData?: (s: string) => void } = {},
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((res) => {
    // `timeout` signals the whole process group, also when it is itself told to stop.
    const p = spawnAs(
      sandbox,
      ["timeout", "-k", "5", String(timeoutSec), "bash", "-lc", 'cd -- "$1" || exit 1; eval "$2"', "_", cwd, cmd],
      { TERM: "dumb", CI: "1" },
    );
    hooks.onSpawn?.(p);
    let out = "";
    let timedOut = false;
    const add = (d: Buffer) => {
      const s = d.toString();
      hooks.onData?.(s);
      if (out.length < MAX_OUTPUT * 2) out += s;
    };
    p.stdout.on("data", add);
    p.stderr.on("data", add);
    const t = setTimeout(() => {
      timedOut = true;
      p.kill("SIGTERM");
    }, (timeoutSec + 10) * 1000);
    p.stdin.end();
    p.on("error", (e) => add(Buffer.from(String(e))));
    p.on("close", (code) => {
      if (code === 124) timedOut = true;
      clearTimeout(t);
      const trimmed = out.length > MAX_OUTPUT ? `${out.slice(0, MAX_OUTPUT / 2)}\n…[truncated]…\n${out.slice(-MAX_OUTPUT / 2)}` : out;
      res({ code, output: trimmed, timedOut });
    });
  });
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/**
 * MCP server exposing this machine to AI agents (Claude Code, claude.ai custom
 * connectors, other MCP clients). Stateless: one server per HTTP request.
 */
export function buildMcpServer(deps: McpDeps): McpServer {
  const fs = new SandboxFs(deps.sandbox);
  const abs = (p: string) => fs.resolve(p);
  const home = deps.sandbox.home;
  const actor = deps.actor ?? { id: "owner", label: "Owner" };
  /** Log a tool call to the live feed; refuse while AI access is paused. */
  async function logged<R>(tool: string, summary: string, fn: (id: string | null) => Promise<R>, done?: (r: R) => { ok: boolean; code?: number | null; output?: string }): Promise<R> {
    const log = deps.activity;
    if (log?.paused) {
      const id = log.start(actor, tool, summary);
      log.end(id, "blocked");
      throw new Error("AI access is paused by the machine's owner. Try again later.");
    }
    const id = log ? log.start(actor, tool, summary) : null;
    try {
      const r = await fn(id);
      const d = done?.(r) ?? { ok: true };
      if (id && log) log.end(id, d.ok ? "ok" : "error", d.code ?? null, d.output);
      return r;
    } catch (e) {
      if (id && log) log.end(id, "error", null, (e as Error).message);
      throw e;
    }
  }
  const server = new McpServer(
    { name: "cloudpilot", version: "0.1.0" },
    {
      instructions:
        `You are connected to a CloudPilot Linux machine (${deps.fqdn}, Ubuntu 24.04, Node 22, Python 3, git). ` +
        `Use run_command for builds/tests (it runs in bash -lc). Home is ${home}; you run as an unprivileged user without sudo. ` +
        "The machine auto-stops when idle; long jobs keep it awake." +
        (deps.machine
          ? ` This link may control power: use machine_keep_on before long jobs and machine_stop when done. ` +
            `To start a stopped machine, call the control plane with this same link: ` +
            `POST ${deps.machine.controlUrl}/vm/start with header "Authorization: Bearer <this link's token>" and JSON body {}, then wait about a minute.`
          : ""),
    },
  );

  if (deps.machine) {
    const m = deps.machine;
    server.registerTool(
      "machine_keep_on",
      {
        description: "Keep the cloud machine on even when it looks idle, for a number of hours (1-24), or 0 to cancel.",
        inputSchema: { hours: z.number().min(0).max(24) },
      },
      async ({ hours }) =>
        logged("machine_keep_on", `keep on ${hours} h`, async () => {
          m.keepOn(hours);
          return text(hours > 0 ? `The machine stays on for ${hours} h.` : "Keep-on cancelled; it stops itself when idle.");
        }),
    );
    server.registerTool(
      "machine_stop",
      { description: "Stop (deallocate) the cloud machine now. Running commands end and this connection closes.", inputSchema: {} },
      async () => logged("machine_stop", "stop the machine", async () => text(await m.stop())),
    );
  }

  server.registerTool(
    "run_command",
    {
      description: "Run a shell command on the cloud machine and return combined stdout/stderr and exit code.",
      inputSchema: {
        command: z.string().describe("Bash command line"),
        cwd: z.string().optional().describe("Working directory (default: home)"),
        timeout_seconds: z.number().int().min(1).max(3600).default(300),
      },
    },
    async ({ command, cwd, timeout_seconds }) => {
      // A quiet build must not look idle. Released at the command's own time limit even if a
      // background process it left behind keeps its output open (the call itself then never ends).
      const release = deps.hold?.() ?? (() => undefined);
      const limit = setTimeout(release, (timeout_seconds + 15) * 1000).unref();
      const r = await logged(
        "run_command",
        command,
        (id) =>
          runCommand(deps.sandbox, command, abs(cwd ?? home), timeout_seconds, {
            onSpawn: (p) => {
              if (id) deps.activity?.attach(id, p);
            },
            onData: (chunk) => {
              if (id) deps.activity?.output(id, chunk);
            },
          }),
        (res) => ({ ok: res.code === 0, code: res.code }),
      ).finally(() => {
        clearTimeout(limit);
        release();
      });
      return text(`exit=${r.code}${r.timedOut ? " (timed out)" : ""}\n${r.output}`);
    },
  );

  server.registerTool(
    "read_file",
    {
      description: "Read a UTF-8 text file from the cloud machine.",
      inputSchema: { path: z.string(), max_bytes: z.number().int().max(2_000_000).default(200_000) },
    },
    async ({ path, max_bytes }) => {
      deps.onActivity();
      const buf = await logged("read_file", path, () => fs.read(abs(path), max_bytes));
      return text(buf.subarray(0, max_bytes).toString("utf8") + (buf.length > max_bytes ? "\n…[truncated]" : ""));
    },
  );

  server.registerTool(
    "write_file",
    {
      description: "Create or overwrite a text file on the cloud machine (parent folders are created).",
      inputSchema: { path: z.string(), content: z.string() },
    },
    async ({ path, content }) => {
      deps.onActivity();
      const p = abs(path);
      await logged("write_file", `${p} (${Buffer.byteLength(content)} bytes)`, () => fs.write(p, Buffer.from(content)));
      return text(`wrote ${Buffer.byteLength(content)} bytes to ${p}`);
    },
  );

  server.registerTool(
    "list_directory",
    {
      description: "List a directory on the cloud machine.",
      inputSchema: { path: z.string().default(".") },
    },
    async ({ path }) => {
      deps.onActivity();
      const p = abs(path);
      const entries = await logged("list_directory", p, () => fs.list(p));
      const lines = entries.slice(0, 500).map((e) => `${e.dir ? "d" : "-"} ${String(e.size).padStart(10)}  ${e.name}`);
      return text(lines.join("\n") || "(empty)");
    },
  );

  server.registerTool(
    "machine_info",
    { description: "CPU, memory, load and uptime of the cloud machine.", inputSchema: {} },
    async () =>
      text(
        JSON.stringify(
          {
            host: deps.fqdn,
            cpus: cpus().length,
            load1: loadavg()[0],
            memFreeMb: Math.round(freemem() / 1e6),
            memTotalMb: Math.round(totalmem() / 1e6),
            uptimeMin: Math.round(uptime() / 60),
          },
          null,
          2,
        ),
      ),
  );

  return server;
}
