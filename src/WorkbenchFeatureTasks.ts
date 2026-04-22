import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import type { MountConfig } from "./MountConfig.js";
import { SANDBOX_REPO_DIR } from "./SandboxFactory.js";

export interface FeatureTask {
  readonly id: number;
  readonly title: string;
  readonly status: string;
  readonly repo: string;
  readonly parentLld?: string;
  readonly blockedBy: readonly number[];
  readonly afk: boolean;
  readonly body: string;
  readonly filePath: string;
}

export interface WorkbenchBacklogSandboxOptions {
  readonly mounts?: readonly MountConfig[];
  readonly env?: Record<string, string>;
}

export interface WorkbenchFeatureEnv {
  readonly featureDir: string;
  readonly repoName: string;
  readonly worktreeDir: string;
}

export interface WorkbenchRunLog {
  readonly name: string;
  readonly path: string;
  readonly updatedAt: string;
  readonly sizeBytes: number;
}

export interface ClaimedFeatureTaskResult<A> {
  readonly task: FeatureTask;
  readonly value: A;
}

const SANDBOX_FEATURE_DIR = "/home/agent/feature";
const WORKBENCH_ENV_KEYS = [
  "FEATURE_DIR",
  "REPO_NAME",
  "WORKTREE_DIR",
] as const;
const TASK_STATUSES = ["draft", "ready", "in_progress", "done"] as const;

type TaskStatus = (typeof TASK_STATUSES)[number];

const parseEnvFile = (filePath: string): Record<string, string> => {
  if (!existsSync(filePath)) {
    return {};
  }

  const content = readFileSync(filePath, "utf8");
  const vars: Record<string, string> = {};

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    let value = trimmed.slice(separatorIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }

  return vars;
};

const readWorkbenchEnv = (
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
  const fileEnv = parseEnvFile(join(cwd, ".sandcastle", ".env"));
  const merged: Record<string, string> = { ...fileEnv };

  for (const key of WORKBENCH_ENV_KEYS) {
    const value = env[key];
    if (value && value.trim()) {
      merged[key] = value.trim();
    }
  }

  return merged;
};

const parseTaskStatus = (status: string, filePath: string): TaskStatus => {
  if (!TASK_STATUSES.includes(status as TaskStatus)) {
    throw new Error(
      `Task file ${filePath} has unsupported status "${status}". ` +
        `Expected one of: ${TASK_STATUSES.join(", ")}`,
    );
  }
  return status as TaskStatus;
};

const parseInlineArray = (value: string): string[] => {
  const trimmed = value.trim();
  if (trimmed === "[]") {
    return [];
  }

  return trimmed
    .slice(1, -1)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.replace(/^['"]|['"]$/g, ""));
};

const parseFrontmatterValue = (
  value: string,
): string | number | boolean | string[] => {
  const trimmed = value.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return parseInlineArray(trimmed);
  }
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (/^-?\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed.replace(/^['"]|['"]$/g, "");
};

const extractFrontmatter = (
  markdown: string,
  filePath: string,
): {
  frontmatter: Record<string, string | number | boolean | string[]>;
  body: string;
} => {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(`Task file ${filePath} is missing YAML frontmatter`);
  }
  const rawFrontmatter = match[1];
  const rawBody = match[2];
  if (rawFrontmatter === undefined || rawBody === undefined) {
    throw new Error(`Task file ${filePath} has malformed frontmatter`);
  }

  const frontmatter: Record<string, string | number | boolean | string[]> = {};
  for (const line of rawFrontmatter.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const separatorIndex = trimmed.indexOf(":");
    if (separatorIndex === -1) {
      throw new Error(
        `Task file ${filePath} has an invalid frontmatter line: ${line}`,
      );
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim();
    frontmatter[key] = parseFrontmatterValue(value);
  }

  return { frontmatter, body: rawBody.trim() };
};

const expectString = (
  value: string | number | boolean | string[] | undefined,
  key: string,
  filePath: string,
): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(
      `Task file ${filePath} is missing required string field "${key}"`,
    );
  }
  return value;
};

const expectNumber = (
  value: string | number | boolean | string[] | undefined,
  key: string,
  filePath: string,
): number => {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(
      `Task file ${filePath} is missing required numeric field "${key}"`,
    );
  }
  return value;
};

const expectBoolean = (
  value: string | number | boolean | string[] | undefined,
  key: string,
  filePath: string,
): boolean => {
  if (typeof value !== "boolean") {
    throw new Error(
      `Task file ${filePath} is missing required boolean field "${key}"`,
    );
  }
  return value;
};

export const parseFeatureTask = (
  markdown: string,
  filePath: string,
): FeatureTask => {
  const { frontmatter, body } = extractFrontmatter(markdown, filePath);
  const blockedByValue = frontmatter["blocked_by"];
  const status = expectString(frontmatter["status"], "status", filePath);

  return {
    id: expectNumber(frontmatter["id"], "id", filePath),
    title: expectString(frontmatter["title"], "title", filePath),
    status: parseTaskStatus(status, filePath),
    repo: expectString(frontmatter["repo"], "repo", filePath),
    parentLld:
      typeof frontmatter["parent_lld"] === "string"
        ? frontmatter["parent_lld"]
        : undefined,
    blockedBy:
      Array.isArray(blockedByValue) &&
      blockedByValue.every((item) => /^-?\d+$/.test(item))
        ? blockedByValue.map((item) => Number(item))
        : [],
    afk: expectBoolean(frontmatter["afk"], "afk", filePath),
    body,
    filePath,
  };
};

export const loadFeatureTasks = (featureDir: string): FeatureTask[] => {
  if (!isAbsolute(featureDir)) {
    throw new Error(
      `FEATURE_DIR must be an absolute path. Received: ${featureDir}`,
    );
  }

  const tasksDir = join(featureDir, "tasks");
  const files = readdirSync(tasksDir)
    .filter((file) => file.endsWith(".md"))
    .sort((left, right) =>
      left.localeCompare(right, undefined, { numeric: true }),
    );

  return files.map((file) =>
    parseFeatureTask(
      readFileSync(join(tasksDir, file), "utf8"),
      join(tasksDir, file),
    ),
  );
};

export const selectEligibleFeatureTasks = (
  tasks: readonly FeatureTask[],
  repoName: string,
): FeatureTask[] => {
  const byId = new Map(tasks.map((task) => [task.id, task]));

  return [...tasks]
    .filter((task) => task.repo === repoName)
    .filter((task) => task.status === "ready")
    .filter((task) => task.afk)
    .filter((task) =>
      task.blockedBy.every(
        (blockedId) => byId.get(blockedId)?.status === "done",
      ),
    )
    .sort((left, right) => left.id - right.id);
};

export const listEligibleFeatureTasks = (
  featureDir: string,
  repoName: string,
): FeatureTask[] =>
  selectEligibleFeatureTasks(loadFeatureTasks(featureDir), repoName);

export const viewFeatureTask = (
  featureDir: string,
  taskId: string | number,
): string => {
  const numericTaskId = Number(taskId);
  const task = loadFeatureTasks(featureDir).find(
    (entry) => entry.id === numericTaskId,
  );
  if (!task) {
    throw new Error(
      `No Feature Task with id ${taskId} exists under ${featureDir}/tasks`,
    );
  }
  return readFileSync(task.filePath, "utf8");
};

const replaceFrontmatterStringField = (
  markdown: string,
  field: string,
  value: string,
  filePath: string,
): string => {
  const pattern = new RegExp(`^(\\s*${field}\\s*:\\s*).*$`, "m");
  if (!pattern.test(markdown)) {
    throw new Error(
      `Task file ${filePath} is missing required frontmatter field "${field}"`,
    );
  }
  return markdown.replace(pattern, `$1${value}`);
};

const writeFileAtomically = (filePath: string, contents: string): void => {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;

  try {
    writeFileSync(tmpPath, contents, "utf8");
    renameSync(tmpPath, filePath);
  } finally {
    if (existsSync(tmpPath)) {
      unlinkSync(tmpPath);
    }
  }
};

const transitionFeatureTaskStatus = (
  filePath: string,
  expectedStatuses: readonly TaskStatus[],
  nextStatus: TaskStatus,
): FeatureTask => {
  const currentMarkdown = readFileSync(filePath, "utf8");
  const currentTask = parseFeatureTask(currentMarkdown, filePath);

  if (!expectedStatuses.includes(currentTask.status as TaskStatus)) {
    throw new Error(
      `Cannot transition Feature Task ${currentTask.id} from ${currentTask.status} to ${nextStatus}`,
    );
  }

  const updatedMarkdown = replaceFrontmatterStringField(
    currentMarkdown,
    "status",
    nextStatus,
    filePath,
  );
  writeFileAtomically(filePath, updatedMarkdown);
  return parseFeatureTask(updatedMarkdown, filePath);
};

export const claimFeatureTask = (
  featureDir: string,
  repoName: string,
  taskId: string | number,
): FeatureTask | undefined => {
  const numericTaskId = Number(taskId);
  const tasks = loadFeatureTasks(featureDir);
  const task = tasks.find((entry) => entry.id === numericTaskId);
  if (!task) {
    throw new Error(
      `No Feature Task with id ${taskId} exists under ${featureDir}/tasks`,
    );
  }
  if (task.repo !== repoName || !task.afk) {
    return undefined;
  }

  const eligibleIds = new Set(
    selectEligibleFeatureTasks(tasks, repoName).map((entry) => entry.id),
  );
  if (!eligibleIds.has(task.id)) {
    return undefined;
  }

  return transitionFeatureTaskStatus(task.filePath, ["ready"], "in_progress");
};

export const claimNextFeatureTask = (
  featureDir: string,
  repoName: string,
): FeatureTask | undefined => {
  while (true) {
    const nextTask = listEligibleFeatureTasks(featureDir, repoName)[0];
    if (!nextTask) {
      return undefined;
    }

    try {
      return claimFeatureTask(featureDir, repoName, nextTask.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("Cannot transition Feature Task")) {
        continue;
      }
      throw error;
    }
  }
};

export const completeFeatureTask = (
  featureDir: string,
  taskId: string | number,
): FeatureTask => {
  const numericTaskId = Number(taskId);
  const task = loadFeatureTasks(featureDir).find(
    (entry) => entry.id === numericTaskId,
  );
  if (!task) {
    throw new Error(
      `No Feature Task with id ${taskId} exists under ${featureDir}/tasks`,
    );
  }
  return transitionFeatureTaskStatus(task.filePath, ["in_progress"], "done");
};

export const requeueFeatureTask = (
  featureDir: string,
  taskId: string | number,
): FeatureTask => {
  const numericTaskId = Number(taskId);
  const task = loadFeatureTasks(featureDir).find(
    (entry) => entry.id === numericTaskId,
  );
  if (!task) {
    throw new Error(
      `No Feature Task with id ${taskId} exists under ${featureDir}/tasks`,
    );
  }
  return transitionFeatureTaskStatus(task.filePath, ["in_progress"], "ready");
};

export const listWorkbenchRunLogs = (
  worktreeDir: string,
): WorkbenchRunLog[] => {
  if (!isAbsolute(worktreeDir)) {
    throw new Error(`WORKTREE_DIR must be absolute. Received: ${worktreeDir}`);
  }

  const logsDir = join(worktreeDir, ".sandcastle", "logs");
  if (!existsSync(logsDir)) {
    return [];
  }

  return readdirSync(logsDir)
    .filter((file) => file.endsWith(".log"))
    .map((file) => {
      const path = join(logsDir, file);
      const stats = statSync(path);
      return {
        name: file,
        path,
        updatedAt: stats.mtime.toISOString(),
        sizeBytes: stats.size,
      } satisfies WorkbenchRunLog;
    })
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
};

export const readWorkbenchRunLog = (
  worktreeDir: string,
  logName: string,
): string => {
  if (!logName.trim()) {
    throw new Error("log requires a log filename");
  }
  if (logName.includes("/") || logName.includes("\\")) {
    throw new Error(`Invalid log filename: ${logName}`);
  }

  const logPath = join(worktreeDir, ".sandcastle", "logs", logName);
  if (!existsSync(logPath)) {
    throw new Error(
      `No Sandcastle log named ${logName} exists under ${worktreeDir}/.sandcastle/logs`,
    );
  }
  return readFileSync(logPath, "utf8");
};

export const getWorkbenchBacklogSandboxOptions = (options?: {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}): WorkbenchBacklogSandboxOptions => {
  const cwd = options?.cwd ?? process.cwd();
  const mergedEnv = readWorkbenchEnv(cwd, options?.env);
  const hostFeatureDir = mergedEnv.FEATURE_DIR;

  if (!hostFeatureDir) {
    return {};
  }

  if (!isAbsolute(hostFeatureDir)) {
    throw new Error(
      `FEATURE_DIR must be an absolute path. Received: ${hostFeatureDir}`,
    );
  }

  const repoName = mergedEnv.REPO_NAME || basename(cwd);

  return {
    mounts: [
      {
        hostPath: hostFeatureDir,
        sandboxPath: SANDBOX_FEATURE_DIR,
        readonly: true,
      },
    ],
    env: {
      FEATURE_DIR: SANDBOX_FEATURE_DIR,
      WORKTREE_DIR: SANDBOX_REPO_DIR,
      REPO_NAME: repoName,
    },
  };
};

export const getWorkbenchFeatureEnv = (options?: {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}): WorkbenchFeatureEnv | undefined => {
  const cwd = options?.cwd ?? process.cwd();
  const env = options?.env ?? process.env;
  const mergedEnv = readWorkbenchEnv(cwd, env);
  const featureDir = env.FEATURE_DIR?.trim();
  const repoName = env.REPO_NAME?.trim() || mergedEnv.REPO_NAME?.trim();
  const hostFeatureDir = featureDir || mergedEnv.FEATURE_DIR?.trim();
  const worktreeDir =
    env.WORKTREE_DIR?.trim() || mergedEnv.WORKTREE_DIR?.trim() || cwd;

  if (!hostFeatureDir) {
    return undefined;
  }

  return {
    featureDir: hostFeatureDir,
    repoName: repoName || basename(cwd),
    worktreeDir,
  };
};

const resolveCliEnv = (
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): WorkbenchFeatureEnv => {
  const resolved = getWorkbenchFeatureEnv({ cwd, env });
  const featureDir = resolved?.featureDir;
  const repoName = resolved?.repoName;
  const worktreeDir = resolved?.worktreeDir || cwd;

  if (!featureDir) {
    throw new Error("FEATURE_DIR is required");
  }
  if (!isAbsolute(featureDir)) {
    throw new Error(`FEATURE_DIR must be absolute. Received: ${featureDir}`);
  }
  if (!worktreeDir || !isAbsolute(worktreeDir)) {
    throw new Error(`WORKTREE_DIR must be absolute. Received: ${worktreeDir}`);
  }
  if (!repoName) {
    throw new Error("REPO_NAME is required");
  }

  return { featureDir, repoName, worktreeDir };
};

export const withClaimedFeatureTask = async <A>(
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly taskId?: string | number;
  },
  runTask: (task: FeatureTask, env: WorkbenchFeatureEnv) => Promise<A>,
): Promise<ClaimedFeatureTaskResult<A> | undefined> => {
  const cwd = options.cwd ?? process.cwd();
  const env = resolveCliEnv(cwd, options.env);
  const task =
    options.taskId !== undefined
      ? claimFeatureTask(env.featureDir, env.repoName, options.taskId)
      : claimNextFeatureTask(env.featureDir, env.repoName);

  if (!task) {
    return undefined;
  }

  let finalized = false;

  const requeueAndExit = () => {
    if (!finalized) {
      finalized = true;
      try {
        requeueFeatureTask(env.featureDir, task.id);
      } catch {
        // Best-effort requeue during signal teardown.
      }
    }
    process.exitCode = 1;
    process.exit();
  };

  process.on("SIGINT", requeueAndExit);
  process.on("SIGTERM", requeueAndExit);

  try {
    const value = await runTask(task, env);
    completeFeatureTask(env.featureDir, task.id);
    finalized = true;
    return { task, value };
  } catch (error) {
    if (!finalized) {
      requeueFeatureTask(env.featureDir, task.id);
      finalized = true;
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", requeueAndExit);
    process.removeListener("SIGTERM", requeueAndExit);
  }
};

export const runWorkbenchFeatureTasksCli = async (
  argv: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stdout?: Pick<NodeJS.WriteStream, "write">;
    readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  },
): Promise<number> => {
  const stdout = options?.stdout ?? process.stdout;
  const stderr = options?.stderr ?? process.stderr;
  const cwd = options?.cwd ?? process.cwd();

  try {
    const [command, taskId] = argv;
    const env = resolveCliEnv(cwd, options?.env);

    switch (command) {
      case "list": {
        const tasks = listEligibleFeatureTasks(
          env.featureDir,
          env.repoName,
        ).map((task) => ({
          id: String(task.id),
          title: task.title,
          body: task.body,
          repo: task.repo,
          parent_lld: task.parentLld,
          blocked_by: task.blockedBy,
          path: task.filePath,
        }));
        stdout.write(JSON.stringify(tasks, null, 2));
        return 0;
      }

      case "claim": {
        const task =
          taskId !== undefined
            ? claimFeatureTask(env.featureDir, env.repoName, taskId)
            : claimNextFeatureTask(env.featureDir, env.repoName);
        stdout.write(JSON.stringify(task ?? null, null, 2));
        return 0;
      }

      case "view": {
        if (!taskId) {
          throw new Error("view requires a task id");
        }
        stdout.write(viewFeatureTask(env.featureDir, taskId));
        return 0;
      }

      case "complete": {
        if (!taskId) {
          throw new Error("complete requires a task id");
        }
        stdout.write(
          JSON.stringify(completeFeatureTask(env.featureDir, taskId), null, 2),
        );
        return 0;
      }

      case "fail":
      case "cancel": {
        if (!taskId) {
          throw new Error(`${command} requires a task id`);
        }
        stdout.write(
          JSON.stringify(requeueFeatureTask(env.featureDir, taskId), null, 2),
        );
        return 0;
      }

      case "logs": {
        stdout.write(
          JSON.stringify(listWorkbenchRunLogs(env.worktreeDir), null, 2),
        );
        return 0;
      }

      case "log": {
        if (!taskId) {
          throw new Error("log requires a log filename");
        }
        stdout.write(readWorkbenchRunLog(env.worktreeDir, taskId));
        return 0;
      }

      case "close": {
        stdout.write(
          "Feature Task status updates are handled by Sandcastle host orchestration.\n",
        );
        return 0;
      }

      default:
        throw new Error(
          "usage: workbench-feature-tasks.mjs <list|claim|view|complete|fail|cancel|logs|log|close> [task-id]",
        );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`${message}\n`);
    return 1;
  }
};
