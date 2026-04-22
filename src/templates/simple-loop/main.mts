import {
  claudeCode,
  getWorkbenchBacklogSandboxOptions,
  getWorkbenchFeatureEnv,
  run,
  withClaimedFeatureTask,
} from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";

// Simple loop: an agent that picks open GitHub issues one by one and closes them.
// Run this with: npx tsx .sandcastle/main.mts
// Or add to package.json scripts: "sandcastle": "npx tsx .sandcastle/main.mts"

const sandbox = docker(getWorkbenchBacklogSandboxOptions());
const MAX_TASKS_PER_SESSION = 3;

const runOptions = {
  // A name for this run, shown as a prefix in log output.
  name: "worker",

  // Sandbox provider — Docker is the default runtime.
  sandbox,

  // The agent provider. Pass a model string to claudeCode() — sonnet balances
  // capability and speed for most tasks. Switch to claude-opus-4-6 for harder
  // problems, or claude-haiku-4-5-20251001 for speed.
  agent: claudeCode("claude-sonnet-4-6"),

  // Path to the prompt file. Shell expressions inside are evaluated inside the
  // sandbox at the start of each iteration, so the agent always sees fresh data.
  promptFile: "./.sandcastle/prompt.md",

  // Branch strategy — merge-to-head creates a temporary branch for the agent
  // to work on, then merges the result back to HEAD when the run completes.
  // This is required when using copyToWorktree, since head mode bind-mounts
  // the host directory directly (no worktree to copy into).
  branchStrategy: { type: "merge-to-head" as const },

  // Copy node_modules from the host into the worktree before the sandbox
  // starts. This avoids a full npm install from scratch on every iteration.
  // The onSandboxReady hook still runs npm install as a safety net to handle
  // platform-specific binaries and any packages added since the last copy.
  copyToWorktree: ["node_modules"],

  // Lifecycle hooks — commands grouped by where they run (host or sandbox).
  hooks: {
    sandbox: {
      // onSandboxReady runs once after the sandbox is initialised and the repo is
      // synced in, before the agent starts. Use it to install dependencies or run
      // any other setup steps your project needs.
      onSandboxReady: [{ command: "npm install" }],
    },
  },
};

if (getWorkbenchFeatureEnv()) {
  for (let iteration = 1; iteration <= MAX_TASKS_PER_SESSION; iteration++) {
    const claimed = await withClaimedFeatureTask({}, async (task) => {
      const result = await run({
        ...runOptions,
        maxIterations: 1,
        promptArgs: {
          TASK_ID: String(task.id),
          ISSUE_TITLE: task.title,
        },
      });

      if (!result.completionSignal) {
        throw new Error(
          `Feature Task ${task.id} did not reach the completion signal before the iteration ended.`,
        );
      }

      return result;
    });

    if (!claimed) {
      console.log("No eligible Feature Tasks to work on. Exiting.");
      break;
    }
  }
} else {
  await run({
    ...runOptions,
    maxIterations: MAX_TASKS_PER_SESSION,
    promptArgs: {
      TASK_ID: "",
      ISSUE_TITLE: "",
    },
  });
}
