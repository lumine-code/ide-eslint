const { describe, it, mock, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Task } = require("lumine");
const { execFile } = require("child_process");
const { installProjectESLint } = require("../../spec/helpers/project-eslint");

describe("ide-eslint project scans", () => {
  let main, rootPath, scanner, delegate, registration, callback, failTask, task;

  it("waits for the ignored-path snapshot even when no Git UI has loaded it", async (t) => {
    const filePath = path.join(rootPath, "one.js");
    delegate.isPathIgnored = mock.fn(() => false);
    let complete;
    let ready = false;
    const snapshot = new Promise((resolve) => {
      complete = resolve;
    });
    const ignored = mock.fn(() => ready);
    const repositoryForPathResult = {
      ensureStatusSnapshot: () => snapshot,
      isPathIgnoredCached: ignored,
    };
    t.mock.method(lumine.project, "repositoryForPath", async () => repositoryForPathResult);
    lumine.config.set("core.excludeVcsIgnoredPaths", false);
    assert.equal(await scanner.isIgnored(filePath), false);
    assert.equal(lumine.project.repositoryForPath.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(delegate.isPathIgnored), [[filePath]]);

    lumine.config.set("core.excludeVcsIgnoredPaths", true);
    const result = scanner.isIgnored(filePath);
    await flushMicrotasks();
    assert.equal(ignored.mock.callCount(), 0);
    ready = true;
    complete();
    assert.equal(await result, true);
    assert.deepEqual(globalThis.callArgs(ignored), [[filePath]]);
    assert.equal(delegate.isPathIgnored.mock.callCount(), 1);
  });

  beforeEach(async (t) => {
    main = (await lumine.packages.activatePackage("ide-eslint")).mainModule;
    rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-eslint-scan-"));
    fs.mkdirSync(path.join(rootPath, "nested"));
    fs.writeFileSync(path.join(rootPath, "one.js"), "const value = 1\n");
    fs.writeFileSync(path.join(rootPath, "nested", "two.js"), "const value = 2\n");
    lumine.project.setPaths([rootPath]);
    delegate = {
      setAllMessages: mock.fn(),
      dispose: mock.fn(),
    };
    registration = main.consumeLinterRegistry(() => delegate);
    delegate.setAllMessages.mock.resetCalls();
    scanner = main.ensureScanner();
    task = {
      on: mock.fn((name, handler) => {
        if (name === "ide-eslint:project-scan") callback = handler;
        if (name === "task:failed") failTask = handler;
      }),
      terminate: mock.fn(),
    };
    t.mock.method(Task, "once", () => task);
  });

  afterEach(async () => {
    registration.dispose();
    await lumine.packages.deactivatePackage("ide-eslint");
    fs.rmSync(rootPath, { recursive: true, force: true });
  });

  it("dispatches scans once from both application-menu and tree-view targets", (t) => {
    const workspace = lumine.views.getView(lumine.workspace);
    attachToDOM(workspace);
    const tree = document.createElement("div");
    tree.className = "tree-view";
    workspace.appendChild(tree);
    t.mock.method(scanner, "run", () => {});
    t.mock.method(scanner, "runSelected", () => {});
    main.consumeTreeViewSelection({ getSelectionSnapshot: () => ({ count: 1 }) });
    lumine.commands.dispatch(workspace, "ide-eslint:lint-projects");
    lumine.commands.dispatch(tree, "ide-eslint:lint-selected");
    assert.equal(scanner.run.mock.callCount(), 1);
    assert.equal(scanner.runSelected.mock.callCount(), 1);
    tree.remove();
  });

  it("keeps selected files once and uses the deepest project root", () => {
    const nested = path.join(rootPath, "nested");
    const outer = path.join(rootPath, "one.js");
    const inner = path.join(nested, "two.js");
    lumine.project.setPaths([rootPath, nested]);
    main.consumeTreeViewSelection({
      getSelectionSnapshot: () => ({ count: [outer, inner, inner, "missing", os.tmpdir()].length }),
      selectedPaths: () => [outer, inner, inner, "missing", os.tmpdir()],
    });
    assert.deepEqual(scanner.getSelectedScanItems(), [
      { projectPath: rootPath, targetPaths: [outer] },
      { projectPath: nested, targetPaths: [inner] },
    ]);
  });

  it("publishes scan results even when the file is already open", async () => {
    const filePath = path.join(rootPath, "one.js");
    await lumine.workspace.open(filePath);
    scanner.run();
    await callback({
      results: [
        {
          filePath,
          messages: [
            {
              line: 1,
              column: 1,
              endLine: 1,
              endColumn: 6,
              ruleId: "semi",
              severity: 2,
              message: "Missing semicolon.",
            },
          ],
        },
      ],
    });
    assert.equal(main.scanMessages.length, 1);
    assert.equal(delegate.setAllMessages.mock.calls.at(-1).arguments[0][0].location.file, filePath);
    assert.equal(scanner.scanning, false);
  });

  it("prevents duplicate concurrent scans and clears old messages after a clean scan", async () => {
    main.publishScanMessages([{ excerpt: "previous" }]);
    scanner.run();
    scanner.run();
    assert.equal(Task.once.mock.callCount(), 1);
    await callback({ results: [] });
    assert.deepEqual(main.scanMessages, []);
  });

  it("warns about an empty tree selection", (t) => {
    t.mock.method(lumine.notifications, "addWarning", () => {});
    scanner.runSelected();
    assert.equal(Task.once.mock.callCount(), 0);
    assert.notEqual(lumine.notifications.addWarning.mock.callCount(), 0);
  });

  it("uses the registry's path policy when publishing ESLint results", async () => {
    const ignoredPath = path.join(rootPath, ".hidden", "one.js");
    const includedPath = path.join(rootPath, "nested", "two.js");
    lumine.config.set("core.excludeVcsIgnoredPaths", false);
    delegate.isPathIgnored = mock.fn((filePath) => filePath === ignoredPath);
    scanner.run();
    await callback({
      results: [ignoredPath, includedPath].map((filePath) => ({
        filePath,
        messages: [{ message: "Missing semicolon.", severity: 2 }],
      })),
    });
    assert.deepEqual(globalThis.callArgs(delegate.isPathIgnored), [[ignoredPath], [includedPath]]);
    assert.deepEqual(
      main.scanMessages.map((message) => message.location.file),
      [includedPath],
    );

    registration.dispose();
    assert.equal(await scanner.isIgnored(ignoredPath), false);
    assert.equal(delegate.isPathIgnored.mock.callCount(), 2);
  });

  it("ignores late callbacks after cancellation and disposes busy progress", async () => {
    const provider = { add: mock.fn(), dispose: mock.fn() };
    main.consumeBusySignal({ create: () => provider });
    scanner.run();
    registration.dispose();
    await callback({
      results: [
        { filePath: path.join(rootPath, "one.js"), messages: [{ message: "stale", severity: 2 }] },
      ],
    });
    assert.notEqual(task.terminate.mock.callCount(), 0);
    assert.notEqual(provider.dispose.mock.callCount(), 0);
    assert.deepEqual(main.scanMessages, []);
  });

  it("releases a crashed worker's progress and leaves a retry in control", async (t) => {
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const progress = () => ({
      add: mock.fn(),
      dispose: mock.fn(),
    });
    const first = progress();
    const second = progress();
    const busy = main.consumeBusySignal({
      create: mock.fn(globalThis.mockResult.sequence([first, second])),
    });
    const previous = [{ excerpt: "previous scan" }];
    main.publishScanMessages(previous);
    delegate.setAllMessages.mock.resetCalls();
    let releaseIgnore;
    const isIgnoredResult = new Promise((resolve) => (releaseIgnore = resolve));
    const ignored = t.mock.method(scanner, "isIgnored", () => isIgnoredResult);
    const filePath = path.join(rootPath, "one.js");
    const result = (message) => ({
      results: [{ filePath, messages: [{ message, severity: 2 }] }],
    });
    try {
      scanner.run();
      const retireFirst = failTask;
      const pending = callback(result("stale worker result"));
      retireFirst(new Error("ESLint child exited unexpectedly."));
      assert.equal(scanner.task, null);
      assert.equal(scanner.scanning, false);
      assert.equal(main.canScan(), true);
      assert.equal(first.dispose.mock.callCount(), 1);
      assert.equal(task.terminate.mock.callCount(), 0);
      assert.deepEqual(globalThis.callArgs(warning), [
        [
          "ESLint project scan failed",
          {
            detail: "ESLint child exited unexpectedly.",
            persistent: true,
          },
        ],
      ]);
      assert.equal(main.scanMessages, previous);

      scanner.run();
      retireFirst(new Error("Duplicate error from the retired process."));
      releaseIgnore(false);
      await pending;
      assert.equal(scanner.scanning, true);
      assert.equal(second.dispose.mock.callCount(), 0);
      assert.equal(delegate.setAllMessages.mock.callCount(), 0);
      assert.equal(warning.mock.callCount(), 1);

      ignored.mock.mockImplementation(async () => false);
      await callback(result("retried result"));
      assert.deepEqual(
        main.scanMessages.map(({ excerpt }) => excerpt),
        ["fatal: retried result"],
      );
      assert.equal(scanner.scanning, false);
      assert.equal(second.dispose.mock.callCount(), 1);
    } finally {
      busy.dispose();
    }
  });

  it("allows another scan after a synchronous task start failure", async (t) => {
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    Task.once.mock.mockImplementation(() => {
      throw new Error("Could not start ESLint.");
    });
    scanner.run();
    assert.equal(scanner.task, null);
    assert.equal(scanner.scanning, false);
    assert.equal(main.canScan(), true);
    assert.deepEqual(globalThis.callArgs(warning), [
      [
        "ESLint project scan failed",
        {
          detail: "Could not start ESLint.",
          persistent: true,
        },
      ],
    ]);

    Task.once.mock.mockImplementation(() => task);
    scanner.run();
    await callback({ results: [] });
    assert.deepEqual(globalThis.callArgs(delegate.setAllMessages), [
      [[], { showProjectView: true }],
    ]);
    assert.equal(scanner.scanning, false);
  });

  it("releases a rejected progress handle without retaining its registration", (t) => {
    const failure = new Error("Cannot display progress");
    const handle = {
      add() {
        throw failure;
      },
      dispose: t.mock.fn(),
    };
    scanner.scanning = true;

    try {
      assert.throws(
        () => main.consumeBusySignal({ create: () => handle }),
        (error) => error === failure,
      );
      assert.equal(handle.dispose.mock.callCount(), 1);
      assert.equal(scanner.busyMessage, null);
      assert.equal(main.busySignal, null);
    } finally {
      scanner.scanning = false;
    }
  });

  it("does not start reporting through a busy service that is already retiring", () => {
    const hub = new lumine.packages.serviceHub.constructor();
    const earlier = {};
    const latest = {};
    let observed;
    try {
      hub.consume("busy-signal", "^1", (service) => ({
        dispose() {
          if (service === latest) observed = main.busySignal;
        },
      }));
      hub.consume("busy-signal", "^1", main.consumeBusySignal.bind(main));
      hub.provide("busy-signal", "1.0.0", earlier);
      hub.provide("busy-signal", "1.0.0", latest).dispose();
      assert.equal(observed, earlier);
    } finally {
      hub.clear();
    }
  });

  it("keeps a scan running while its busy service is renewed and the live predecessor is restored", async () => {
    const { constructor: ServiceHub } = lumine.packages.serviceHub;
    const hub = new ServiceHub();
    hub.consume("busy-signal", "^1.0.0", (service) => main.consumeBusySignal(service));
    const publish = (service) => hub.provide("busy-signal", "1.0.0", service);
    const provider = () => ({
      add: mock.fn(),
      dispose: mock.fn(),
    });
    const initialProgress = provider();
    const restoredProgress = provider();
    const latestProgress = provider();
    const earlier = {
      create: mock.fn(globalThis.mockResult.sequence([initialProgress, restoredProgress])),
    };
    const latest = {
      create: mock.fn(() => latestProgress),
    };
    try {
      publish(earlier);
      scanner.run();
      assert.deepEqual(globalThis.callArgs(initialProgress.add), [
        ["Scanning project with ESLint"],
      ]);

      const olderDuplicate = publish(latest);
      const newest = publish(latest);
      assert.equal(initialProgress.dispose.mock.callCount(), 1);
      assert.equal(latest.create.mock.callCount(), 1);
      assert.deepEqual(globalThis.callArgs(latestProgress.add), [["Scanning project with ESLint"]]);

      olderDuplicate.dispose();
      assert.equal(main.busySignal, latest);
      assert.equal(latestProgress.dispose.mock.callCount(), 0);

      newest.dispose();
      assert.equal(main.busySignal, earlier);
      assert.equal(latestProgress.dispose.mock.callCount(), 1);
      assert.deepEqual(globalThis.callArgs(restoredProgress.add), [
        ["Scanning project with ESLint"],
      ]);
      assert.equal(scanner.scanning, true);
      assert.equal(Task.once.mock.callCount(), 1);
      assert.equal(task.terminate.mock.callCount(), 0);

      await callback({ results: [] });
      assert.deepEqual(globalThis.callArgs(delegate.setAllMessages), [
        [[], { showProjectView: true }],
      ]);
      assert.equal(scanner.scanning, false);
      assert.equal(restoredProgress.dispose.mock.callCount(), 1);
    } finally {
      hub.clear();
    }
  });

  it("retains raw scan cache when the IDE service attaches and disappears", () => {
    const messages = [{ excerpt: "kept" }];
    main.publishScanMessages(messages);
    const coordinator = {
      setAllMessages: mock.fn(),
      dispose: mock.fn(),
    };
    const service = {
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: mock.fn(() => coordinator),
    };
    const edge = main.consumeIde(service);
    globalThis.assertCalledWith(service.createProjectDiagnostics, "ide-eslint", delegate);
    globalThis.assertCalledWith(coordinator.setAllMessages, messages, undefined);
    edge.dispose();
    assert.notEqual(coordinator.dispose.mock.callCount(), 0);
    assert.equal(delegate.setAllMessages.mock.calls.at(-1).arguments[0], messages);
    assert.equal(main.scanMessages, messages);
  });

  it("clears the delegate synchronously and starts reconciliation for the first explicit scan", () => {
    const coordinator = {
      setAllMessages: mock.fn(),
      dispose: mock.fn(),
    };
    const service = {
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: mock.fn(() => coordinator),
    };
    const edge = main.consumeIde(service);
    assert.equal(service.createProjectDiagnostics.mock.callCount(), 0);
    globalThis.assertCalledWith(delegate.setAllMessages, [], undefined);

    main.publishScanMessages([], { showProjectView: true });
    assert.deepEqual(globalThis.callArgs(service.createProjectDiagnostics), [
      ["ide-eslint", delegate],
    ]);
    globalThis.assertCalledWith(coordinator.setAllMessages, [], { showProjectView: true });
    main.publishScanMessages([]);
    assert.equal(service.createProjectDiagnostics.mock.callCount(), 1);
    assert.deepEqual(coordinator.setAllMessages.mock.calls.at(-1).arguments, [[], undefined]);
    edge.dispose();
    assert.equal(coordinator.dispose.mock.callCount(), 1);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments, [[], undefined]);
  });

  it("does not resurrect a revoked IDE connection when a scan arrives later", () => {
    const create = mock.fn();
    const edge = main.consumeIde({
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: create,
    });
    edge.dispose();
    const messages = [{ excerpt: "late scan" }];
    main.publishScanMessages(messages);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(delegate.setAllMessages.mock.calls.at(-1).arguments[0], messages);
  });

  it("retains results when a file opens rather than deleting its scan bucket", () => {
    const result = { dispose() {}, setAllMessages() {} };
    const register = mock.fn(() => result);
    main.consumeLinterRegistry(register).dispose();
    globalThis.assertCalledWith(register, { name: "ESLint/Project", deleteOnOpen: false });
  });
});

describe("ESLint project diagnostic service ownership", () => {
  let main, hub, edges;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-eslint")).mainModule;
    hub = new lumine.packages.serviceHub.constructor();
    edges = [
      hub.consume("ide", "^1.0.0", (service) => main.consumeIde(service)),
      hub.consume("linter.registry", "^1.0.0", (register) => main.consumeLinterRegistry(register)),
    ];
  });

  afterEach(async () => {
    for (const edge of edges) edge.dispose();
    await lumine.packages.deactivatePackage("ide-eslint");
  });

  function provide(name, service) {
    const edge = hub.provide(name, "1.0.0", service);
    edges.push(edge);
    return edge;
  }

  function registry() {
    const delegate = {
      setAllMessages: mock.fn(),
      dispose: mock.fn(),
    };
    const register = mock.fn(() => delegate);
    return { register, delegate };
  }

  function ide() {
    const adapter = { dispose: mock.fn() };
    const coordinators = [];
    const service = {
      registerAdapter: mock.fn(() => adapter),
      createProjectDiagnostics: mock.fn(() => {
        const coordinator = {
          setAllMessages: mock.fn(),
          dispose: mock.fn(),
        };
        coordinators.push(coordinator);
        return coordinator;
      }),
    };
    return { service, adapter, coordinators };
  }

  it("falls back in IDE lease order while sharing the adapter for an identical payload", () => {
    const { register, delegate } = registry();
    provide("linter.registry", register);
    const older = ide();
    const newer = ide();
    provide("ide", older.service);
    const raw = [{ excerpt: "existing scan" }];
    main.publishScanMessages(raw);
    const replacement = provide("ide", newer.service);
    const repeated = provide("ide", older.service);
    assert.equal(older.service.registerAdapter.mock.callCount(), 1);
    assert.deepEqual(older.service.createProjectDiagnostics.mock.calls.at(-1).arguments, [
      "ide-eslint",
      delegate,
    ]);

    repeated.dispose();
    assert.equal(main.ide, newer.service);
    assert.equal(older.adapter.dispose.mock.callCount(), 0);
    globalThis.assertCalledWith(newer.coordinators.at(-1).setAllMessages, raw, undefined);
    replacement.dispose();
    assert.equal(main.ide, older.service);
    assert.equal(newer.adapter.dispose.mock.callCount(), 1);
    const retired = newer.coordinators.at(-1);
    assert.equal(retired.dispose.mock.callCount(), 1);
    retired.setAllMessages.mock.resetCalls();

    const next = [{ excerpt: "next scan" }];
    main.publishScanMessages(next);
    assert.equal(retired.setAllMessages.mock.callCount(), 0);
    globalThis.assertCalledWith(older.coordinators.at(-1).setAllMessages, next, undefined);
  });

  it("cancels the scan and clears its snapshot before falling back to a live linter registry", (t) => {
    const older = registry();
    const newer = registry();
    const first = provide("linter.registry", older.register);
    provide("linter.registry", older.register);
    first.dispose();
    assert.equal(older.register.mock.callCount(), 1);
    assert.equal(older.delegate.dispose.mock.callCount(), 0);

    const replacement = provide("linter.registry", newer.register);
    const { service, coordinators } = ide();
    provide("ide", service);
    const raw = [{ excerpt: "scan owned by the replacement" }];
    main.publishScanMessages(raw);
    const retired = coordinators.at(-1);
    const cancel = t.mock.method(main.ensureScanner(), "dispose");
    retired.setAllMessages.mock.resetCalls();
    older.delegate.setAllMessages.mock.resetCalls();
    replacement.dispose();

    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(retired.dispose.mock.callCount(), 1);
    assert.equal(retired.setAllMessages.mock.callCount(), 0);
    assert.equal(newer.delegate.dispose.mock.callCount(), 1);
    assert.equal(older.delegate.dispose.mock.callCount(), 0);
    assert.equal(main.indieDelegate, older.delegate);
    assert.deepEqual(main.scanMessages, []);
    assert.deepEqual(globalThis.callArgs(older.delegate.setAllMessages), [[[], undefined]]);
    assert.deepEqual(coordinators, [retired]);
  });
});

describe("ide-eslint scan engines", () => {
  let rootPath, engineModule;

  beforeEach(() => {
    rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-eslint-engine-"));
    engineModule = require("../../lib/engine");
    fs.writeFileSync(path.join(rootPath, "one.js"), "const value = 1\n");
  });

  afterEach(() => fs.rmSync(rootPath, { recursive: true, force: true }));

  const settings = {
    configurationMode: "auto",
    workingDirectory: "location",
    packageManager: "npm",
    useBuiltin: true,
    options: {},
  };

  const scan = (scanItems) =>
    new Promise((resolve, reject) => {
      let received = false;
      const task = Task.once(
        path.join(specDirectory, "..", "lib", "scan-task.js"),
        scanItems,
        () => {
          if (!received) reject(new Error("Scan task finished without a report"));
        },
      );
      task.on("ide-eslint:project-scan", (report) => {
        received = true;
        resolve(report);
      });
    });

  const probe = (rootPath, settings) =>
    new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [
          path.join(specDirectory, "helpers", "engine-probe.js"),
          rootPath,
          JSON.stringify(settings),
        ],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) reject(new Error(stderr || error.message));
          else resolve(JSON.parse(stdout));
        },
      );
    });

  it(
    "scans flat config with bundled v10 and legacy config with project v8",
    { timeout: 60000 },
    async () => {
      fs.writeFileSync(
        path.join(rootPath, "eslint.config.cjs"),
        'module.exports = [{ rules: { semi: ["error", "always"] } }];',
      );
      let report = await scan([{ projectPath: rootPath, targetPaths: [rootPath], settings }]);
      assert.deepEqual(report.errors, []);
      assert.equal(
        report.results.find(({ filePath }) => filePath.endsWith("one.js")).messages[0].ruleId,
        "semi",
      );
      assert.match((await probe(rootPath, settings)).version, /^10\./);
      fs.rmSync(path.join(rootPath, "eslint.config.cjs"));
      installProjectESLint(rootPath);
      fs.writeFileSync(
        path.join(rootPath, ".eslintrc.json"),
        JSON.stringify({
          parserOptions: { ecmaVersion: 2021 },
          rules: { semi: ["error", "always"] },
        }),
      );
      report = await scan([{ projectPath: rootPath, targetPaths: [rootPath], settings }]);
      assert.deepEqual(report.errors, []);
      assert.equal(report.results[0].messages[0].ruleId, "semi");
      assert.match((await probe(rootPath, settings)).version, /^8\./);
    },
  );

  it(
    "uses the project engine before bundled fallback and passes configured options",
    { timeout: 30000 },
    async () => {
      fs.writeFileSync(path.join(rootPath, "eslint.config.cjs"), "module.exports = [{}];");
      installProjectESLint(rootPath);
      const result = await probe(rootPath, {
        ...settings,
        options: { overrideConfig: { rules: { semi: ["error", "always"] } } },
      });
      assert.match(result.version, /^8\./);
      assert.equal(
        result.results.find(({ filePath }) => filePath.endsWith("one.js")).messages[0].ruleId,
        "semi",
      );
    },
  );

  it("uses an explicit module path before the project engine", { timeout: 30000 }, async () => {
    fs.writeFileSync(path.join(rootPath, "eslint.config.cjs"), "module.exports = [{}];");
    installProjectESLint(rootPath);
    const nodePath = path.dirname(path.dirname(require.resolve("eslint/package.json")));
    const result = await probe(rootPath, { ...settings, nodePath });
    assert.match(result.version, /^10\./);
  });

  it("does not replace an available library or unrelated resolution failure", async () => {
    const resolve = mock.fn(async () => "/project/eslint.js");
    assert.equal(
      await engineModule.resolveWithFallback(resolve, "eslint", null, rootPath),
      "/project/eslint.js",
    );
    const failure = new Error("not installed");
    resolve.mock.mockImplementation(async () => {
      throw failure;
    });
    await assert.rejects(
      engineModule.resolveWithFallback(resolve, "eslint", null, rootPath, null, {
        useBuiltin: false,
      }),
    );
    await assert.rejects(
      engineModule.resolveWithFallback(resolve, "other-library", null, rootPath),
    );
  });

  it("does not use the bundled flat-config engine for a legacy project without ESLint", async () => {
    fs.writeFileSync(path.join(rootPath, ".eslintrc.json"), "{}");
    const error = Object.assign(new Error("ESLint is not installed in the project"), {
      code: "MODULE_NOT_FOUND",
    });
    const failure = error;
    const resolve = mock.fn(async () => {
      throw failure;
    });
    await assert.rejects(
      engineModule.resolveWithFallback(resolve, "eslint", null, rootPath, undefined, settings),
      (actual) => isDeepStrictEqual(actual, error),
    );
  });

  it("resolves a physical project library before a controlled global installation", async () => {
    installProjectESLint(rootPath);
    const globalPath = path.join(rootPath, "global");
    fs.mkdirSync(path.join(globalPath, "eslint"), { recursive: true });
    fs.writeFileSync(path.join(globalPath, "eslint", "index.js"), "module.exports = {};\n");
    assert.equal(
      await engineModule.resolveInstalled("eslint", globalPath, rootPath),
      fs.realpathSync(path.join(rootPath, "node_modules", "eslint", "index.js")),
    );
    assert.equal(
      await engineModule.resolveInstalled("eslint", globalPath, os.tmpdir()),
      fs.realpathSync(path.join(globalPath, "eslint", "index.js")),
    );
  });

  it("distinguishes an unrelated ancestor from a hoisted workspace and an explicit module path", async () => {
    const project = path.join(rootPath, "projects", "app");
    const globalPath = path.join(rootPath, "global");
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(globalPath, "eslint"), { recursive: true });
    const globalEngine = path.join(globalPath, "eslint", "index.js");
    fs.writeFileSync(globalEngine, "module.exports = {};\n");
    const other = installProjectESLint(rootPath);
    const hoisted = fs.realpathSync(path.join(other, "index.js"));
    const resolve = () => engineModule.resolveInstalled("eslint", globalPath, project);
    assert.equal(await resolve(), fs.realpathSync(globalEngine));
    const explicit = path.dirname(other);
    assert.equal(await engineModule.resolveInstalled("eslint", explicit, explicit), hoisted);

    fs.writeFileSync(path.join(rootPath, "package.json"), '{"workspaces":["projects/*"]}');
    assert.equal(await resolve(), hoisted);
    fs.unlinkSync(path.join(rootPath, "package.json"));
    fs.writeFileSync(path.join(rootPath, "pnpm-workspace.yaml"), "packages:\n  - projects/*\n");
    assert.equal(await resolve(), hoisted);
  });

  it("finds the project's own installation above a nested config without a root manifest", async () => {
    const nested = path.join(rootPath, "src", "subfolder");
    fs.mkdirSync(nested, { recursive: true });
    const local = installProjectESLint(rootPath);
    const resolved = await engineModule.resolveWithFallback(
      engineModule.resolveInstalled,
      "eslint",
      null,
      nested,
      undefined,
      { rootPath, useBuiltin: false },
    );
    assert.equal(resolved, fs.realpathSync(path.join(local, "index.js")));
  });

  it("surfaces a broken installed package instead of selecting a bundled replacement", async () => {
    fs.mkdirSync(path.join(rootPath, "node_modules", "eslint"), { recursive: true });
    fs.writeFileSync(
      path.join(rootPath, "node_modules", "eslint", "package.json"),
      '{"name":"eslint","main":"missing.js"}',
    );
    await assert.rejects(
      engineModule.resolveWithFallback(engineModule.resolveInstalled, "eslint", null, rootPath),
    );
    await assert.rejects(
      engineModule.createEngine(rootPath, rootPath, {
        ...settings,
        nodePath: path.join(rootPath, "node_modules"),
      }),
    );
  });

  it("uses the final matching rule customization and does not stack severity changes", () => {
    const customize = require("../../lib/scan-task").customizeMessage;
    const message = { ruleId: "no-console", severity: 2, message: "Unexpected console." };
    assert.equal(
      customize(message, {
        rulesCustomizations: [
          { rule: "*", severity: "warn" },
          { rule: "no-console", severity: "off" },
        ],
      }),
      null,
    );
    assert.equal(
      customize(message, {
        rulesCustomizations: [
          { rule: "*", severity: "downgrade" },
          { rule: "no-*", severity: "downgrade" },
        ],
      }).severity,
      1,
    );
    assert.equal(
      customize(
        { ...message, ruleId: "@typescript-eslint/no-console" },
        { rulesCustomizations: [{ rule: "*", severity: "info" }] },
      ).severity,
      0,
    );
  });

  it(
    "retains diagnostics and leaves saved files unchanged even with fix enabled in options",
    { timeout: 30000 },
    async () => {
      fs.writeFileSync(
        path.join(rootPath, "eslint.config.cjs"),
        'module.exports = [{ rules: { semi: ["error", "always"] } }];',
      );
      const report = await scan([
        {
          projectPath: rootPath,
          targetPaths: [path.join(rootPath, "one.js")],
          settings: { ...settings, options: { fix: true } },
        },
      ]);
      assert.deepEqual(report.errors, []);
      assert.equal(report.results[0].messages[0].ruleId, "semi");
      assert.equal(fs.readFileSync(path.join(rootPath, "one.js"), "utf8"), "const value = 1\n");
    },
  );

  it(
    "chooses each selected target's flat or legacy configuration independently",
    { timeout: 60000 },
    async () => {
      const flat = path.join(rootPath, "flat");
      const legacy = path.join(rootPath, "legacy");
      fs.mkdirSync(flat);
      fs.mkdirSync(legacy);
      fs.writeFileSync(
        path.join(flat, "eslint.config.cjs"),
        'module.exports = [{ rules: { semi: ["error", "always"] } }];',
      );
      fs.writeFileSync(
        path.join(legacy, ".eslintrc.json"),
        JSON.stringify({
          parserOptions: { ecmaVersion: 2021 },
          rules: { semi: ["error", "always"] },
        }),
      );
      fs.writeFileSync(path.join(flat, "a.js"), "const value = 1\n");
      fs.writeFileSync(path.join(legacy, "b.js"), "const value = 1\n");
      installProjectESLint(legacy);
      const report = await scan([
        {
          projectPath: rootPath,
          targetPaths: [flat, legacy],
          settings: { ...settings, workingDirectory: "auto" },
        },
      ]);
      assert.deepEqual(report.errors, []);
      assert.deepEqual(
        report.results
          .filter(({ filePath }) => /[ab]\.js$/.test(filePath))
          .map(({ messages }) => messages[0].ruleId),
        ["semi", "semi"],
      );
    },
  );

  it(
    "silently skips missing configuration while preserving errors from other projects",
    { timeout: 30000 },
    async () => {
      const report = await scan([{ projectPath: rootPath, targetPaths: [rootPath], settings }]);
      assert.deepEqual(report.results, []);
      assert.deepEqual(report.errors, []);
    },
  );
});
