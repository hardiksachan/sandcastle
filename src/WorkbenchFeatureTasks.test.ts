import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  claimFeatureTask,
  claimNextFeatureTask,
  completeFeatureTask,
  getWorkbenchFeatureEnv,
  getWorkbenchBacklogSandboxOptions,
  listEligibleFeatureTasks,
  listWorkbenchRunLogs,
  parseFeatureTask,
  readWorkbenchRunLog,
  requeueFeatureTask,
  runWorkbenchFeatureTasksCli,
  selectEligibleFeatureTasks,
  withClaimedFeatureTask,
  viewFeatureTask,
} from "./WorkbenchFeatureTasks.js";
import { SANDBOX_REPO_DIR } from "./SandboxFactory.js";

const makeFeatureDir = async () => {
  const featureDir = await mkdtemp(join(tmpdir(), "workbench-feature-"));
  await mkdir(join(featureDir, "tasks"));
  return featureDir;
};

const writeTask = async (
  featureDir: string,
  id: number,
  status: string,
  repo = "sandcastle",
  blockedBy = "[]",
) =>
  writeFile(
    join(featureDir, "tasks", `${id}.md`),
    `---
id: ${id}
title: task ${id}
status: ${status}
repo: ${repo}
blocked_by: ${blockedBy}
afk: true
---
Task ${id}.
`,
  );

describe("WorkbenchFeatureTasks", () => {
  it("parses Feature Task markdown frontmatter and body", () => {
    const task = parseFeatureTask(
      `---
id: 3
title: add backlog reader
status: ready
repo: sandcastle
parent_lld: docs/lld/workbench-implementation-slices.md
blocked_by: [1, 2]
afk: true
---

## What to build

Ship it.
`,
      "/feature/tasks/3.md",
    );

    expect(task.id).toBe(3);
    expect(task.blockedBy).toEqual([1, 2]);
    expect(task.afk).toBe(true);
    expect(task.body).toContain("Ship it.");
  });

  it("filters eligible Feature Tasks by repo, status, blockers, and afk", () => {
    const eligible = selectEligibleFeatureTasks(
      [
        {
          id: 1,
          title: "done dependency",
          status: "done",
          repo: "sandcastle",
          blockedBy: [],
          afk: true,
          body: "",
          filePath: "/feature/tasks/1.md",
        },
        {
          id: 4,
          title: "ready and unblocked",
          status: "ready",
          repo: "sandcastle",
          blockedBy: [1],
          afk: true,
          body: "",
          filePath: "/feature/tasks/4.md",
        },
        {
          id: 2,
          title: "wrong repo",
          status: "ready",
          repo: "t3code",
          blockedBy: [],
          afk: true,
          body: "",
          filePath: "/feature/tasks/2.md",
        },
        {
          id: 3,
          title: "blocked",
          status: "ready",
          repo: "sandcastle",
          blockedBy: [99],
          afk: true,
          body: "",
          filePath: "/feature/tasks/3.md",
        },
        {
          id: 5,
          title: "hitl",
          status: "ready",
          repo: "sandcastle",
          blockedBy: [],
          afk: false,
          body: "",
          filePath: "/feature/tasks/5.md",
        },
      ],
      "sandcastle",
    );

    expect(eligible.map((task) => task.id)).toEqual([4]);
  });

  it("lists and views eligible Feature Tasks from a feature directory", async () => {
    const featureDir = await makeFeatureDir();
    await writeFile(
      join(featureDir, "tasks", "1.md"),
      `---
id: 1
title: finished dependency
status: done
repo: sandcastle
blocked_by: []
afk: true
---
Done.
`,
    );
    await writeFile(
      join(featureDir, "tasks", "3.md"),
      `---
id: 3
title: active work
status: ready
repo: sandcastle
blocked_by: [1]
afk: true
---
Feature task body.
`,
    );
    await writeFile(
      join(featureDir, "tasks", "4.md"),
      `---
id: 4
title: other repo
status: ready
repo: t3code
blocked_by: []
afk: true
---
Ignore me.
`,
    );

    const listed = listEligibleFeatureTasks(featureDir, "sandcastle");
    expect(listed.map((task) => task.id)).toEqual([3]);
    expect(viewFeatureTask(featureDir, 3)).toContain("Feature task body.");
  });

  it("claims the next eligible Feature Task and marks it in_progress", async () => {
    const featureDir = await makeFeatureDir();
    await writeTask(featureDir, 1, "done");
    await writeTask(featureDir, 2, "ready", "sandcastle", "[1]");

    const claimed = claimNextFeatureTask(featureDir, "sandcastle");

    expect(claimed?.id).toBe(2);
    expect(claimed?.status).toBe("in_progress");
    expect(viewFeatureTask(featureDir, 2)).toContain("status: in_progress");
  });

  it("claims a specific eligible Feature Task by id", async () => {
    const featureDir = await makeFeatureDir();
    await writeTask(featureDir, 1, "done");
    await writeTask(featureDir, 2, "ready", "sandcastle", "[1]");

    const claimed = claimFeatureTask(featureDir, "sandcastle", 2);

    expect(claimed?.id).toBe(2);
    expect(claimed?.status).toBe("in_progress");
  });

  it("completes and requeues claimed Feature Tasks", async () => {
    const featureDir = await makeFeatureDir();
    await writeTask(featureDir, 4, "in_progress");

    const done = completeFeatureTask(featureDir, 4);
    expect(done.status).toBe("done");
    expect(viewFeatureTask(featureDir, 4)).toContain("status: done");

    await writeTask(featureDir, 5, "in_progress");
    const requeued = requeueFeatureTask(featureDir, 5);
    expect(requeued.status).toBe("ready");
    expect(viewFeatureTask(featureDir, 5)).toContain("status: ready");
  });

  it("resolves workbench env from .sandcastle/.env and cwd", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "workbench-env-"));
    await mkdir(join(repoDir, ".sandcastle"));
    await writeFile(
      join(repoDir, ".sandcastle", ".env"),
      "FEATURE_DIR=/Users/example/work/features/workbench-init\nREPO_NAME=sandcastle\n",
    );

    expect(getWorkbenchFeatureEnv({ cwd: repoDir })).toEqual({
      featureDir: "/Users/example/work/features/workbench-init",
      repoName: "sandcastle",
      worktreeDir: repoDir,
    });
  });

  it("builds sandbox options from .sandcastle/.env using absolute feature paths", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "workbench-repo-"));
    await mkdir(join(repoDir, ".sandcastle"));
    await writeFile(
      join(repoDir, ".sandcastle", ".env"),
      "FEATURE_DIR=/Users/example/work/features/workbench-init\nREPO_NAME=sandcastle\n",
    );

    const options = getWorkbenchBacklogSandboxOptions({ cwd: repoDir });

    expect(options.mounts).toEqual([
      {
        hostPath: "/Users/example/work/features/workbench-init",
        sandboxPath: "/home/agent/feature",
        readonly: true,
      },
    ]);
    expect(options.env).toEqual({
      FEATURE_DIR: "/home/agent/feature",
      WORKTREE_DIR: SANDBOX_REPO_DIR,
      REPO_NAME: "sandcastle",
    });
  });

  it("rejects relative FEATURE_DIR values", () => {
    expect(() =>
      getWorkbenchBacklogSandboxOptions({
        cwd: "/repo",
        env: { FEATURE_DIR: "./feature", REPO_NAME: "sandcastle" },
      }),
    ).toThrow(/absolute path/);
  });

  it("runs the workbench helper cli for list and view", async () => {
    const featureDir = await makeFeatureDir();
    await writeFile(
      join(featureDir, "tasks", "1.md"),
      `---
id: 1
title: first task
status: ready
repo: sandcastle
blocked_by: []
afk: true
---
Task body.
`,
    );

    let stdout = "";
    let stderr = "";
    const env = {
      FEATURE_DIR: featureDir,
      WORKTREE_DIR: "/home/agent/workspace",
      REPO_NAME: "sandcastle",
    };

    const listCode = await runWorkbenchFeatureTasksCli(["list"], {
      cwd: "/home/agent/workspace",
      env,
      stdout: { write: (chunk) => ((stdout += String(chunk)), true) },
      stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
    });

    expect(listCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain('"id": "1"');

    stdout = "";
    const viewCode = await runWorkbenchFeatureTasksCli(["view", "1"], {
      cwd: "/home/agent/workspace",
      env,
      stdout: { write: (chunk) => ((stdout += String(chunk)), true) },
      stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
    });

    expect(viewCode).toBe(0);
    expect(stdout).toContain("Task body.");
  });

  it("runs the workbench helper cli for claim, complete, cancel, and logs", async () => {
    const featureDir = await makeFeatureDir();
    const worktreeDir = await mkdtemp(join(tmpdir(), "workbench-worktree-"));
    await mkdir(join(worktreeDir, ".sandcastle", "logs"), { recursive: true });
    await writeFile(
      join(worktreeDir, ".sandcastle", "logs", "main.log"),
      "run history",
    );
    await writeTask(featureDir, 1, "ready");

    let stdout = "";
    let stderr = "";
    const env = {
      FEATURE_DIR: featureDir,
      WORKTREE_DIR: worktreeDir,
      REPO_NAME: "sandcastle",
    };

    const claimCode = await runWorkbenchFeatureTasksCli(["claim"], {
      cwd: worktreeDir,
      env,
      stdout: { write: (chunk) => ((stdout += String(chunk)), true) },
      stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
    });
    expect(claimCode).toBe(0);
    expect(stdout).toContain('"status": "in_progress"');

    stdout = "";
    const completeCode = await runWorkbenchFeatureTasksCli(["complete", "1"], {
      cwd: worktreeDir,
      env,
      stdout: { write: (chunk) => ((stdout += String(chunk)), true) },
      stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
    });
    expect(completeCode).toBe(0);
    expect(stdout).toContain('"status": "done"');

    await writeTask(featureDir, 2, "in_progress");
    stdout = "";
    const cancelCode = await runWorkbenchFeatureTasksCli(["cancel", "2"], {
      cwd: worktreeDir,
      env,
      stdout: { write: (chunk) => ((stdout += String(chunk)), true) },
      stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
    });
    expect(cancelCode).toBe(0);
    expect(stdout).toContain('"status": "ready"');

    stdout = "";
    const logsCode = await runWorkbenchFeatureTasksCli(["logs"], {
      cwd: worktreeDir,
      env,
      stdout: { write: (chunk) => ((stdout += String(chunk)), true) },
      stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
    });
    expect(logsCode).toBe(0);
    expect(stdout).toContain('"name": "main.log"');
    expect(stderr).toBe("");
  });

  it("lists and reads repo-local Sandcastle logs", async () => {
    const worktreeDir = await mkdtemp(join(tmpdir(), "workbench-logs-"));
    await mkdir(join(worktreeDir, ".sandcastle", "logs"), { recursive: true });
    await writeFile(
      join(worktreeDir, ".sandcastle", "logs", "b.log"),
      "second",
    );
    await writeFile(join(worktreeDir, ".sandcastle", "logs", "a.log"), "first");

    const logs = listWorkbenchRunLogs(worktreeDir);

    expect(logs).toHaveLength(2);
    expect(logs.map((entry) => entry.name).sort()).toEqual(["a.log", "b.log"]);
    expect(readWorkbenchRunLog(worktreeDir, "a.log")).toBe("first");
  });

  it("claims, completes, and requeues Feature Tasks through the host wrapper", async () => {
    const featureDir = await makeFeatureDir();
    await writeTask(featureDir, 1, "ready");
    const worktreeDir = await mkdtemp(join(tmpdir(), "workbench-wrapper-"));

    const success = await withClaimedFeatureTask(
      {
        cwd: worktreeDir,
        env: {
          FEATURE_DIR: featureDir,
          WORKTREE_DIR: worktreeDir,
          REPO_NAME: "sandcastle",
        },
      },
      async (task) => task.title.toUpperCase(),
    );

    expect(success?.task.id).toBe(1);
    expect(success?.value).toBe("TASK 1");
    expect(viewFeatureTask(featureDir, 1)).toContain("status: done");

    await writeTask(featureDir, 2, "ready");
    await expect(
      withClaimedFeatureTask(
        {
          cwd: worktreeDir,
          env: {
            FEATURE_DIR: featureDir,
            WORKTREE_DIR: worktreeDir,
            REPO_NAME: "sandcastle",
          },
        },
        async () => {
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");
    expect(viewFeatureTask(featureDir, 2)).toContain("status: ready");
  });
});
