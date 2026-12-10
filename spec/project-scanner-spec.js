const fs = require("fs");
const os = require("os");
const path = require("path");
const { Task } = require("lumine");
const { execFile } = require("child_process");
const { installProjectESLint } = require("./helpers/project-eslint");

describe("ide-eslint project scans", () => {
  let main, rootPath, scanner, delegate, registration, callback, failTask, task;

  it("waits for the ignored-path snapshot even when no Git UI has loaded it", async () => {
    const filePath = path.join(rootPath, "one.js");
    delegate.isPathIgnored = jasmine.createSpy("isPathIgnored").and.returnValue(false);
    let complete;
    let ready = false;
    const snapshot = new Promise((resolve) => {
      complete = resolve;
    });
    const ignored = jasmine.createSpy("isPathIgnoredCached").and.callFake(() => ready);
    spyOn(lumine.project, "repositoryForPath").and.resolveTo({
      ensureStatusSnapshot: () => snapshot,
      isPathIgnoredCached: ignored,
    });
    lumine.config.set("core.excludeVcsIgnoredPaths", false);
    expect(await scanner.isIgnored(filePath)).toBe(false);
    expect(lumine.project.repositoryForPath).not.toHaveBeenCalled();
    expect(delegate.isPathIgnored).toHaveBeenCalledOnceWith(filePath);

    lumine.config.set("core.excludeVcsIgnoredPaths", true);
    const result = scanner.isIgnored(filePath);
    await flushMicrotasks();
    expect(ignored).not.toHaveBeenCalled();
    ready = true;
    complete();
    expect(await result).toBe(true);
    expect(ignored).toHaveBeenCalledOnceWith(filePath);
    expect(delegate.isPathIgnored).toHaveBeenCalledTimes(1);
  });

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-eslint")).mainModule;
    rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-eslint-scan-"));
    fs.mkdirSync(path.join(rootPath, "nested"));
    fs.writeFileSync(path.join(rootPath, "one.js"), "const value = 1\n");
    fs.writeFileSync(path.join(rootPath, "nested", "two.js"), "const value = 2\n");
    lumine.project.setPaths([rootPath]);
    delegate = {
      setAllMessages: jasmine.createSpy("setAllMessages"),
      dispose: jasmine.createSpy("dispose"),
    };
    registration = main.consumeLinterRegistry(() => delegate);
    delegate.setAllMessages.calls.reset();
    scanner = main.ensureScanner();
    task = {
      on: jasmine.createSpy("on").and.callFake((name, handler) => {
        if (name === "ide-eslint:project-scan") callback = handler;
        if (name === "task:failed") failTask = handler;
      }),
      terminate: jasmine.createSpy("terminate"),
    };
    spyOn(Task, "once").and.returnValue(task);
  });

  afterEach(async () => {
    registration.dispose();
    await lumine.packages.deactivatePackage("ide-eslint");
    fs.rmSync(rootPath, { recursive: true, force: true });
  });

  it("dispatches scans once from both application-menu and tree-view targets", () => {
    const workspace = lumine.views.getView(lumine.workspace);
    jasmine.attachToDOM(workspace);
    const tree = document.createElement("div");
    tree.className = "tree-view";
    workspace.appendChild(tree);
    spyOn(scanner, "run");
    spyOn(scanner, "runSelected");
    main.consumeTreeViewSelection({ getSelectionSnapshot: () => ({ count: 1 }) });
    lumine.commands.dispatch(workspace, "ide-eslint:lint-projects");
    lumine.commands.dispatch(tree, "ide-eslint:lint-selected");
    expect(scanner.run.calls.count()).toBe(1);
    expect(scanner.runSelected.calls.count()).toBe(1);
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
    expect(scanner.getSelectedScanItems()).toEqual([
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
    expect(main.scanMessages.length).toBe(1);
    expect(delegate.setAllMessages.calls.mostRecent().args[0][0].location.file).toBe(filePath);
    expect(scanner.scanning).toBe(false);
  });

  it("prevents duplicate concurrent scans and clears old messages after a clean scan", async () => {
    main.publishScanMessages([{ excerpt: "previous" }]);
    scanner.run();
    scanner.run();
    expect(Task.once.calls.count()).toBe(1);
    await callback({ results: [] });
    expect(main.scanMessages).toEqual([]);
  });

  it("warns about an empty tree selection", () => {
    spyOn(lumine.notifications, "addWarning");
    scanner.runSelected();
    expect(Task.once).not.toHaveBeenCalled();
    expect(lumine.notifications.addWarning).toHaveBeenCalled();
  });

  it("uses the registry's path policy when publishing ESLint results", async () => {
    const ignoredPath = path.join(rootPath, ".hidden", "one.js");
    const includedPath = path.join(rootPath, "nested", "two.js");
    lumine.config.set("core.excludeVcsIgnoredPaths", false);
    delegate.isPathIgnored = jasmine
      .createSpy("isPathIgnored")
      .and.callFake((filePath) => filePath === ignoredPath);
    scanner.run();
    await callback({
      results: [ignoredPath, includedPath].map((filePath) => ({
        filePath,
        messages: [{ message: "Missing semicolon.", severity: 2 }],
      })),
    });
    expect(delegate.isPathIgnored.calls.allArgs()).toEqual([[ignoredPath], [includedPath]]);
    expect(main.scanMessages.map((message) => message.location.file)).toEqual([includedPath]);

    registration.dispose();
    expect(await scanner.isIgnored(ignoredPath)).toBe(false);
    expect(delegate.isPathIgnored).toHaveBeenCalledTimes(2);
  });

  it("ignores late callbacks after cancellation and disposes busy progress", async () => {
    const provider = { add: jasmine.createSpy("add"), dispose: jasmine.createSpy("dispose") };
    main.consumeBusySignal({ create: () => provider });
    scanner.run();
    registration.dispose();
    await callback({
      results: [
        { filePath: path.join(rootPath, "one.js"), messages: [{ message: "stale", severity: 2 }] },
      ],
    });
    expect(task.terminate).toHaveBeenCalled();
    expect(provider.dispose).toHaveBeenCalled();
    expect(main.scanMessages).toEqual([]);
  });

  it("releases a crashed worker's progress and leaves a retry in control", async () => {
    const warning = spyOn(lumine.notifications, "addWarning");
    const progress = () => ({
      add: jasmine.createSpy("add"),
      dispose: jasmine.createSpy("dispose"),
    });
    const first = progress();
    const second = progress();
    const busy = main.consumeBusySignal({
      create: jasmine.createSpy("create progress").and.returnValues(first, second),
    });
    const previous = [{ excerpt: "previous scan" }];
    main.publishScanMessages(previous);
    delegate.setAllMessages.calls.reset();
    let releaseIgnore;
    const ignored = spyOn(scanner, "isIgnored").and.returnValue(
      new Promise((resolve) => (releaseIgnore = resolve)),
    );
    const filePath = path.join(rootPath, "one.js");
    const result = (message) => ({
      results: [{ filePath, messages: [{ message, severity: 2 }] }],
    });
    try {
      scanner.run();
      const retireFirst = failTask;
      const pending = callback(result("stale worker result"));
      retireFirst(new Error("ESLint child exited unexpectedly."));
      expect(scanner.task).toBeNull();
      expect(scanner.scanning).toBeFalse();
      expect(main.canScan()).toBeTrue();
      expect(first.dispose).toHaveBeenCalledTimes(1);
      expect(task.terminate).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledOnceWith("ESLint project scan failed", {
        detail: "ESLint child exited unexpectedly.",
        dismissable: true,
      });
      expect(main.scanMessages).toBe(previous);

      scanner.run();
      retireFirst(new Error("Duplicate error from the retired process."));
      releaseIgnore(false);
      await pending;
      expect(scanner.scanning).toBeTrue();
      expect(second.dispose).not.toHaveBeenCalled();
      expect(delegate.setAllMessages).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledTimes(1);

      ignored.and.resolveTo(false);
      await callback(result("retried result"));
      expect(main.scanMessages.map(({ excerpt }) => excerpt)).toEqual(["fatal: retried result"]);
      expect(scanner.scanning).toBeFalse();
      expect(second.dispose).toHaveBeenCalledTimes(1);
    } finally {
      busy.dispose();
    }
  });

  it("allows another scan after a synchronous task start failure", async () => {
    const warning = spyOn(lumine.notifications, "addWarning");
    Task.once.and.throwError("Could not start ESLint.");
    scanner.run();
    expect(scanner.task).toBeNull();
    expect(scanner.scanning).toBeFalse();
    expect(main.canScan()).toBeTrue();
    expect(warning).toHaveBeenCalledOnceWith("ESLint project scan failed", {
      detail: "Could not start ESLint.",
      dismissable: true,
    });

    Task.once.and.returnValue(task);
    scanner.run();
    await callback({ results: [] });
    expect(delegate.setAllMessages).toHaveBeenCalledOnceWith([], { showProjectView: true });
    expect(scanner.scanning).toBeFalse();
  });

  it("keeps a scan running while its busy service is renewed and the live predecessor is restored", async () => {
    const { constructor: ServiceHub } = lumine.packages.serviceHub;
    const hub = new ServiceHub();
    hub.consume("busy-signal", "^1.0.0", (service) => main.consumeBusySignal(service));
    const publish = (service) => hub.provide("busy-signal", "1.0.0", service);
    const provider = () => ({
      add: jasmine.createSpy("show progress"),
      dispose: jasmine.createSpy("dispose progress"),
    });
    const initialProgress = provider();
    const restoredProgress = provider();
    const latestProgress = provider();
    const earlier = {
      create: jasmine
        .createSpy("earlier busy service")
        .and.returnValues(initialProgress, restoredProgress),
    };
    const latest = {
      create: jasmine.createSpy("latest busy service").and.returnValue(latestProgress),
    };
    try {
      publish(earlier);
      scanner.run();
      expect(initialProgress.add).toHaveBeenCalledOnceWith("Scanning project with ESLint");

      const olderDuplicate = publish(latest);
      const newest = publish(latest);
      expect(initialProgress.dispose).toHaveBeenCalledTimes(1);
      expect(latest.create).toHaveBeenCalledTimes(1);
      expect(latestProgress.add).toHaveBeenCalledOnceWith("Scanning project with ESLint");

      olderDuplicate.dispose();
      expect(main.busySignal).toBe(latest);
      expect(latestProgress.dispose).not.toHaveBeenCalled();

      newest.dispose();
      expect(main.busySignal).toBe(earlier);
      expect(latestProgress.dispose).toHaveBeenCalledTimes(1);
      expect(restoredProgress.add).toHaveBeenCalledOnceWith("Scanning project with ESLint");
      expect(scanner.scanning).toBeTrue();
      expect(Task.once).toHaveBeenCalledTimes(1);
      expect(task.terminate).not.toHaveBeenCalled();

      await callback({ results: [] });
      expect(delegate.setAllMessages).toHaveBeenCalledOnceWith([], { showProjectView: true });
      expect(scanner.scanning).toBeFalse();
      expect(restoredProgress.dispose).toHaveBeenCalledTimes(1);
    } finally {
      hub.clear();
    }
  });

  it("retains raw scan cache when the IDE service attaches and disappears", () => {
    const messages = [{ excerpt: "kept" }];
    main.publishScanMessages(messages);
    const coordinator = {
      setAllMessages: jasmine.createSpy("setAllMessages"),
      dispose: jasmine.createSpy("dispose"),
    };
    const service = {
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: jasmine
        .createSpy("createProjectDiagnostics")
        .and.returnValue(coordinator),
    };
    const edge = main.consumeIde(service);
    expect(service.createProjectDiagnostics).toHaveBeenCalledWith("ide-eslint", delegate);
    expect(coordinator.setAllMessages).toHaveBeenCalledWith(messages, undefined);
    edge.dispose();
    expect(coordinator.dispose).toHaveBeenCalled();
    expect(delegate.setAllMessages.calls.mostRecent().args[0]).toBe(messages);
    expect(main.scanMessages).toBe(messages);
  });

  it("clears the delegate synchronously and starts reconciliation for the first explicit scan", () => {
    const coordinator = {
      setAllMessages: jasmine.createSpy("setAllMessages"),
      dispose: jasmine.createSpy("dispose"),
    };
    const service = {
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: jasmine
        .createSpy("createProjectDiagnostics")
        .and.returnValue(coordinator),
    };
    const edge = main.consumeIde(service);
    expect(service.createProjectDiagnostics).not.toHaveBeenCalled();
    expect(delegate.setAllMessages).toHaveBeenCalledWith([], undefined);

    main.publishScanMessages([], { showProjectView: true });
    expect(service.createProjectDiagnostics).toHaveBeenCalledOnceWith("ide-eslint", delegate);
    expect(coordinator.setAllMessages).toHaveBeenCalledWith([], { showProjectView: true });
    main.publishScanMessages([]);
    expect(service.createProjectDiagnostics).toHaveBeenCalledTimes(1);
    expect(coordinator.setAllMessages.calls.mostRecent().args).toEqual([[], undefined]);
    edge.dispose();
    expect(coordinator.dispose).toHaveBeenCalledTimes(1);
    expect(delegate.setAllMessages.calls.mostRecent().args).toEqual([[], undefined]);
  });

  it("does not resurrect a revoked IDE connection when a scan arrives later", () => {
    const create = jasmine.createSpy("createProjectDiagnostics");
    const edge = main.consumeIde({
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: create,
    });
    edge.dispose();
    const messages = [{ excerpt: "late scan" }];
    main.publishScanMessages(messages);
    expect(create).not.toHaveBeenCalled();
    expect(delegate.setAllMessages.calls.mostRecent().args[0]).toBe(messages);
  });

  it("retains results when a file opens rather than deleting its scan bucket", () => {
    const register = jasmine
      .createSpy("register")
      .and.returnValue({ dispose() {}, setAllMessages() {} });
    main.consumeLinterRegistry(register).dispose();
    expect(register).toHaveBeenCalledWith({ name: "ESLint/Project", deleteOnOpen: false });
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
      setAllMessages: jasmine.createSpy("setAllMessages"),
      dispose: jasmine.createSpy("dispose delegate"),
    };
    const register = jasmine.createSpy("register delegate").and.returnValue(delegate);
    return { register, delegate };
  }

  function ide() {
    const adapter = { dispose: jasmine.createSpy("dispose adapter registration") };
    const coordinators = [];
    const service = {
      registerAdapter: jasmine.createSpy("register adapter").and.returnValue(adapter),
      createProjectDiagnostics: jasmine.createSpy("create coordinator").and.callFake(() => {
        const coordinator = {
          setAllMessages: jasmine.createSpy("setAllMessages"),
          dispose: jasmine.createSpy("dispose coordinator"),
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
    expect(older.service.registerAdapter).toHaveBeenCalledTimes(1);
    expect(older.service.createProjectDiagnostics.calls.mostRecent().args).toEqual([
      "ide-eslint",
      delegate,
    ]);

    repeated.dispose();
    expect(main.ide).toBe(newer.service);
    expect(older.adapter.dispose).not.toHaveBeenCalled();
    expect(newer.coordinators.at(-1).setAllMessages).toHaveBeenCalledWith(raw, undefined);
    replacement.dispose();
    expect(main.ide).toBe(older.service);
    expect(newer.adapter.dispose).toHaveBeenCalledTimes(1);
    const retired = newer.coordinators.at(-1);
    expect(retired.dispose).toHaveBeenCalledTimes(1);
    retired.setAllMessages.calls.reset();

    const next = [{ excerpt: "next scan" }];
    main.publishScanMessages(next);
    expect(retired.setAllMessages).not.toHaveBeenCalled();
    expect(older.coordinators.at(-1).setAllMessages).toHaveBeenCalledWith(next, undefined);
  });

  it("cancels the scan and clears its snapshot before falling back to a live linter registry", () => {
    const older = registry();
    const newer = registry();
    const first = provide("linter.registry", older.register);
    provide("linter.registry", older.register);
    first.dispose();
    expect(older.register).toHaveBeenCalledTimes(1);
    expect(older.delegate.dispose).not.toHaveBeenCalled();

    const replacement = provide("linter.registry", newer.register);
    const { service, coordinators } = ide();
    provide("ide", service);
    const raw = [{ excerpt: "scan owned by the replacement" }];
    main.publishScanMessages(raw);
    const retired = coordinators.at(-1);
    const cancel = spyOn(main.ensureScanner(), "dispose").and.callThrough();
    retired.setAllMessages.calls.reset();
    older.delegate.setAllMessages.calls.reset();
    replacement.dispose();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(retired.dispose).toHaveBeenCalledTimes(1);
    expect(retired.setAllMessages).not.toHaveBeenCalled();
    expect(newer.delegate.dispose).toHaveBeenCalledTimes(1);
    expect(older.delegate.dispose).not.toHaveBeenCalled();
    expect(main.indieDelegate).toBe(older.delegate);
    expect(main.scanMessages).toEqual([]);
    expect(older.delegate.setAllMessages).toHaveBeenCalledOnceWith([], undefined);
    expect(coordinators).toEqual([retired]);
  });
});

describe("ide-eslint scan engines", () => {
  let rootPath, engineModule;

  beforeEach(() => {
    rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-eslint-engine-"));
    engineModule = require("../lib/engine");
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
      const task = Task.once(path.join(__dirname, "..", "lib", "scan-task.js"), scanItems, () => {
        if (!received) reject(new Error("Scan task finished without a report"));
      });
      task.on("ide-eslint:project-scan", (report) => {
        received = true;
        resolve(report);
      });
    });

  const probe = (rootPath, settings) =>
    new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [path.join(__dirname, "helpers", "engine-probe.js"), rootPath, JSON.stringify(settings)],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) reject(new Error(stderr || error.message));
          else resolve(JSON.parse(stdout));
        },
      );
    });

  it("scans flat config with bundled v10 and legacy config with project v8", async () => {
    fs.writeFileSync(
      path.join(rootPath, "eslint.config.cjs"),
      'module.exports = [{ rules: { semi: ["error", "always"] } }];',
    );
    let report = await scan([{ projectPath: rootPath, targetPaths: [rootPath], settings }]);
    expect(report.errors).toEqual([]);
    expect(
      report.results.find(({ filePath }) => filePath.endsWith("one.js")).messages[0].ruleId,
    ).toBe("semi");
    expect((await probe(rootPath, settings)).version).toMatch(/^10\./);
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
    expect(report.errors).toEqual([]);
    expect(report.results[0].messages[0].ruleId).toBe("semi");
    expect((await probe(rootPath, settings)).version).toMatch(/^8\./);
  }, 60000);

  it("uses the project engine before bundled fallback and passes configured options", async () => {
    fs.writeFileSync(path.join(rootPath, "eslint.config.cjs"), "module.exports = [{}];");
    installProjectESLint(rootPath);
    const result = await probe(rootPath, {
      ...settings,
      options: { overrideConfig: { rules: { semi: ["error", "always"] } } },
    });
    expect(result.version).toMatch(/^8\./);
    expect(
      result.results.find(({ filePath }) => filePath.endsWith("one.js")).messages[0].ruleId,
    ).toBe("semi");
  }, 30000);

  it("uses an explicit module path before the project engine", async () => {
    fs.writeFileSync(path.join(rootPath, "eslint.config.cjs"), "module.exports = [{}];");
    installProjectESLint(rootPath);
    const nodePath = path.dirname(path.dirname(require.resolve("eslint/package.json")));
    const result = await probe(rootPath, { ...settings, nodePath });
    expect(result.version).toMatch(/^10\./);
  }, 30000);

  it("does not replace an available library or unrelated resolution failure", async () => {
    const resolve = jasmine.createSpy("resolve").and.resolveTo("/project/eslint.js");
    expect(await engineModule.resolveWithFallback(resolve, "eslint", null, rootPath)).toBe(
      "/project/eslint.js",
    );
    resolve.and.rejectWith(new Error("not installed"));
    await expectAsync(
      engineModule.resolveWithFallback(resolve, "eslint", null, rootPath, null, {
        useBuiltin: false,
      }),
    ).toBeRejected();
    await expectAsync(
      engineModule.resolveWithFallback(resolve, "other-library", null, rootPath),
    ).toBeRejected();
  });

  it("does not use the bundled flat-config engine for a legacy project without ESLint", async () => {
    fs.writeFileSync(path.join(rootPath, ".eslintrc.json"), "{}");
    const error = Object.assign(new Error("ESLint is not installed in the project"), {
      code: "MODULE_NOT_FOUND",
    });
    const resolve = jasmine.createSpy("resolve").and.rejectWith(error);
    await expectAsync(
      engineModule.resolveWithFallback(resolve, "eslint", null, rootPath, undefined, settings),
    ).toBeRejectedWith(error);
  });

  it("resolves a physical project library before a controlled global installation", async () => {
    installProjectESLint(rootPath);
    const globalPath = path.join(rootPath, "global");
    fs.mkdirSync(path.join(globalPath, "eslint"), { recursive: true });
    fs.writeFileSync(path.join(globalPath, "eslint", "index.js"), "module.exports = {};\n");
    expect(await engineModule.resolveInstalled("eslint", globalPath, rootPath)).toBe(
      fs.realpathSync(path.join(rootPath, "node_modules", "eslint", "index.js")),
    );
    expect(await engineModule.resolveInstalled("eslint", globalPath, os.tmpdir())).toBe(
      fs.realpathSync(path.join(globalPath, "eslint", "index.js")),
    );
  });

  it("surfaces a broken installed package instead of selecting a bundled replacement", async () => {
    fs.mkdirSync(path.join(rootPath, "node_modules", "eslint"), { recursive: true });
    fs.writeFileSync(
      path.join(rootPath, "node_modules", "eslint", "package.json"),
      '{"name":"eslint","main":"missing.js"}',
    );
    await expectAsync(
      engineModule.resolveWithFallback(engineModule.resolveInstalled, "eslint", null, rootPath),
    ).toBeRejected();
    await expectAsync(
      engineModule.createEngine(rootPath, rootPath, {
        ...settings,
        nodePath: path.join(rootPath, "node_modules"),
      }),
    ).toBeRejected();
  });

  it("uses the final matching rule customization and does not stack severity changes", () => {
    const customize = require("../lib/scan-task").customizeMessage;
    const message = { ruleId: "no-console", severity: 2, message: "Unexpected console." };
    expect(
      customize(message, {
        rulesCustomizations: [
          { rule: "*", severity: "warn" },
          { rule: "no-console", severity: "off" },
        ],
      }),
    ).toBeNull();
    expect(
      customize(message, {
        rulesCustomizations: [
          { rule: "*", severity: "downgrade" },
          { rule: "no-*", severity: "downgrade" },
        ],
      }).severity,
    ).toBe(1);
    expect(
      customize(
        { ...message, ruleId: "@typescript-eslint/no-console" },
        { rulesCustomizations: [{ rule: "*", severity: "info" }] },
      ).severity,
    ).toBe(0);
  });

  it("retains diagnostics and leaves saved files unchanged even with fix enabled in options", async () => {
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
    expect(report.errors).toEqual([]);
    expect(report.results[0].messages[0].ruleId).toBe("semi");
    expect(fs.readFileSync(path.join(rootPath, "one.js"), "utf8")).toBe("const value = 1\n");
  }, 30000);

  it("chooses each selected target's flat or legacy configuration independently", async () => {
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
    expect(report.errors).toEqual([]);
    expect(
      report.results
        .filter(({ filePath }) => /[ab]\.js$/.test(filePath))
        .map(({ messages }) => messages[0].ruleId),
    ).toEqual(["semi", "semi"]);
  }, 60000);

  it("silently skips missing configuration while preserving errors from other projects", async () => {
    const report = await scan([{ projectPath: rootPath, targetPaths: [rootPath], settings }]);
    expect(report.results).toEqual([]);
    expect(report.errors).toEqual([]);
  }, 30000);
});
