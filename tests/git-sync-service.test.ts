import { describe, expect, it, vi } from "vitest";

import { ConflictResolutionError } from "../src/conflict-resolver";
import { GitCommandError } from "../src/git-command-runner";
import { GitSyncService } from "../src/git-sync-service";
import { DEFAULT_SETTINGS, type GitRunOptions, type RepositoryInspection } from "../src/types";

class FakeRunner {
  history: Array<{ args: string[]; options?: GitRunOptions }> = [];
  inspection: RepositoryInspection = {
    rootPath: "/vault",
    currentBranch: "main",
    detectedRemoteUrl: "https://github.com/octocat/repo.git",
  };

  constructor(
    private readonly handler: (
      args: string[],
      options?: GitRunOptions,
    ) => Promise<{ stdout?: string; stderr?: string }> | { stdout?: string; stderr?: string },
  ) {}

  inspectRepository(): Promise<RepositoryInspection> {
    return Promise.resolve(this.inspection);
  }

  async run(args: string[], options?: GitRunOptions): Promise<{ stdout: string; stderr: string }> {
    this.history.push({ args, options });
    const result = await this.handler(args, options);
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  }
}

describe("git sync service", () => {
  it("commits local changes before fetch, merge, and push", async () => {
    const events: string[] = [];
    const runner = new FakeRunner((args) => {
      if (args[0] === "status") {
        return { stdout: " M note.md\n" };
      }
      return {};
    });

    const service = new GitSyncService({
      runner,
      conflictResolver: {
        resolveFile: vi.fn(() => Promise.resolve()),
      },
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        githubUsername: "octocat",
        githubToken: "token",
        remoteUrl: "https://github.com/octocat/repo.git",
        branch: "main",
      }),
      onEvent: (event) => {
        events.push(`${event.type}:${event.message}`);
      },
      now: () => new Date(2026, 2, 31, 12, 34, 56),
    });

    const result = await service.sync();

    expect(result.commitCreated).toBe(true);
    expect(result.mergeResolved).toBe(false);
    expect(result.pushed).toBe(true);
    expect(events.some((event) => event.startsWith("commit:"))).toBe(true);
    expect(events.some((event) => event.startsWith("push:"))).toBe(true);
    expect(runner.history.map((entry) => entry.args[0])).toEqual([
      "status",
      "status",
      "add",
      "commit",
      "fetch",
      "merge",
      "push",
    ]);
    const commitEntry = runner.history.find((entry) => entry.args[0] === "commit" && entry.args[1] === "-m");
    expect(commitEntry?.args[2]).toBe("2026-03-31T10:34:56.000Z-octocat");
  });

  it("skips pushing when auto-push is disabled", async () => {
    const events: string[] = [];
    const runner = new FakeRunner((args) => {
      if (args[0] === "status") {
        return { stdout: " M note.md\n" };
      }
      return {};
    });

    const service = new GitSyncService({
      runner,
      conflictResolver: {
        resolveFile: vi.fn(() => Promise.resolve()),
      },
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        autoPush: false,
        githubUsername: "octocat",
        githubToken: "token",
        remoteUrl: "https://github.com/octocat/repo.git",
        branch: "main",
      }),
      onEvent: (event) => {
        events.push(`${event.type}:${event.message}`);
      },
      now: () => new Date(2026, 2, 31, 12, 34, 56),
    });

    const result = await service.sync();

    expect(result.commitCreated).toBe(true);
    expect(result.mergeResolved).toBe(false);
    expect(result.pushed).toBe(false);
    expect(result.message).toContain("Auto-push is disabled, so remote updates were not pushed.");
    expect(events.some((event) => event.startsWith("commit:"))).toBe(true);
    expect(events.some((event) => event.startsWith("push:"))).toBe(false);
    expect(runner.history.map((entry) => entry.args[0])).toEqual([
      "status",
      "status",
      "add",
      "commit",
      "fetch",
      "merge",
    ]);
  });

  it("supports the user-requested fileName/date/userName commit template", async () => {
    const runner = new FakeRunner((args) => {
      if (args[0] === "status") {
        return { stdout: " M Life Admin.md\n" };
      }
      return {};
    });

    const service = new GitSyncService({
      runner,
      conflictResolver: {
        resolveFile: vi.fn(() => Promise.resolve()),
      },
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        commitMessageTemplate: "{{fileName}}-{{datetime}}-{{userName}}",
        githubUsername: "octocat",
        githubToken: "token",
        remoteUrl: "https://github.com/octocat/repo.git",
        branch: "main",
      }),
      now: () => new Date("2026-03-31T19:10:00.000Z"),
    });

    await service.sync();

    const commitEntry = runner.history.find((entry) => entry.args[0] === "commit" && entry.args[1] === "-m");
    expect(commitEntry?.args[2]).toBe("Life Admin-2026-03-31T19:10:00.000Z-octocat");
  });

  it("supports the lowercase filename placeholder alias", async () => {
    const runner = new FakeRunner((args) => {
      if (args[0] === "status") {
        return { stdout: " M Life Admin.md\n" };
      }
      return {};
    });

    const service = new GitSyncService({
      runner,
      conflictResolver: {
        resolveFile: vi.fn(() => Promise.resolve()),
      },
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        commitMessageTemplate: "{{filename}}-{{datetime}}-{{userName}}",
        githubUsername: "octocat",
        githubToken: "token",
        remoteUrl: "https://github.com/octocat/repo.git",
        branch: "main",
      }),
      now: () => new Date("2026-03-31T19:10:00.000Z"),
    });

    await service.sync();

    const commitEntry = runner.history.find((entry) => entry.args[0] === "commit" && entry.args[1] === "-m");
    expect(commitEntry?.args[2]).toBe("Life Admin-2026-03-31T19:10:00.000Z-octocat");
  });

  it("resolves Markdown conflicts and completes the merge commit", async () => {
    const resolver = {
      resolveFile: vi.fn(() => Promise.resolve()),
    };
    const events: string[] = [];
    const runner = new FakeRunner((args) => {
      if (args[0] === "status") {
        return { stdout: "" };
      }
      if (args[0] === "merge" && args[1] === "--no-edit") {
        throw new Error("conflict");
      }
      if (args[0] === "diff") {
        return { stdout: "note.md\n" };
      }
      return {};
    });

    const service = new GitSyncService({
      runner,
      conflictResolver: resolver,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        githubUsername: "octocat",
        githubToken: "token",
        remoteUrl: "https://github.com/octocat/repo.git",
        branch: "main",
      }),
      onEvent: (event) => {
        events.push(event.type);
      },
    });

    const result = await service.sync();

    expect(result.mergeResolved).toBe(true);
    expect(events).toContain("merge");
    expect(resolver.resolveFile).toHaveBeenCalledWith("note.md", expect.any(Date));
    expect(runner.history.map((entry) => entry.args.join(" "))).toContain("commit --no-edit");
  });

  it("fails when auto-commit is disabled and the repo is dirty", async () => {
    const runner = new FakeRunner((args) => {
      if (args[0] === "status") {
        return { stdout: " M note.md\n" };
      }
      return {};
    });

    const service = new GitSyncService({
      runner,
      conflictResolver: {
        resolveFile: vi.fn(() => Promise.resolve()),
      },
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        autoCommit: false,
        githubUsername: "octocat",
        githubToken: "token",
        remoteUrl: "https://github.com/octocat/repo.git",
        branch: "main",
      }),
    });

    await expect(service.sync()).rejects.toThrow("auto-commit is disabled");
  });

  it("aborts when a conflict cannot be preserved automatically", async () => {
    const resolver = {
      resolveFile: vi.fn(() => Promise.reject(new ConflictResolutionError("Unsupported file: canvas.canvas"))),
    };
    const runner = new FakeRunner((args) => {
      if (args[0] === "status") {
        return { stdout: "" };
      }
      if (args[0] === "merge" && args[1] === "--no-edit") {
        throw new Error("conflict");
      }
      if (args[0] === "diff") {
        return { stdout: "canvas.canvas\n" };
      }
      return {};
    });

    const service = new GitSyncService({
      runner,
      conflictResolver: resolver,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        githubUsername: "octocat",
        githubToken: "token",
        remoteUrl: "https://github.com/octocat/repo.git",
        branch: "main",
      }),
    });

    await expect(service.sync()).rejects.toThrow("Unsupported file: canvas.canvas");
    expect(runner.history.map((entry) => entry.args.join(" "))).toContain("merge --abort");
  });

  it("surfaces authentication failures with an actionable message", async () => {
    const runner = new FakeRunner((args) => {
      if (args[0] === "status") {
        return { stdout: "" };
      }
      if (args[0] === "fetch") {
        throw new GitCommandError(args, "", "remote: Authentication failed", 128, "remote: Authentication failed");
      }
      return {};
    });

    const service = new GitSyncService({
      runner,
      conflictResolver: {
        resolveFile: vi.fn(() => Promise.resolve()),
      },
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        githubUsername: "octocat",
        githubToken: "token",
        remoteUrl: "https://github.com/octocat/repo.git",
        branch: "main",
      }),
    });

    await expect(service.sync()).rejects.toThrow("GitHub authentication failed");
  });
});
