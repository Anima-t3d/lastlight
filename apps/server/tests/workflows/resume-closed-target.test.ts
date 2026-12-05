/**
 * A run resumed after a restart must not act on a PR or issue that closed while
 * the harness was down. 2026-12-05: the state disk went read-only, a pr-fix run
 * could not record its failure and stayed "running"; after the repair the
 * restart resumed it 20 minutes after its PR had merged, and it recreated the
 * deleted branch and pushed a fix to it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

vi.mock("#src/engine/agent-executor.js", () => ({
  executeAgent: vi.fn(),
  executeCommand: vi.fn(),
}));

vi.mock("#src/admin/docker.js", () => ({
  listRunningContainers: vi.fn(async () => []),
}));

import { executeAgent } from "#src/engine/agent-executor.js";
import type { StateDb } from "#src/state/db.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import { makeTestDb } from "../helpers/state-db.js";
import { configureWorkflowAssets, clearWorkflowCache } from "#src/workflows/loader.js";
import { resumeSimpleRun, type ResumeOptions } from "#src/workflows/resume.js";
import type { ExecutorConfig } from "#src/engine/github/profiles.js";

const mockExecuteAgent = vi.mocked(executeAgent);

const YAML = `
kind: agent
name: pr-fix
phases:
  - name: diagnose
    label: Diagnose
    prompt: prompts/diagnose.md
`;

function config(): ExecutorConfig {
  return {
    model: "anthropic/operator-default",
    stateDir: "/tmp",
    sandboxDir: "/tmp/sandboxes",
    sessionsDir: "/tmp/sessions",
    sandbox: "none",
    buildAssets: "repo",
  };
}

function githubWith(state: string | Error): GitHubClient {
  return {
    getIssue: vi.fn(async () => {
      if (state instanceof Error) throw state;
      return { title: "feat: read aloud", body: "", labels: [], state };
    }),
  } as unknown as GitHubClient;
}

describe("resumeSimpleRun — a target that closed while the harness was down", () => {
  let db: StateDb;

  beforeEach(async () => {
    const builtIn = mkdtempSync(join(tmpdir(), "lastlight-resume-closed-"));
    mkdirSync(join(builtIn, "workflows", "prompts"), { recursive: true });
    writeFileSync(join(builtIn, "workflows", "pr-fix.yaml"), YAML);
    writeFileSync(join(builtIn, "workflows", "prompts", "diagnose.md"), "diagnose");
    configureWorkflowAssets({ builtInRoot: builtIn });
    clearWorkflowCache();
    db = await makeTestDb();
    mockExecuteAgent.mockResolvedValue({ success: true, output: "done", error: undefined, turns: 1, durationMs: 1 });
  });

  afterEach(() => {
    configureWorkflowAssets();
    clearWorkflowCache();
    vi.clearAllMocks();
  });

  const opts = (github: GitHubClient): ResumeOptions => ({
    db,
    github,
    config: config(),
    models: { default: "anthropic/operator-default" },
    variants: {},
    approvalConfig: {},
  });

  async function orphan(id: string): Promise<void> {
    await db.runs.createRun({
      id,
      workflowName: "pr-fix",
      triggerId: "acme/widgets#97",
      owner: "acme",
      repo: "widgets",
      issueNumber: 97,
      currentPhase: "diagnose",
      status: "running",
      context: { kind: "agent", taskId: "widgets-97-fix", branch: "feature", issueDir: ".lastlight/pr-97" },
      startedAt: new Date().toISOString(),
    });
  }

  it("cancels the run instead of resuming it when the PR or issue is closed", async () => {
    await orphan("run-closed");

    await resumeSimpleRun((await db.runs.getRun("run-closed"))!, opts(githubWith("closed")));

    expect(mockExecuteAgent).not.toHaveBeenCalled();
    const run = await db.runs.getRun("run-closed");
    expect(run?.status).toBe("cancelled");
    expect((run?.context as { error?: string } | undefined)?.error).toMatch(/#97 was closed/);
  });

  it("resumes as before when the target is still open", async () => {
    await orphan("run-open");

    await resumeSimpleRun((await db.runs.getRun("run-open"))!, opts(githubWith("open")));

    expect(mockExecuteAgent).toHaveBeenCalledOnce();
    expect((await db.runs.getRun("run-open"))?.status).toBe("succeeded");
  });

  it("resumes when the target's state cannot be read (GitHub error)", async () => {
    await orphan("run-unknown");

    await resumeSimpleRun((await db.runs.getRun("run-unknown"))!, opts(githubWith(new Error("502"))));

    expect(mockExecuteAgent).toHaveBeenCalledOnce();
  });
});
