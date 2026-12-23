import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";

import type {
  GitleaksPluginConfig,
  PushgateConfig,
  ToolConfig,
} from "../src/config/index.js";
import { runGit } from "../src/git/command.js";
import {
  isGitLocalEnvVar,
  sanitizeGitLocalEnv,
} from "../src/git/environment.js";
import type {
  ChangedFile,
  ChangedFileResolution,
} from "../src/path-policy/index.js";
import {
  buildDeterministicCheckPlan,
  expandChangedFilesToken,
  runDeterministicChecks,
} from "../src/runner/deterministic.js";
import { summarizeDeterministicResults } from "../src/runner/summary.js";
import {
  createDeterministicTranscript,
  type DeterministicTranscript,
} from "../src/transcript/index.js";

const changedFiles: ChangedFile[] = [
  {
    additions: 1,
    binary: false,
    deletions: 0,
    path: "src/file with spaces.ts",
    status: "added",
  },
  {
    additions: 2,
    binary: false,
    deletions: 1,
    path: "README.md",
    status: "modified",
  },
  {
    additions: 0,
    binary: false,
    deletions: 1,
    path: "src/deleted.ts",
    status: "deleted",
  },
];

const changedFileResolution: ChangedFileResolution = {
  diffBase: "abc123",
  files: changedFiles,
  reviewRange: "def456...HEAD",
  scanRange: "pushgate-scan-range",
  targetCommit: "def456",
  targetRef: "main",
};

test("plans deterministic check count and changed-file needs in the runner module", () => {
  assert.deepEqual(
    buildDeterministicCheckPlan({
      ...configWithTools([
        tool({
          command: [process.execPath, "-e", ""],
        }),
      ]),
      policies: {
        diff_size: {
          max_changed_lines: 10,
          mode: "warning",
          fail_fast: true,
        },
      },
      plugins: {
        gitleaks: gitleaksPlugin(),
      },
    }),
    {
      checkCount: 3,
      needsChangedFileResolution: true,
      runChecks: true,
    },
  );
});

test("expands changed files as argv entries without shell interpolation", async () => {
  await withTempDir(async (repoRoot) => {
    const recorder = await writeArgRecorder(repoRoot);
    const argsPath = join(repoRoot, "args.json");
    const output = captureOutput();

    const summary = await runChecks(
      configWithTools([
        tool({
          command: [process.execPath, recorder, "{changed_files}"],
          extensions: [".ts"],
        }),
      ]),
      {
        env: {
          ...sanitizeGitLocalEnv(process.env),
          PUSHGATE_ARGS_OUT: argsPath,
        },
        repoRoot,
        stdout: output.stream,
      },
    );

    assert.equal(summary.exitCode, 0, output.text());
    assert.deepEqual(JSON.parse(await readFile(argsPath, "utf8")), [
      "src/file with spaces.ts",
    ]);
  });
});

test("skips changed-file tools when no live scoped files match", async () => {
  await withTempDir(async (repoRoot) => {
    const recorder = await writeArgRecorder(repoRoot);
    const argsPath = join(repoRoot, "args.json");
    const output = captureOutput();

    const summary = await runChecks(
      configWithTools([
        tool({
          command: [process.execPath, recorder, "{changed_files}"],
          extensions: [".rb"],
        }),
      ]),
      {
        env: {
          ...sanitizeGitLocalEnv(process.env),
          PUSHGATE_ARGS_OUT: argsPath,
        },
        repoRoot,
        stdout: output.stream,
      },
    );

    assert.equal(summary.exitCode, 0, output.text());
    assert.equal(summary.results[0]?.status, "skipped");
    await assert.rejects(readFile(argsPath, "utf8"));
  });
});

test("runs always-mode tools even when scoped changed files are empty", async () => {
  await withTempDir(async (repoRoot) => {
    const recorder = await writeArgRecorder(repoRoot);
    const argsPath = join(repoRoot, "args.json");
    const output = captureOutput();

    const summary = await runChecks(
      configWithTools([
        tool({
          command: [process.execPath, recorder, "{changed_files}"],
          extensions: [".rb"],
          run: "always",
        }),
      ]),
      {
        env: {
          ...sanitizeGitLocalEnv(process.env),
          PUSHGATE_ARGS_OUT: argsPath,
        },
        repoRoot,
        stdout: output.stream,
      },
    );

    assert.equal(summary.exitCode, 0, output.text());
    assert.deepEqual(JSON.parse(await readFile(argsPath, "utf8")), []);
  });
});

test("sanitizes hook-local Git env before configured tools run nested Git", async () => {
  await withTempDir(async (repoRoot) => {
    const victimRoot = join(repoRoot, "victim-repo");
    const recorder = await writeNestedGitRecorder(repoRoot);
    const resultPath = join(repoRoot, "nested-git.json");
    const output = captureOutput();

    await initGitRepo(repoRoot);
    await initGitRepo(victimRoot);

    const summary = await runChecks(
      configWithTools([
        tool({
          command: [process.execPath, recorder],
          run: "always",
        }),
      ]),
      {
        env: {
          ...sanitizeGitLocalEnv(process.env),
          ...poisonedGitEnv(victimRoot),
          PUSHGATE_NESTED_GIT_OUT: resultPath,
        },
        repoRoot,
        stdout: output.stream,
      },
    );

    assert.equal(summary.exitCode, 0, output.text());

    const recorded = JSON.parse(await readFile(resultPath, "utf8")) as {
      gitEnv: Record<string, string>;
      topLevel: string;
    };

    assert.equal(await realpath(recorded.topLevel), await realpath(repoRoot));
    assert.deepEqual(leakedGitLocalVars(recorded.gitEnv), []);
  });
});

test("blocks on blocking command failures", async () => {
  await withTempDir(async (repoRoot) => {
    const output = captureOutput();
    const summary = await runChecks(
      configWithTools([
        tool({
          command: [
            process.execPath,
            "-e",
            "console.error('lint failed'); process.exit(2);",
          ],
        }),
      ]),
      { repoRoot, stdout: output.stream },
    );

    assert.equal(summary.exitCode, 1, output.text());
    assert.equal(summary.results[0]?.status, "blocked");
    assert.match(output.text(), /\[block\] Check\s+exited with code 2/);
    assert.match(output.text(), /lint failed/);
    assert.match(output.text(), /git push --no-verify/);
  });
});

test("warning-mode command failures do not block", async () => {
  await withTempDir(async (repoRoot) => {
    const output = captureOutput();
    const summary = await runChecks(
      configWithTools([
        tool({
          command: [process.execPath, "-e", "process.exit(7);"],
          mode: "warning",
        }),
      ]),
      { repoRoot, stdout: output.stream },
    );

    assert.equal(summary.exitCode, 0, output.text());
    assert.equal(summary.results[0]?.status, "warning");
    assert.match(output.text(), /\[warn\] Check\s+exited with code 7/);
  });
});

test("reports timeout failures deterministically", async () => {
  await withTempDir(async (repoRoot) => {
    const output = captureOutput();
    const summary = await runChecks(
      configWithTools([
        tool({
          command: [process.execPath, "-e", "setTimeout(() => {}, 5000);"],
          timeout_seconds: 1,
        }),
      ]),
      { repoRoot, stdout: output.stream },
    );

    assert.equal(summary.exitCode, 1, output.text());
    assert.equal(summary.results[0]?.status, "blocked");
    assert.match(output.text(), /timed out after 1s/);
  });
});

test("fail_fast controls whether later tools run after blocking failures", async () => {
  await withTempDir(async (repoRoot) => {
    const recorder = await writeArgRecorder(repoRoot);
    const failFastArgsPath = join(repoRoot, "fail-fast.json");
    const aggregateArgsPath = join(repoRoot, "aggregate.json");

    const failFastSummary = await runChecks(
      configWithTools([
        tool({ command: [process.execPath, "-e", "process.exit(1);"] }),
        tool({ command: [process.execPath, recorder] }),
      ]),
      {
        env: {
          ...sanitizeGitLocalEnv(process.env),
          PUSHGATE_ARGS_OUT: failFastArgsPath,
        },
        repoRoot,
        stdout: captureOutput().stream,
      },
    );

    assert.equal(failFastSummary.exitCode, 1);
    assert.equal(failFastSummary.results.length, 1);
    await assert.rejects(readFile(failFastArgsPath, "utf8"));

    const aggregateSummary = await runChecks(
      configWithTools([
        tool({
          command: [process.execPath, "-e", "process.exit(1);"],
          fail_fast: false,
        }),
        tool({ command: [process.execPath, recorder] }),
      ]),
      {
        env: {
          ...sanitizeGitLocalEnv(process.env),
          PUSHGATE_ARGS_OUT: aggregateArgsPath,
        },
        repoRoot,
        stdout: captureOutput().stream,
      },
    );

    assert.equal(aggregateSummary.exitCode, 1);
    assert.equal(aggregateSummary.results.length, 2);
    assert.deepEqual(JSON.parse(await readFile(aggregateArgsPath, "utf8")), []);
  });
});

test("fail_fast controls whether later built-in policies run after blocking failures", async () => {
  const failFastOutput = captureOutput();
  const failFastSummary = await runChecks(
    {
      ...configWithTools([]),
      policies: {
        diff_size: {
          max_changed_lines: 1,
          mode: "blocking",
          fail_fast: true,
        },
        forbidden_paths: {
          patterns: ["src/**"],
          mode: "blocking",
          fail_fast: true,
        },
      },
    },
    { stdout: failFastOutput.stream },
  );

  assert.equal(failFastSummary.exitCode, 1, failFastOutput.text());
  assert.deepEqual(
    failFastSummary.results.map((result) => result.name),
    ["policy:diff_size"],
  );
  assert.match(failFastOutput.text(), /not run after fail_fast/);

  const aggregateOutput = captureOutput();
  const aggregateSummary = await runChecks(
    {
      ...configWithTools([]),
      policies: {
        diff_size: {
          max_changed_lines: 1,
          mode: "blocking",
          fail_fast: false,
        },
        forbidden_paths: {
          patterns: ["src/**"],
          mode: "blocking",
          fail_fast: true,
        },
      },
    },
    { stdout: aggregateOutput.stream },
  );

  assert.equal(aggregateSummary.exitCode, 1, aggregateOutput.text());
  assert.deepEqual(
    aggregateSummary.results.map((result) => result.name),
    ["policy:diff_size", "policy:forbidden_paths"],
  );
});

test("missing commands are handled according to tool mode", async () => {
  await withTempDir(async (repoRoot) => {
    const output = captureOutput();
    const summary = await runChecks(
      configWithTools([
        tool({
          command: ["pushgate-command-that-does-not-exist"],
          mode: "warning",
        }),
      ]),
      { repoRoot, stdout: output.stream },
    );

    assert.equal(summary.exitCode, 0, output.text());
    assert.equal(summary.results[0]?.status, "warning");
    assert.match(output.text(), /failed to start/);
  });
});

test("runs Gitleaks plugin over the resolved branch commit range", async () => {
  await withTempDir(async (repoRoot) => {
    const gitleaks = await writeGitleaksStub(repoRoot);
    const argsPath = join(repoRoot, "gitleaks-args.json");
    const output = captureOutput();
    const summary = await runChecks(
      {
        ...configWithTools([]),
        plugins: {
          gitleaks: gitleaksPlugin({ command: gitleaks }),
        },
      },
      {
        env: {
          ...sanitizeGitLocalEnv(process.env),
          PUSHGATE_GITLEAKS_ARGS_OUT: argsPath,
          PUSHGATE_GITLEAKS_EXIT_CODE: "1",
          PUSHGATE_GITLEAKS_REPORT: JSON.stringify([
            {
              File: "src/config.ts",
              RuleID: "generic-api-key",
              StartLine: 3,
            },
          ]),
        },
        repoRoot,
        stdout: output.stream,
      },
    );

    assert.equal(summary.exitCode, 1, output.text());
    assert.equal(summary.results[0]?.status, "blocked");
    assert.match(output.text(), /\[block\] Secrets scan/);
    assert.match(output.text(), /src\/config\.ts:3 \(generic-api-key\)/);

    const args = JSON.parse(await readFile(argsPath, "utf8")) as string[];
    assert.equal(args[0], "git");
    assert.ok(args.includes("--redact"));
    assert.equal(args[args.indexOf("--report-format") + 1], "json");
    assert.equal(args[args.indexOf("--log-opts") + 1], "pushgate-scan-range");
    assert.equal(args.at(-1), repoRoot);
  });
});

test("sanitizes hook-local Git env before Gitleaks plugin commands", async () => {
  await withTempDir(async (repoRoot) => {
    const victimRoot = join(repoRoot, "victim-repo");
    const gitleaks = await writeGitleaksStub(repoRoot);
    const envPath = join(repoRoot, "gitleaks-env.json");
    const output = captureOutput();

    await initGitRepo(victimRoot);

    const summary = await runChecks(
      {
        ...configWithTools([]),
        plugins: {
          gitleaks: gitleaksPlugin({ command: gitleaks }),
        },
      },
      {
        env: {
          ...sanitizeGitLocalEnv(process.env),
          ...poisonedGitEnv(victimRoot),
          PUSHGATE_GITLEAKS_ENV_OUT: envPath,
        },
        repoRoot,
        stdout: output.stream,
      },
    );

    assert.equal(summary.exitCode, 0, output.text());

    const recorded = JSON.parse(await readFile(envPath, "utf8")) as Record<
      string,
      string
    >;

    assert.deepEqual(leakedGitLocalVars(recorded), []);
  });
});

test("warning-mode Gitleaks findings do not stop later tools", async () => {
  await withTempDir(async (repoRoot) => {
    const gitleaks = await writeGitleaksStub(repoRoot);
    const recorder = await writeArgRecorder(repoRoot);
    const argsPath = join(repoRoot, "tool-args.json");
    const output = captureOutput();
    const summary = await runChecks(
      {
        ...configWithTools([
          tool({
            command: [process.execPath, recorder],
          }),
        ]),
        plugins: {
          gitleaks: gitleaksPlugin({
            command: gitleaks,
            mode: "warning",
          }),
        },
      },
      {
        env: {
          ...sanitizeGitLocalEnv(process.env),
          PUSHGATE_ARGS_OUT: argsPath,
          PUSHGATE_GITLEAKS_EXIT_CODE: "1",
          PUSHGATE_GITLEAKS_REPORT: JSON.stringify([
            {
              File: "README.md",
              RuleID: "generic-api-key",
              StartLine: 1,
            },
          ]),
        },
        repoRoot,
        stdout: output.stream,
      },
    );

    assert.equal(summary.exitCode, 0, output.text());
    assert.deepEqual(
      summary.results.map((result) => result.status),
      ["warning", "passed"],
    );
    assert.deepEqual(JSON.parse(await readFile(argsPath, "utf8")), []);
    assert.match(output.text(), /\[warn\] Secrets scan/);
    assert.match(output.text(), /\[ok\] Check/);
  });
});

test("runs built-in policies and makes warning versus blocking behavior explicit", async () => {
  await withTempDir(async (repoRoot) => {
    const output = captureOutput();
    const summary = await runChecks(
      {
        ...configWithTools([]),
        policies: {
          diff_size: {
            max_changed_lines: 2,
            mode: "warning",
            fail_fast: true,
          },
          forbidden_paths: {
            patterns: ["src/**"],
            mode: "blocking",
            fail_fast: true,
          },
        },
      },
      { repoRoot, stdout: output.stream },
    );

    assert.equal(summary.exitCode, 1, output.text());
    assert.equal(summary.results[0]?.status, "warning");
    assert.equal(summary.results[1]?.status, "blocked");
    assert.match(output.text(), /\[warn\] Diff size/);
    assert.match(output.text(), /\[block\] Forbidden paths/);
    assert.match(output.text(), /src\/file with spaces\.ts \(src\/\*\*\)/);
    assert.match(output.text(), /1 blocking failure and 1 warning/);
  });
});

test("forbidden_paths lets through a path .gitignore explicitly re-includes", async () => {
  await withTempDir(async (repoRoot) => {
    await writeFile(
      join(repoRoot, ".gitignore"),
      [".env.*", "!.env.sample", "secrets/", ""].join("\n"),
    );
    const output = captureOutput();
    const summary = await runChecks(
      {
        ...configWithTools([]),
        policies: {
          forbidden_paths: {
            patterns: [".env", ".env.*", "secrets/**"],
            mode: "blocking",
            fail_fast: true,
          },
        },
      },
      {
        changedFileResolution: {
          ...changedFileResolution,
          files: [
            changedFile(".env.sample"),
            changedFile(".env.production"),
            changedFile("config/.env.sample"),
            changedFile("secrets/key.txt"),
          ],
        },
        repoRoot,
        stdout: output.stream,
      },
    );

    assert.equal(summary.results[0]?.status, "blocked", output.text());
    assert.match(output.text(), /2 changed path\(s\) match forbidden patterns/);
    assert.match(output.text(), /\.env\.production \(\.env\.\*\)/);
    assert.match(output.text(), /secrets\/key\.txt/);
    assert.doesNotMatch(output.text(), /\.env\.sample/);
  });
});

test("forbidden_paths stays strict without a .gitignore, or when it does not re-include the path", async () => {
  await withTempDir(async (repoRoot) => {
    const config: PushgateConfig = {
      ...configWithTools([]),
      policies: {
        forbidden_paths: {
          patterns: [".env.*"],
          mode: "blocking",
          fail_fast: true,
        },
      },
    };
    const options = {
      changedFileResolution: {
        ...changedFileResolution,
        files: [changedFile(".env.sample")],
      },
      repoRoot,
    };

    const withoutGitignore = await runChecks(config, options);
    assert.equal(withoutGitignore.results[0]?.status, "blocked");

    await writeFile(join(repoRoot, ".gitignore"), "node_modules/\n.env.*\n");
    const withoutReinclude = await runChecks(config, options);
    assert.equal(withoutReinclude.results[0]?.status, "blocked");
  });
});

test("warning-mode built-in policy failures do not block", async () => {
  await withTempDir(async (repoRoot) => {
    const output = captureOutput();
    const summary = await runChecks(
      {
        ...configWithTools([]),
        policies: {
          diff_size: {
            max_changed_lines: 1,
            mode: "warning",
            fail_fast: true,
          },
        },
      },
      { repoRoot, stdout: output.stream },
    );

    assert.equal(summary.exitCode, 0, output.text());
    assert.equal(summary.results[0]?.status, "warning");
    assert.match(output.text(), /\[warn\] Diff size/);
    assert.match(output.text(), /1 non-blocking warning/);
  });
});

test("changed-file token expansion keeps non-token args unchanged", () => {
  assert.deepEqual(expandChangedFilesToken(["tool", "--", "{changed_files}"], [
    "a.ts",
    "b.ts",
  ]), ["tool", "--", "a.ts", "b.ts"]);
});

test("summarizes deterministic result counts and exit code", () => {
  assert.deepEqual(
    summarizeDeterministicResults([
      { name: "format", status: "passed" },
      { name: "lint", status: "warning" },
      { name: "test", status: "blocked" },
      { name: "types", status: "skipped" },
    ]),
    {
      blockedCount: 1,
      exitCode: 1,
      warningCount: 1,
    },
  );

  assert.deepEqual(
    summarizeDeterministicResults([
      { name: "format", status: "passed" },
      { name: "lint", status: "warning" },
    ]),
    {
      blockedCount: 0,
      exitCode: 0,
      warningCount: 1,
    },
  );
});

test("renders deterministic transcript without running commands", () => {
  const output = captureOutput();
  const transcript = createDeterministicTranscript(output.stream);

  transcript.writeStart([
    { label: "Diff size" },
    { label: "Diff size" },
    { label: "Check" },
  ]);
  transcript.writeCheckResult({
    label: "Diff size",
    status: "passed",
    detail: "5 / 10 changed lines",
  });
  transcript.writeCheckResult({
    label: "Diff size",
    status: "passed",
  });
  transcript.writeCheckResult({
    label: "Check",
    status: "blocked",
    detail: "exited with code 2",
    outputTail: "first line\nsecond line",
  });
  transcript.writeFailFast();
  transcript.writeSummary({
    blockedCount: 1,
    exitCode: 1,
    warningCount: 0,
  });

  assert.equal(
    output.text(),
    [
      "Checks",
      "  Running 3 checks.",
      "  [run] Diff size",
      "  [run] Diff size",
      "  [run] Check",
      "  [ok] Diff size          5 / 10 changed lines",
      "  [ok] Diff size",
      "  [block] Check              exited with code 2",
      "  Command output:",
      "    first line",
      "    second line",
      "  Stopped after a blocking failure because fail_fast is true.",
      "",
      "Checks completed with 1 blocking failure and 0 warnings.",
      "",
      "Blocked",
      "  Check failed and is configured as a blocking check.",
      "",
      "Fix the blocking failures above, or use `git push --no-verify` only when you intend to bypass the Local Push Gate.",
      "",
    ].join("\n"),
  );
});

test("updates planned check rows on TTY streams", () => {
  const output = captureOutput({ isTTY: true });

  withEnv(
    {
      NO_COLOR: "1",
      PUSHGATE_ASCII: "1",
      TERM: "xterm-256color",
    },
    () => {
      const transcript = createDeterministicTranscript(output.stream);

      transcript.writeStart([{ label: "First" }, { label: "Second" }]);
      transcript.writeCheckResult({
        label: "First",
        status: "passed",
        detail: "done",
      });
      transcript.writeCheckResult({
        label: "Second",
        status: "warning",
        detail: "exited with code 7",
      });
    },
  );

  assert.equal(
    output.text(),
    `${[
      "Checks",
      "  Running 2 checks.",
      "  [run] First",
      "  [run] Second",
    ].join("\n")}\n` +
      "\u001B[2A\r\u001B[2K  [ok] First              done\u001B[2B\r" +
      "\u001B[1A\r\u001B[2K  [warn] Second             exited with code 7\u001B[1B\r",
  );
});

test("marks remaining planned checks as skipped when fail_fast stops the run", () => {
  const output = captureOutput();
  const transcript = createDeterministicTranscript(output.stream);

  transcript.writeStart([{ label: "First" }, { label: "Second" }]);
  transcript.writeCheckResult({
    label: "First",
    status: "blocked",
    detail: "exited with code 2",
  });
  transcript.writeFailFast();

  assert.match(
    output.text(),
    /\[skip\] Second\s+not run after fail_fast/,
  );
});

async function runChecks(
  config: PushgateConfig,
  options: Omit<
    Parameters<typeof runDeterministicChecks>[0],
    "config" | "transcript"
  > & {
    stdout?: NodeJS.WritableStream;
    transcript?: DeterministicTranscript;
  } = {},
) {
  const { stdout, transcript, ...requestOptions } = options;

  return await runDeterministicChecks({
    changedFileResolution,
    ...requestOptions,
    config,
    transcript:
      transcript ?? (stdout ? createDeterministicTranscript(stdout) : undefined),
  });
}


function changedFile(path: string): ChangedFile {
  return { additions: 1, binary: false, deletions: 0, path, status: "added" };
}

function configWithTools(tools: ToolConfig[]): PushgateConfig {
  return {
    version: 2,
    review: {
      target_branch: "main",
      context_lines: 10,
      max_lines_for_full_file: 300,
    },
    tools,
    policies: {},
    plugins: {},
    ai: {
      mode: "off",
      verbose: true,
      max_changed_lines: 500,
      max_prompt_tokens: 12_000,
      timeout_seconds: 120,
      providers: {},
    },
    ignore_paths: [],
  };
}

function gitleaksPlugin(
  overrides: Partial<GitleaksPluginConfig> = {},
): GitleaksPluginConfig {
  return {
    enabled: true,
    command: "gitleaks",
    timeout_seconds: 60,
    mode: "blocking",
    fail_fast: true,
    redact: true,
    ...overrides,
  };
}

function tool(overrides: Partial<ToolConfig> = {}): ToolConfig {
  return {
    name: "check",
    command: [process.execPath, "-e", ""],
    timeout_seconds: 60,
    mode: "blocking",
    run: "changed_files",
    fail_fast: true,
    ...overrides,
  };
}

async function withTempDir(
  callback: (repoRoot: string) => Promise<void>,
): Promise<void> {
  const repoRoot = await mkdtemp(join(tmpdir(), "pushgate-runner-"));

  try {
    await callback(repoRoot);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

async function writeArgRecorder(repoRoot: string): Promise<string> {
  const scriptPath = join(repoRoot, "bin", "record-args.mjs");

  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(
    scriptPath,
    [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.PUSHGATE_ARGS_OUT, JSON.stringify(process.argv.slice(2)));",
    ].join("\n"),
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

async function writeGitleaksStub(repoRoot: string): Promise<string> {
  const scriptPath = join(repoRoot, "bin", "gitleaks-stub.mjs");

  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(
    scriptPath,
    [
      "#!/usr/bin/env node",
      "import { writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "if (process.env.PUSHGATE_GITLEAKS_ARGS_OUT) {",
      "  writeFileSync(process.env.PUSHGATE_GITLEAKS_ARGS_OUT, JSON.stringify(args));",
      "}",
      "if (process.env.PUSHGATE_GITLEAKS_ENV_OUT) {",
      "  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('GIT_')));",
      "  writeFileSync(process.env.PUSHGATE_GITLEAKS_ENV_OUT, JSON.stringify(gitEnv));",
      "}",
      "const reportPath = args[args.indexOf('--report-path') + 1];",
      "if (reportPath && process.env.PUSHGATE_GITLEAKS_REPORT) {",
      "  writeFileSync(reportPath, process.env.PUSHGATE_GITLEAKS_REPORT);",
      "}",
      "process.exit(Number(process.env.PUSHGATE_GITLEAKS_EXIT_CODE ?? '0'));",
    ].join("\n"),
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

async function writeNestedGitRecorder(repoRoot: string): Promise<string> {
  const scriptPath = join(repoRoot, "bin", "record-nested-git.mjs");

  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(
    scriptPath,
    [
      "import { execFileSync } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const topLevel = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();",
      "const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('GIT_')));",
      "writeFileSync(process.env.PUSHGATE_NESTED_GIT_OUT, JSON.stringify({ gitEnv, topLevel }));",
    ].join("\n"),
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

async function initGitRepo(repoRoot: string): Promise<void> {
  await mkdir(repoRoot, { recursive: true });
  await checkedGit(repoRoot, ["init", "--quiet", "--initial-branch=main"]);
}

async function checkedGit(repoRoot: string, args: string[]): Promise<void> {
  const result = await runGit(repoRoot, args, {
    env: sanitizeGitLocalEnv(process.env),
  });

  if (result.code !== 0) {
    throw new Error(
      [
        `git ${args.join(" ")} exited with ${String(result.code)}.`,
        `stdout:\n${result.stdout}`,
        `stderr:\n${result.stderr}`,
      ].join("\n"),
    );
  }
}

function poisonedGitEnv(victimRoot: string): NodeJS.ProcessEnv {
  return {
    GIT_COMMON_DIR: join(victimRoot, ".git"),
    GIT_CONFIG: join(victimRoot, ".git", "config"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.bare",
    GIT_CONFIG_VALUE_0: "true",
    GIT_DIR: join(victimRoot, ".git"),
    GIT_INDEX_FILE: join(victimRoot, ".git", "index"),
    GIT_WORK_TREE: victimRoot,
  };
}

function leakedGitLocalVars(env: Record<string, string>): string[] {
  return Object.keys(env).filter(isGitLocalEnvVar).sort();
}

function captureOutput(options: { isTTY?: boolean } = {}): {
  stream: Writable;
  text(): string;
} {
  let output = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });

  if (options.isTTY) {
    Object.defineProperty(stream, "isTTY", {
      configurable: true,
      value: true,
    });
  }

  return {
    stream,
    text() {
      return output;
    },
  };
}

function withEnv(
  overrides: Record<string, string | undefined>,
  callback: () => void,
): void {
  const previous = Object.fromEntries(
    Object.keys(overrides).map((key) => [key, process.env[key]]),
  );

  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    callback();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}
