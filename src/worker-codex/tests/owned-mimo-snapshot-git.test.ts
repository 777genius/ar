import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultSafeExecutionErrorClassifier } from "../../worker-core/safe-execution/domain/safe-execution-policy";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { OwnedMimoSnapshotGitRunner, MimoSnapshotGitFailure, MimoSnapshotTimingScope,
  type MimoSnapshotTiming, ownedMimoWorkspaceSnapshotter, ownedMimoWorkspaceAccess } from "../owned-mimo-snapshot-git";
import { researchAdmissionMeasure } from "../research-launch-admission-diagnostics";

const boundary = vi.hoisted(() => ({ failure: undefined as unknown, options: undefined as Record<string, unknown> | undefined }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const real = promisify(actual.execFile);
  const wrapper = (...args: unknown[]) => Reflect.apply(actual.execFile, actual, args);
  Object.defineProperty(wrapper, promisify.custom, { value: (...args: Parameters<typeof real>) => {
    if (boundary.failure !== undefined) { boundary.options = args[2] as Record<string, unknown>; return Promise.reject(boundary.failure); }
    return Reflect.apply(real, undefined, args);
  } });
  return { ...actual, execFile: wrapper };
});
const git = promisify(execFile);
let root: string, workspace: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "TEST-mimo-snapshot-git-")));
  workspace = join(root, "workspaces", "TEST-owned");
  boundary.failure = undefined; boundary.options = undefined;
});
afterEach(async () => { boundary.failure = undefined; vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
async function command(cwd: string, args: string[]) {
  return git("/usr/bin/git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
}
async function repository(path: string) {
  await mkdir(path, { recursive: true }); await command(path, ["init", "--quiet"]);
  await writeFile(join(path, "owned.txt"), "TEST initial\n"); await command(path, ["add", "owned.txt"]);
  const identity = ["-c", "user.name=iliya", "-c", "user.email=iliyazelenkog@gmail.com"];
  for (const name of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    if (!(await command(path, [...identity, "var", name])).stdout.startsWith("iliya <iliyazelenkog@gmail.com> ")) throw Error("TEST owner identity invalid");
  }
  await command(path, [...identity, "commit", "--quiet", "-m", "test: fixture"]);
}
async function linked() {
  const source = join(root, "source"); await repository(source); await mkdir(join(root, "workspaces"));
  await command(source, ["worktree", "add", "--quiet", "--detach", workspace, "HEAD"]);
  const own = (await command(workspace, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  return { source, own };
}
it("captures the actual linked TEST worktree read-only despite ambient Git redirection and hooks", async () => {
  const { source, own } = await linked(), foreign = join(root, "foreign"), marker = join(root, "TEST-hook-ran"), hook = join(root, "TEST-fsmonitor");
  await repository(foreign); await writeFile(join(foreign, "foreign-only.txt"), "TEST foreign\n");
  await writeFile(hook, `#!/bin/sh\nprintf unsafe > '${marker.replaceAll("'", "'\\''")}'\n`); await chmod(hook, 0o700);
  await command(source, ["config", "core.fsmonitor", hook]);
  await writeFile(join(workspace, "owned.txt"), "TEST owned change\n");
  const before = await Promise.all(["HEAD", "index", "commondir", "gitdir"].map(async n => ({ n, bytes: await readFile(join(own, n)), info: await stat(join(own, n)) })));
  vi.stubEnv("GIT_DIR", join(foreign, ".git")); vi.stubEnv("GIT_WORK_TREE", foreign); vi.stubEnv("GIT_INDEX_FILE", join(foreign, ".git/index"));
  vi.stubEnv("GIT_CONFIG_COUNT", "1"); vi.stubEnv("GIT_CONFIG_KEY_0", "core.fsmonitor"); vi.stubEnv("GIT_CONFIG_VALUE_0", hook);
  vi.stubEnv("TEST_SECRET_PAYLOAD", "TEST-never-child-env");
  const guard = vi.fn(), runner = new OwnedMimoSnapshotGitRunner(workspace, guard);
  const snapshotter = ownedMimoWorkspaceSnapshotter(runner);
  expect(await snapshotter.capture({ workspacePath: workspace, includeDiff: true })).toMatchObject({ mode: "git", dirty: true, changedFiles: ["owned.txt"] });
  await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  for (const old of before) {
    expect(await readFile(join(own, old.n))).toEqual(old.bytes);
    const info = await stat(join(own, old.n)); expect([info.ino, info.ctimeMs, info.mtimeMs]).toEqual([old.info.ino, old.info.ctimeMs, old.info.mtimeMs]);
  }
  expect(guard.mock.calls.length).toBeGreaterThan(1);
  await expect(runner.run({ command: "/usr/bin/git", args: ["status", "--porcelain", "--untracked-files=all"], cwd: foreign })).rejects.toThrow("owned_mimo_snapshot_git_invalid");
  await expect(runner.run({ command: "/usr/bin/git", args: ["read-tree", "HEAD"], cwd: workspace })).rejects.toThrow("owned_mimo_snapshot_git_invalid");
});
it("redacts a real child Git failure to finite facts without stderr, paths or a raw cause", async () => {
  await mkdir(workspace, { recursive: true }); await writeFile(join(workspace, ".git"), `gitdir: ${root}/TEST-SECRET-PATH\n`);
  const runner = new OwnedMimoSnapshotGitRunner(workspace, () => {});
  const error = await runner.run({ command: "/usr/bin/git", args: ["status", "--porcelain", "--untracked-files=all"], cwd: workspace }).catch(e => e);
  expect(error).toBeInstanceOf(MimoSnapshotGitFailure);
  expect(defaultSafeExecutionErrorClassifier(error).reason).toBe("unknown_error");
  expect(error.facts).toMatchObject({ exitCode: 128, budgetMs: 30000, timedOut: false, stderrCategory: "not_repository" });
  expect(error.message).not.toContain(root); expect(JSON.stringify(error)).not.toContain("TEST-SECRET");
  expect(error).not.toHaveProperty("stderr"); expect(error).not.toHaveProperty("stdout"); expect(error).not.toHaveProperty("cause");
  const fresh = new OwnedMimoSnapshotGitRunner(workspace, () => {}), snapshotter = ownedMimoWorkspaceSnapshotter(fresh);
  await expect(snapshotter.capture({ workspacePath: workspace })).rejects.toBeInstanceOf(MimoSnapshotGitFailure);
  await expect(snapshotter.capture({ workspacePath: workspace })).rejects.toBeInstanceOf(MimoSnapshotGitFailure);
});
it.each([
  ["fatal: not a git repository: TEST-SECRET-PATH", "not_repository"],
  ["fatal: gitfile does not point to a valid repository: TEST-SECRET-PATH/.git", "not_repository"],
  ["fatal: invalid gitfile format: TEST-SECRET-PATH/.git", "other"],
  ["fatal: unrelated TEST-SECRET-PATH gitfile does not point to a valid repository:", "other"],
])("classifies bounded Git stderr without exposing it (%s)", async (stderr, category) => {
  boundary.failure = Object.assign(Error("TEST raw secret"), { code: 128, signal: null, killed: false, stderr, stdout: "TEST-SECRET-PATH" });
  const runner = new OwnedMimoSnapshotGitRunner(workspace, () => {});
  const error = await runner.run({ command: "/usr/bin/git", args: ["status", "--porcelain", "--untracked-files=all"], cwd: workspace }).catch(e => e);
  expect(error).toBeInstanceOf(MimoSnapshotGitFailure);
  expect(error.facts).toMatchObject({ exitCode: 128, budgetMs: 30000, timedOut: false, stderrCategory: category });
  expect(error.message).not.toContain("TEST-SECRET-PATH"); expect(JSON.stringify(error)).not.toContain("TEST-SECRET-PATH");
  expect(error).not.toHaveProperty("stderr"); expect(error).not.toHaveProperty("stdout"); expect(error).not.toHaveProperty("cause");
});
it("preserves actual subprocess abort and rejects success after ownership is revoked", async () => {
  await linked(); const controller = new AbortController(); controller.abort();
  const runner = new OwnedMimoSnapshotGitRunner(workspace, () => {});
  const error = await runner.run({ command: "/usr/bin/git", args: ["rev-parse", "--verify", "HEAD"], cwd: workspace, abortSignal: controller.signal }).catch(e => e);
  expect(error).toMatchObject({ name: "AbortError", code: "ABORT_ERR", facts: { aborted: true, timedOut: false, budgetMs: 30000 } });
  expect(defaultSafeExecutionErrorClassifier(error).reason).toBe("user_abort");
  await expect(ownedMimoWorkspaceSnapshotter(new OwnedMimoSnapshotGitRunner(workspace, () => {}))
    .capture({ workspacePath: workspace, abortSignal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  await expect(ownedMimoWorkspaceAccess(new OwnedMimoSnapshotGitRunner(workspace, () => {}))
    .assertGitWorkspace({ workspacePath: workspace, abortSignal: controller.signal })).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
  let checks = 0;
  const revoked = new OwnedMimoSnapshotGitRunner(workspace, () => { if (++checks === 2) throw Error("TEST owner revoked"); });
  await expect(revoked.run({ command: "/usr/bin/git", args: ["rev-parse", "--verify", "HEAD"], cwd: workspace })).rejects.toThrow("TEST owner revoked");
});
it("uses a finite 30s child budget, classifies timeout and never inherits ambient secret/config fields", async () => {
  vi.stubEnv("TEST_SECRET_PAYLOAD", "TEST-never-child-env"); vi.stubEnv("GIT_CONFIG_COUNT", "99");
  boundary.failure = Object.assign(Error("TEST raw secret"), { code: null, killed: true, signal: "SIGTERM", stderr: "fatal: Permission denied TEST-secret\n", stdout: "TEST-secret" });
  vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(31000);
  const runner = new OwnedMimoSnapshotGitRunner(workspace, () => {});
  const error = await runner.run({ command: "/usr/bin/git", args: ["status", "--porcelain", "--untracked-files=all"], cwd: workspace }).catch(e => e);
  expect(defaultSafeExecutionErrorClassifier(error).reason).toBe("task_timeout");
  expect(error.facts).toEqual({ exitCode: null, signal: "SIGTERM", killed: true, aborted: false, timedOut: true, elapsedMs: 31000, budgetMs: 30000, stderrCategory: "permission" });
  expect(JSON.stringify(error)).not.toContain("TEST-secret"); expect(error.message).not.toContain("TEST raw");
  expect(boundary.options?.timeout).toBe(30000);
  const childEnv = boundary.options?.env as Record<string, unknown>;
  expect([childEnv.GIT_CONFIG_COUNT, childEnv.GIT_CONFIG_NOSYSTEM, childEnv.GIT_NO_LAZY_FETCH, childEnv.GIT_OPTIONAL_LOCKS]).toEqual(["0", "1", "1", "0"]);
  expect(Object.hasOwn(childEnv, "TEST_SECRET_PAYLOAD")).toBe(false); expect(Object.hasOwn(childEnv, "GIT_DIR")).toBe(false);
});

it("observes only initial access/snapshot while separating real Git from unchanged admission checks", async () => {
  await linked();
  const observations: MimoSnapshotTiming[] = [], guard = vi.fn(() => {
    const until = performance.now() + 1; while (performance.now() < until) { /* TEST admission cost */ }
    return { admissionAuthorityElapsedMs: 0.4, admissionArtifactElapsedMs: 0.3, admissionExecutableElapsedMs: 0.1, admissionAuthorityServiceElapsedMs: 0.2, admissionAuthorityScalarWitnessElapsedMs: 0.15, admissionAuthorityPairedPinElapsedMs: 0.05, admissionAuthorityScalarTargetQueryElapsedMs: 0.1, admissionAuthorityPairedTargetQueryElapsedMs: 0.03 };
  });
  const runner = new OwnedMimoSnapshotGitRunner(workspace, guard, timing => observations.push(timing));
  const access = ownedMimoWorkspaceAccess(runner), snapshot = ownedMimoWorkspaceSnapshotter(runner);
  await access.assertGitWorkspace({ workspacePath: workspace });
  expect(await snapshot.capture({ workspacePath: workspace })).toMatchObject({ mode: "git", dirty: false });
  expect(guard).toHaveBeenCalledTimes(24);
  expect(observations.map(t => [t.scope, t.outcome, t.admissionCount, t.successfulGitCount]))
    .toEqual([["initial_access", "completed", 4, 1], ["initial_snapshot", "completed", 20, 9]]);
  for (const timing of observations) {
    expect(Object.isFrozen(timing)).toBe(true);
    expect(timing.admissionElapsedMs).toBeGreaterThanOrEqual(timing.admissionCount);
    expect(timing.successfulGitElapsedMs).toBeGreaterThan(0);
    expect(timing.elapsedMs).toBeGreaterThanOrEqual(timing.admissionElapsedMs + timing.successfulGitElapsedMs);
    expect(timing.admissionAuthorityElapsedMs).toBeCloseTo(timing.admissionCount * 0.4);
    expect(timing.admissionArtifactElapsedMs).toBeCloseTo(timing.admissionCount * 0.3);
    expect(timing.admissionExecutableElapsedMs).toBeCloseTo(timing.admissionCount * 0.1);
    expect(timing.admissionAuthorityServiceElapsedMs).toBeCloseTo(timing.admissionCount * 0.2);
    expect(timing.admissionAuthorityScalarWitnessElapsedMs).toBeCloseTo(timing.admissionCount * 0.15);
    expect(timing.admissionAuthorityPairedPinElapsedMs).toBeCloseTo(timing.admissionCount * 0.05);
    expect(timing.admissionAuthorityScalarTargetQueryElapsedMs).toBeCloseTo(timing.admissionCount * 0.1);
    expect(timing.admissionAuthorityPairedTargetQueryElapsedMs).toBeCloseTo(timing.admissionCount * 0.03);
    // Inclusive service time is already inside authority, not an extra outer phase.
    expect(timing.admissionAuthorityServiceElapsedMs).toBeLessThanOrEqual(timing.admissionAuthorityElapsedMs!);
    expect(Object.keys(timing).sort()).toEqual(["scope", "outcome", "elapsedMs", "admissionCount", "admissionElapsedMs", "successfulGitCount", "successfulGitElapsedMs", "admissionAuthorityElapsedMs", "admissionArtifactElapsedMs", "admissionExecutableElapsedMs", "admissionAuthorityServiceElapsedMs", "admissionAuthorityScalarWitnessElapsedMs", "admissionAuthorityPairedPinElapsedMs", "admissionAuthorityScalarTargetQueryElapsedMs", "admissionAuthorityPairedTargetQueryElapsedMs"].sort());
  }
  expect(JSON.stringify(observations)).not.toContain(workspace);
  await access.assertGitWorkspace({ workspacePath: workspace }); await snapshot.capture({ workspacePath: workspace });
  expect(guard).toHaveBeenCalledTimes(48); expect(observations).toHaveLength(2);
});

it("drops invalid admission parts without invoking getters or proxy traps", async () => {
  let invoked = 0;
  const valid = { admissionAuthorityElapsedMs: 0, admissionArtifactElapsedMs: 0, admissionExecutableElapsedMs: 0, admissionAuthorityServiceElapsedMs: 0 };
  const getter = { ...valid }; Object.defineProperty(getter, "admissionArtifactElapsedMs", { get: () => { invoked++; throw Error("TEST private"); } });
  const proxy = new Proxy(valid, { getOwnPropertyDescriptor: () => { invoked++; throw Error("TEST private"); } });
  for (const value of [getter, proxy, { ...valid, admissionAuthorityElapsedMs: NaN }, { ...valid, admissionArtifactElapsedMs: -1 }, { ...valid, admissionExecutableElapsedMs: Infinity }, { ...valid, admissionAuthorityElapsedMs: 86_400_001 }]) {
    const seen: MimoSnapshotTiming[] = [], runner = new OwnedMimoSnapshotGitRunner(workspace, () => value, t => seen.push(t));
    await expect(runner.observeInitial(MimoSnapshotTimingScope.InitialAccess, async () => { runner.assertHealthy(); return 7; })).resolves.toBe(7);
    expect(seen).toHaveLength(1); expect(seen[0]).not.toHaveProperty("admissionAuthorityElapsedMs");
    expect(seen[0]).not.toHaveProperty("admissionAuthorityScalarWitnessElapsedMs");
    expect(seen[0]).not.toHaveProperty("admissionAuthorityPairedPinElapsedMs");
  }
  expect(invoked).toBe(0);
  const serviceGetter = { ...valid }; Object.defineProperty(serviceGetter, "admissionAuthorityServiceElapsedMs", { get: () => { invoked++; throw Error("TEST private service"); } });
  const legacy = { admissionAuthorityElapsedMs: 0, admissionArtifactElapsedMs: 0, admissionExecutableElapsedMs: 0 };
  for (const value of [legacy, serviceGetter, { ...valid, admissionAuthorityServiceElapsedMs: 1 }, { ...valid, admissionAuthorityServiceElapsedMs: NaN }]) {
    const seen: MimoSnapshotTiming[] = [], runner = new OwnedMimoSnapshotGitRunner(workspace, () => value, timing => seen.push(timing));
    await runner.observeInitial(MimoSnapshotTimingScope.InitialAccess, async () => { runner.assertHealthy(); runner.assertHealthy(); });
    expect(seen[0]).toMatchObject({ admissionAuthorityElapsedMs: 0, admissionArtifactElapsedMs: 0, admissionExecutableElapsedMs: 0 });
    expect(seen[0]).not.toHaveProperty("admissionAuthorityServiceElapsedMs");
  }
  expect(invoked).toBe(0);
});

it("omits each incomplete or hostile witness metric independently without changing guards", async () => {
  let invoked = 0;
  for (const key of ["admissionAuthorityScalarWitnessElapsedMs", "admissionAuthorityPairedPinElapsedMs"] as const) {
    const other = key === "admissionAuthorityScalarWitnessElapsedMs" ? "admissionAuthorityPairedPinElapsedMs" : "admissionAuthorityScalarWitnessElapsedMs";
    const valid = { admissionAuthorityElapsedMs: 1, admissionArtifactElapsedMs: 0, admissionExecutableElapsedMs: 0, [other]: 0.2 };
    const getter = { ...valid }; Object.defineProperty(getter, key, { get: () => { invoked++; throw Error("TEST private witness"); } });
    for (const bad of [undefined, NaN, -1, Infinity, 2, getter]) {
      let calls = 0; const seen: MimoSnapshotTiming[] = [];
      const runner = new OwnedMimoSnapshotGitRunner(workspace, () => {
        calls++; const until = performance.now() + 2; while (performance.now() < until) { /* TEST guard */ }
        return calls === 1 ? { ...valid, [key]: 0.2 } : bad === getter ? getter : { ...valid, [key]: bad };
      }, timing => seen.push(timing));
      await expect(runner.observeInitial(MimoSnapshotTimingScope.InitialAccess, async () => { runner.assertHealthy(); runner.assertHealthy(); return 7; })).resolves.toBe(7);
      expect(calls).toBe(2); expect(seen[0]).not.toHaveProperty(key);
      expect(seen[0]?.[other]).toBeCloseTo(0.4);
      expect(seen[0]?.admissionAuthorityElapsedMs).toBe(2);
    }
  }
  expect(invoked).toBe(0);
});

it("omits incomplete query children independently and requires their matching whole witness", async () => {
  const keys = ["admissionAuthorityScalarTargetQueryElapsedMs", "admissionAuthorityPairedTargetQueryElapsedMs"] as const;
  let invoked = 0;
  for (const key of keys) {
    const parent = key === keys[0] ? "admissionAuthorityScalarWitnessElapsedMs" : "admissionAuthorityPairedPinElapsedMs";
    const other = key === keys[0] ? keys[1] : keys[0];
    const valid = { admissionAuthorityElapsedMs: 1, admissionArtifactElapsedMs: 0, admissionExecutableElapsedMs: 0,
      admissionAuthorityScalarWitnessElapsedMs: 0.2, admissionAuthorityPairedPinElapsedMs: 0.2, [other]: 0.1 };
    const getter = { ...valid }; Object.defineProperty(getter, key, { get: () => { invoked++; throw Error("TEST private query"); } });
    const proxy = new Proxy({ ...valid, [key]: 0.1 }, { getOwnPropertyDescriptor: () => { invoked++; throw Error("TEST proxy"); } });
    const parentGetter = { ...valid, [key]: 0.1 }; Object.defineProperty(parentGetter, parent, { get: () => { invoked++; throw Error("TEST parent"); } });
    const bad = [valid, getter, proxy, parentGetter, ...[NaN, -1, Infinity, 0.3].map(v => ({ ...valid, [key]: v })),
      { ...valid, [key]: 0.1, [parent]: undefined }, { ...valid, [key]: 0.1, [parent]: NaN }];
    for (const second of bad) {
      const seen: MimoSnapshotTiming[] = []; let calls = 0;
      const runner = new OwnedMimoSnapshotGitRunner(workspace, () => {
        const until = performance.now() + 2; while (performance.now() < until) { /* TEST guard */ }
        return ++calls === 1 ? { ...valid, [key]: 0.1 } : second;
      }, timing => seen.push(timing));
      await expect(runner.observeInitial(MimoSnapshotTimingScope.InitialAccess, async () => {
        runner.assertHealthy(); runner.assertHealthy(); return 7;
      })).resolves.toBe(7);
      expect(calls).toBe(2); expect(seen[0]).not.toHaveProperty(key);
      if (second !== proxy) { expect(seen[0]?.[other]).toBeCloseTo(0.2); expect(seen[0]?.admissionAuthorityElapsedMs).toBe(2); }
      else expect(seen[0]).not.toHaveProperty("admissionAuthorityElapsedMs");
    }
  }
  expect(invoked).toBe(0);
});

it("phase clocks and observers never replace the actual operation result or thrown identity", () => {
  const result = {}, original = Error("TEST exact refusal"), observe = vi.fn(() => { throw Error("TEST observer"); });
  const assertOriginalThrown = (): void => {
    let caught: unknown;
    try { researchAdmissionMeasure(() => { throw original; }, observe); } catch (error) { caught = error; }
    expect(caught).toBe(original);
  };
  expect(researchAdmissionMeasure(() => result, observe)).toBe(result);
  assertOriginalThrown();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => { throw Error("TEST clock"); });
  try {
    observe.mockClear(); expect(researchAdmissionMeasure(() => result, observe)).toBe(result);
    assertOriginalThrown();
    expect(observe).not.toHaveBeenCalled();
    for (const value of [NaN, Infinity]) {
      clock.mockReturnValue(value);
      expect(researchAdmissionMeasure(() => result, observe)).toBe(result);
      assertOriginalThrown();
      expect(observe).not.toHaveBeenCalled();
    }
  } finally { clock.mockRestore(); }
});

it("throwing observers preserve success, actual abort and sticky ownership failure", async () => {
  await linked();
  const observer = vi.fn(() => { throw Error("TEST observation unavailable"); });
  const runner = new OwnedMimoSnapshotGitRunner(workspace, () => {}, observer);
  await expect(ownedMimoWorkspaceAccess(runner).assertGitWorkspace({ workspacePath: workspace })).resolves.toBeUndefined();
  const controller = new AbortController(); controller.abort();
  await expect(ownedMimoWorkspaceSnapshotter(runner).capture({ workspacePath: workspace, abortSignal: controller.signal }))
    .rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
  expect(observer.mock.calls).toHaveLength(2);
  const refused = Error("TEST original admission refusal");
  const denied = new OwnedMimoSnapshotGitRunner(workspace, () => { throw refused; }, observer);
  await expect(ownedMimoWorkspaceAccess(denied).assertGitWorkspace({ workspacePath: workspace })).rejects.toBe(refused);
  await expect(ownedMimoWorkspaceAccess(denied).assertGitWorkspace({ workspacePath: workspace })).rejects.toBe(refused);
});

it("suppresses staggered same-scope overlap and later snapshot timing without changing any result", async () => {
  const observer = vi.fn(), runner = new OwnedMimoSnapshotGitRunner(workspace, () => {}, observer);
  let release!: () => void, releaseSecond!: () => void;
  const first = runner.observeInitial(MimoSnapshotTimingScope.InitialAccess, async () => {
    runner.assertHealthy(); await new Promise<void>(resolve => { release = resolve; }); return "TEST first";
  });
  const second = runner.observeInitial(MimoSnapshotTimingScope.InitialAccess, async () => {
    runner.assertHealthy(); await new Promise<void>(resolve => { releaseSecond = resolve; });
    runner.assertHealthy(); return "TEST second";
  });
  release(); await expect(first).resolves.toBe("TEST first");
  await expect(runner.observeInitial(MimoSnapshotTimingScope.InitialSnapshot, async () => {
    runner.assertHealthy(); releaseSecond(); await second; return "TEST third";
  })).resolves.toBe("TEST third");
  await expect(second).resolves.toBe("TEST second"); expect(observer).not.toHaveBeenCalled();
});
