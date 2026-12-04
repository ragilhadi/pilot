import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runId, sessionId } from "@pilotrun/core";
import {
  createSqliteRepositories,
  SqliteDatabase,
  SqliteMigrationRunner,
} from "@pilotrun/persistence-sqlite";
import { afterEach, describe, expect, it } from "vitest";

const cliEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const cleanupDirectories: string[] = [];
const holderProcesses: ReturnType<typeof spawn>[] = [];

afterEach(() => {
  for (const child of holderProcesses.splice(0)) child.kill("SIGKILL");
  for (const directory of cleanupDirectories.splice(0)) {
    rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "pilot-recovery-startup-"));
  cleanupDirectories.push(directory);
  const dataDirectory = path.join(directory, "data");
  await mkdir(dataDirectory, { recursive: true });
  const configPath = path.join(directory, "config.jsonc");
  await writeFile(configPath, '{"schemaVersion":1,"model":{"default":"fake/test"}}\n');
  return { dataDirectory, configPath };
}

/**
 * Seeds a run the way a pending turn would have left it, optionally attributing it to the
 * process that owns it. Ownership tracking is what separates a live turn from a crashed one.
 */
async function seedRunningRun(dataDirectory: string, ownerPid?: number): Promise<void> {
  const database = new SqliteDatabase(path.join(dataDirectory, "sessions.db"));
  new SqliteMigrationRunner(database).migrate();
  const repositories = createSqliteRepositories(database);
  const session = sessionId("seeded-session");
  await repositories.sessions.create({ id: session, createdAt: "2026-01-01T00:00:00.000Z" });
  await repositories.runs.create({
    id: runId("seeded-run"),
    sessionId: session,
    status: "running",
    state: { kind: "executing-tools" },
    ...(ownerPid === undefined ? {} : { ownerPid }),
    startedAt: "2026-01-01T00:00:01.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
  });
  database.close();
}

async function runStatuses(dataDirectory: string): Promise<Record<string, string>> {
  const database = new SqliteDatabase(path.join(dataDirectory, "sessions.db"));
  const rows = database.prepare("SELECT id, status FROM runs ORDER BY id").all() as unknown as {
    id: string;
    status: string;
  }[];
  database.close();
  return Object.fromEntries(rows.map(({ id, status }) => [id, status]));
}

interface CliResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

function runBuiltCli(
  args: readonly string[],
  options: { dataDirectory: string; configPath: string; stdin?: string },
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: {
        ...process.env,
        PILOT_DATA_DIR: options.dataDirectory,
        PILOT_CONFIG: options.configPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ stdout, stderr, exitCode }));
    child.stdin.end(options.stdin ?? "");
  });
}

describe("startup crash recovery across two processes", () => {
  it.skipIf(!existsSync(cliEntry))(
    "keeps a live run running for inspections and interrupts it only once its owner stopped",
    { timeout: 60_000 },
    async () => {
      const { dataDirectory, configPath } = await fixture();
      const options = { dataDirectory, configPath };

      const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000);"], {
        stdio: "ignore",
      });
      holderProcesses.push(holder);
      if (holder.pid === undefined) throw new Error("Holder process failed to start");
      await seedRunningRun(dataDirectory, holder.pid);

      const listing = await runBuiltCli(["sessions", "list", "--json"], options);
      expect(listing.exitCode, listing.stderr).toBe(0);
      expect(await runStatuses(dataDirectory)).toEqual({ "seeded-run": "running" });

      const chat = await runBuiltCli(["chat", "--json"], { ...options, stdin: "hi\n" });
      expect(chat.exitCode, chat.stderr).toBe(0);
      expect(await runStatuses(dataDirectory)).toMatchObject({ "seeded-run": "running" });

      holder.kill("SIGKILL");
      await new Promise((resolve) => holder.once("close", resolve));

      const recovery = await runBuiltCli(["chat", "--json"], { ...options, stdin: "hi\n" });
      expect(recovery.exitCode, recovery.stderr).toBe(0);
      expect(await runStatuses(dataDirectory)).toMatchObject({ "seeded-run": "interrupted" });
    },
  );
});
