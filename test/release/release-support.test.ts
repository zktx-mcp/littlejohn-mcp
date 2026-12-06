import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { relative, resolve, sep } from "node:path";

import ts from "typescript";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertLoopbackPortAvailable,
  assertSupportedNode,
  assertExactFileBytes,
  assertExactPaths,
  canonicalRelativePath,
  collectRegularFiles,
  copyRepositorySource,
  parsePackOutput,
  runCommand,
  stageVerifiedTarball,
} from "../../scripts/release/release-support.mjs";
import {
  parseReleasePackageIdentity,
} from "../../scripts/release/package-audit.mjs";

const directories: string[] = [];
const typeLinkedReleaseModules = [
  "child-process-lifecycle",
  "fake-rpc",
  "package-audit",
  "packaged-integration",
  "packaged-owner-worker-source",
  "publication-contract",
  "publish-release",
  "release-support",
] as const;

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("release verification support", () => {
  it("enforces the development-tool Node range independently from runtime consumers", () => {
    for (const version of [
      "22.13.0",
      "22.99.0",
      "24.0.0",
      "25.0.0",
    ]) expect(() => assertSupportedNode(version)).not.toThrow();
    for (const version of [
      "20.19.0",
      "22.12.99",
      "23.0.0",
      "23.99.99",
      "v22.13.0",
      "22.13",
      "22.13.0-pre",
      "22.013.0",
      "",
    ]) expect(() => assertSupportedNode(version)).toThrow(
      "Release verification requires Node.js 22.13.0",
    );
  });

  it("declares every release-tool export alongside its implementation", async () => {
    for (const moduleName of typeLinkedReleaseModules) {
      const [implementation, declaration] = await Promise.all([
        readFile(resolve("scripts/release", `${moduleName}.mjs`), "utf8"),
        readFile(resolve("scripts/release", `${moduleName}.d.mts`), "utf8"),
      ]);
      const implementationExports = [...implementation.matchAll(
        /\bexport\s+(?:class|const|function|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gu,
      )].map((match) => match[1]).sort();
      const declarationExports = [...declaration.matchAll(
        /\bexport\s+(?:declare\s+)?(?:class|const|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gu,
      )].map((match) => match[1]).sort();
      expect(implementation).not.toMatch(/\bexport\s*(?:\{|default\b)/u);
      expect(implementationExports).toEqual(declarationExports);
    }
  });

  it("derives the installed package path from one package identity", () => {
    expect(parseReleasePackageIdentity({
      name: "littlejohn-mcp",
      version: "0.1.0",
    })).toEqual({
      name: "littlejohn-mcp",
      version: "0.1.0",
      installRelativePath: "node_modules/littlejohn-mcp",
    });
    expect(parseReleasePackageIdentity({
      name: "@zktx.io/littlejohn-mcp",
      version: "1.0.0-next.1",
    })).toEqual({
      name: "@zktx.io/littlejohn-mcp",
      version: "1.0.0-next.1",
      installRelativePath: "node_modules/@zktx.io/littlejohn-mcp",
    });
    for (const invalid of [
      null,
      {},
      { name: "../escape", version: "1.0.0" },
      { name: "@scope", version: "1.0.0" },
      { name: "scope/name", version: "1.0.0" },
      { name: "littlejohn-mcp", version: "" },
      { name: "littlejohn-mcp", version: "1.0.0\nforged" },
    ]) expect(() => parseReleasePackageIdentity(invalid)).toThrow();
    expect(() => parseReleasePackageIdentity(Object.defineProperty({}, "name", {
      get: () => { throw new Error("secret getter"); },
    }))).toThrow("identity");
  });

  it("accepts only canonical relative package paths", () => {
    expect(canonicalRelativePath("dist/runtime/index.js")).toBe("dist/runtime/index.js");
    for (const value of [
      "",
      "/absolute",
      "trailing/",
      "double//segment",
      "./relative",
      "../escape",
      "dist/../escape",
      "dist\\runtime.js",
      "dist/\0runtime.js",
    ]) expect(() => canonicalRelativePath(value)).toThrow();
  });

  it("strictly parses one npm package record and rejects duplicate or hostile paths", () => {
    const valid = Buffer.from(JSON.stringify([{
      filename: "littlejohn-mcp-0.1.0.tgz",
      files: [{ path: "package.json" }, { path: "dist/cli.js" }],
    }]));
    expect(parsePackOutput(valid)).toEqual({
      filename: "littlejohn-mcp-0.1.0.tgz",
      paths: ["dist/cli.js", "package.json"],
    });

    for (const invalid of [
      Buffer.from("not-json"),
      Buffer.from("[]"),
      Buffer.from(JSON.stringify([{}, {}])),
      Buffer.from(JSON.stringify([{ filename: "../escape.tgz", files: [] }])),
      Buffer.from(JSON.stringify([{
        filename: "package.tgz",
        files: [{ path: "dist/cli.js" }, { path: "dist/cli.js" }],
      }])),
      Buffer.from(JSON.stringify([{
        filename: "package.tgz",
        files: [{ path: "../escape" }],
      }])),
    ]) expect(() => parsePackOutput(invalid)).toThrow();
  });

  it("rejects symbolic links and special entries in extracted package trees", async () => {
    const root = resolve(tmpdir(), `littlejohn-release-tree-${process.pid}-${directories.length}`);
    directories.push(root);
    await mkdir(resolve(root, "dist"), { recursive: true });
    await writeFile(resolve(root, "dist/cli.js"), "export {};\n");
    expect(await collectRegularFiles(root)).toEqual(["dist/cli.js"]);
    await symlink(resolve(root, "dist/cli.js"), resolve(root, "dist/alias.js"));
    await expect(collectRegularFiles(root)).rejects.toThrow("regular directories and files");
  });

  it("compares complete file sets instead of subset membership", () => {
    expect(() => assertExactPaths(["a", "b"], ["b", "a"], "test")).not.toThrow();
    expect(() => assertExactPaths(["a"], ["a", "b"], "test")).toThrow();
    expect(() => assertExactPaths(["a", "b"], ["a"], "test")).toThrow();
  });

  it("compares packaged file bytes directly with their source", async () => {
    const root = resolve(tmpdir(), `littlejohn-release-bytes-${process.pid}-${directories.length}`);
    directories.push(root);
    const source = resolve(root, "source");
    const candidate = resolve(root, "candidate");
    await Promise.all([
      mkdir(resolve(source, "dist"), { recursive: true }),
      mkdir(resolve(candidate, "dist"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(resolve(source, "dist/cli.js"), "source bytes\n"),
      writeFile(resolve(candidate, "dist/cli.js"), "source bytes\n"),
    ]);
    await expect(assertExactFileBytes(source, candidate, ["dist/cli.js"], "test package"))
      .resolves.toBeUndefined();
    await writeFile(resolve(candidate, "dist/cli.js"), "changed bytes\n");
    await expect(assertExactFileBytes(source, candidate, ["dist/cli.js"], "test package"))
      .rejects.toThrow("differs from its source");
    await expect(assertExactFileBytes(source, candidate, ["../escape"], "test package"))
      .rejects.toThrow("canonical relative path");
  });

  it("stages the verified tarball as one private regular file", async () => {
    const root = resolve(tmpdir(), `littlejohn-release-output-${process.pid}-${directories.length}`);
    directories.push(root);
    const source = resolve(root, "source.tgz");
    const target = resolve(root, "nested", "verified.tgz");
    await mkdir(root, { recursive: true });
    await writeFile(source, "verified-package");
    await expect(stageVerifiedTarball(source, "relative.tgz")).rejects.toThrow("absolute");
    await expect(stageVerifiedTarball(source, source)).rejects.toThrow("differ");
    await expect(stageVerifiedTarball(source, target)).resolves.toBe(target);
    expect(await readFile(target, "utf8")).toBe("verified-package");
    const details = await lstat(target);
    expect(details.isFile()).toBe(true);
    expect(details.isSymbolicLink()).toBe(false);
    if (process.platform !== "win32") expect(details.mode & 0o777).toBe(0o600);
  });

  it("copies the current worktree while preserving additions and excluding tracked deletions", async () => {
    const root = resolve(tmpdir(), `littlejohn-release-copy-${process.pid}-${directories.length}`);
    directories.push(root);
    const repository = resolve(root, "repository");
    const destination = resolve(root, "copy");
    const stagedDestination = resolve(root, "staged-copy");
    await mkdir(repository, { recursive: true });
    await Promise.all([
      writeFile(resolve(repository, ".gitignore"), "ignored.txt\n"),
      writeFile(resolve(repository, "tracked.txt"), "tracked\n"),
      writeFile(resolve(repository, "deleted.txt"), "deleted\n"),
      writeFile(resolve(repository, "rename-old.txt"), "renamed\n"),
    ]);
    await runCommand("git", ["init", "--quiet"], {
      cwd: repository,
      output: "capture",
    });
    await runCommand("git", ["add", "."], {
      cwd: repository,
      output: "capture",
    });
    await Promise.all([
      unlink(resolve(repository, "deleted.txt")),
      rename(
        resolve(repository, "rename-old.txt"),
        resolve(repository, "rename-new.txt"),
      ),
      writeFile(resolve(repository, "tracked.txt"), "modified\n"),
      writeFile(resolve(repository, "untracked.txt"), "untracked\n"),
      writeFile(resolve(repository, "ignored.txt"), "ignored\n"),
    ]);

    await expect(copyRepositorySource(repository, destination)).resolves.toEqual([
      ".gitignore",
      "rename-new.txt",
      "tracked.txt",
      "untracked.txt",
    ]);
    await expect(readFile(resolve(destination, "tracked.txt"), "utf8"))
      .resolves.toBe("modified\n");
    await expect(readFile(resolve(destination, "rename-new.txt"), "utf8"))
      .resolves.toBe("renamed\n");
    await expect(readFile(resolve(destination, "untracked.txt"), "utf8"))
      .resolves.toBe("untracked\n");
    await expect(lstat(resolve(destination, "deleted.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(lstat(resolve(destination, "rename-old.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(lstat(resolve(destination, "ignored.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    await runCommand("git", ["add", "--all"], {
      cwd: repository,
      output: "capture",
    });
    await expect(copyRepositorySource(repository, stagedDestination)).resolves.toEqual([
      ".gitignore",
      "rename-new.txt",
      "tracked.txt",
      "untracked.txt",
    ]);
    await expect(readFile(resolve(stagedDestination, "tracked.txt"), "utf8"))
      .resolves.toBe("modified\n");
  });

  it("rejects tracked replacements and untracked additions that are symbolic links", async () => {
    for (const tracked of [true, false]) {
      const root = resolve(
        tmpdir(),
        `littlejohn-release-link-${tracked ? "tracked" : "untracked"}-${process.pid}-${directories.length}`,
      );
      directories.push(root);
      const repository = resolve(root, "repository");
      const destination = resolve(root, "copy");
      const link = resolve(repository, "link.txt");
      await mkdir(repository, { recursive: true });
      await Promise.all([
        writeFile(resolve(repository, "target.txt"), "target\n"),
        ...(tracked ? [writeFile(link, "tracked\n")] : []),
      ]);
      await runCommand("git", ["init", "--quiet"], {
        cwd: repository,
        output: "capture",
      });
      await runCommand("git", ["add", "."], {
        cwd: repository,
        output: "capture",
      });
      if (tracked) await unlink(link);
      await symlink(resolve(repository, "target.txt"), link);

      await expect(copyRepositorySource(repository, destination))
        .rejects.toThrow("regular file");
    }
  });


  it("refuses an occupied loopback port with the runtime maintenance procedure", async () => {
    const listen = async (port: number): Promise<Server> => {
      const server = createServer();
      await new Promise<void>((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolveListen());
      });
      return server;
    };
    const close = (server: Server) => new Promise<void>((resolveClose, reject) =>
      server.close((error) => error === undefined ? resolveClose() : reject(error)));
    const probe = await listen(0);
    const address = probe.address();
    await close(probe);
    if (address === null || typeof address === "string") throw new TypeError("The test port is unavailable.");
    const port = address.port;
    await expect(assertLoopbackPortAvailable(port)).resolves.toBeUndefined();
    const holder = await listen(port);
    try {
      await expect(assertLoopbackPortAvailable(port)).rejects.toThrow(new TypeError(
        `The Little John runtime endpoint http://127.0.0.1:${port} is in use. ` +
        "Quit the MCP clients that use Little John, confirm the backend with " +
        "`littlejohn-mcp runtime status`, stop it with `littlejohn-mcp runtime stop`, " +
        "and run the verification again.",
      ));
    } finally { await close(holder); }
    await expect(assertLoopbackPortAvailable(port)).resolves.toBeUndefined();
    for (const invalid of [0, 65536, 1.5]) {
      await expect(assertLoopbackPortAvailable(invalid)).rejects.toThrow(
        new TypeError("A loopback port must be an integer from 1 to 65535."));
    }
  });

  it("checks the production endpoint before the clean release install starts", async () => {
    const source = ts.createSourceFile("release-check.mjs", await readFile(resolve("scripts/release-check.mjs"), "utf8"),
      ts.ScriptTarget.Latest, true);
    const calls: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.push(node.expression.text);
      ts.forEachChild(node, visit);
    };
    visit(source);
    const precondition = calls.indexOf("assertProductionEndpointAvailable");
    expect(calls.filter((name) => name === "assertProductionEndpointAvailable")).toHaveLength(1);
    expect(precondition).toBeGreaterThanOrEqual(0);
    expect(precondition).toBeLessThan(calls.indexOf("prepareReleasePackage"));
  });

  it("declares exactly the test files that require the production endpoint in its test group", async () => {
    const config = ts.createSourceFile("vitest.config.ts", await readFile(resolve("vitest.config.ts"), "utf8"),
      ts.ScriptTarget.Latest, true);
    let declared: string[] | undefined;
    const visitConfig = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "productionEndpointTests" &&
          node.initializer !== undefined && ts.isArrayLiteralExpression(node.initializer)) {
        declared = node.initializer.elements.map((element) => {
          if (!ts.isStringLiteral(element)) throw new TypeError("The production-endpoint test list must be literal.");
          return element.text;
        });
      }
      ts.forEachChild(node, visitConfig);
    };
    visitConfig(config);
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(resolve("test"), { recursive: true, withFileTypes: true });
    const callers: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(?:ts|tsx|mts|mjs)$/u.test(entry.name)) continue;
      const path = resolve(entry.parentPath, entry.name);
      const parsed = ts.createSourceFile(path, await readFile(path, "utf8"), ts.ScriptTarget.Latest, true);
      let uses = false;
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text === "assertProductionEndpointAvailable" &&
            !ts.isImportSpecifier(node.parent)) uses = true;
        ts.forEachChild(node, visit);
      };
      visit(parsed);
      if (uses) callers.push(relative(resolve("."), path).split(sep).join("/"));
    }
    expect(declared).toBeDefined();
    expect([...callers].sort()).toEqual([...(declared ?? [])].sort());
    expect(callers.length).toBeGreaterThan(0);
  });
});
