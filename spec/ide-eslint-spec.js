const { serverContext } = require("./helpers/server-context");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
let main;
const { resolveServer: resolveServerWithContext, managedServer } = require("../lib/server");
const resolveServer = (configuredPath, managedServer = null) =>
  resolveServerWithContext(serverContext({ rootPath: __dirname, managedServer }), configuredPath);

const registerAdapter = (overrides = {}) => {
  let adapter;
  const service = {
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
    ...overrides,
  };
  const disposable = main.consumeIde(service);
  return { adapter, disposable, service };
};

describe("ide-eslint server resolution", () => {
  it("prefers the configured path", async () => {
    const launch = await resolveServer(process.execPath);
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual(["--stdio"]);
  });

  it("falls back to the bundled server module", async () => {
    const launch = await resolveServer("");
    expect(launch.command).toBe(process.execPath);
    expect(fs.existsSync(launch.args[0])).toBe(true);
    expect(launch.args[0]).toContain("server-launcher.js");
    expect(launch.args[2]).toBe("--stdio");
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("prefers a managed install over the bundled server", async () => {
    const managed = {
      modulePath: require.resolve("vscode-langservers-extracted/bin/vscode-eslint-language-server"),
      version: "9.9.9",
    };
    const launch = await resolveServer("", managed);
    expect(launch.args[1]).toBe(managed.modulePath);
    // Reported in the session details, so which copy is running is visible.
    expect(launch.version).toBe("9.9.9");
    expect((await resolveServer(process.execPath, managed)).command).toBe(process.execPath);
  });

  it("declares the bundled floor so uninstall falls back", () => {
    // The dependency is always present, so removing the managed copy returns to
    // a working server rather than to none.
    expect(managedServer.source).toBe("npm");
    expect(managedServer.bundled).toBe(true);
    expect(managedServer.module).toContain("node_modules/");
  });
});

describe("ide-eslint adapter", () => {
  let adapter;
  let disposable;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-eslint")).mainModule;
    ({ adapter, disposable } = registerAdapter());
  });

  afterEach(async () => {
    disposable.dispose();
    await lumine.packages.deactivatePackage("ide-eslint");
  });

  it("requires managed npm override support to register a managed server", () => {
    expect(adapter.managedServer).toBeUndefined();
    expect(adapter.resolveServer).toEqual(jasmine.any(Function));

    const upgraded = registerAdapter({ supportsManagedNpmOverrides: true });
    try {
      expect(upgraded.adapter.managedServer.npmOverrides).toEqual(
        require("../package.json").overrides,
      );
    } finally {
      upgraded.disposable.dispose();
    }
  });

  it("registers every JavaScript and TypeScript grammar with its protocol language ID", () => {
    expect(adapter.id).toBe("ide-eslint");
    expect(adapter.grammarScopes).toEqual([
      "source.js",
      "source.jsx",
      "source.es6",
      "source.js.jsx",
      "source.babel",
      "source.js-semantic",
      "source.ts",
      "source.tsx",
    ]);
    expect(adapter.languageIdForScope("source.js")).toBe("javascript");
    expect(
      adapter.languageIdForScope("source.js", { filePath: path.join(__dirname, "view.jsx") }),
    ).toBe("javascriptreact");
    expect(adapter.languageIdForScope("source.es6")).toBe("javascript");
    expect(adapter.languageIdForScope("source.jsx")).toBe("javascriptreact");
    expect(adapter.languageIdForScope("source.babel")).toBe("javascriptreact");
    expect(adapter.languageIdForScope("source.ts")).toBe("typescript");
    expect(adapter.languageIdForScope("source.tsx")).toBe("typescriptreact");
    expect(adapter.sessionScope).toBe("project-root");
    expect(adapter.settingsKeyPaths).toEqual(["ide-eslint"]);
  });

  it("returns the complete compatibility settings requested under an empty section", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-eslint-settings-"));
    const uri = pathToFileURL(path.join(rootPath, "fixture.js")).href;
    lumine.config.set("ide-eslint.nodePath", "vendor/modules");
    lumine.config.set("ide-eslint.run", "onSave");
    lumine.config.set("ide-eslint.quiet", true);
    lumine.config.set("ide-eslint.problems.shortenToSingleLine", true);
    lumine.config.set("ide-eslint.rulesCustomizations", [
      { rule: "no-*", severity: "warn", fixability: "fixable" },
    ]);

    const settings = await adapter.getWorkspaceConfiguration("", uri);
    expect(settings.validate).toBe("on");
    expect(settings.packageManager).toBe("npm");
    expect(settings.useESLintClass).toBe(true);
    expect(settings.useFlatConfig).toBe(true);
    expect(settings.experimental).toEqual({ useFlatConfig: false });
    expect(settings.nodePath).toBe("vendor/modules");
    expect(settings.run).toBe("onSave");
    expect(settings.quiet).toBe(true);
    expect(settings.problems.shortenToSingleLine).toBe(true);
    expect(settings.rulesCustomizations[0].rule).toBe("no-*");
    expect(settings.rulesCustomizations[0].fixable).toBe(true);
    expect(settings.rulesCustomizations[0].fixability).toBeUndefined();
    expect(settings.workingDirectory).toEqual({ mode: "location" });
    expect(settings.workspaceFolder.uri).toBe(pathToFileURL(rootPath).href);
    expect(settings.codeAction.disableRuleComment).toEqual({
      enable: true,
      location: "separateLine",
      commentStyle: "line",
    });
    expect(settings.codeAction.showDocumentation.enable).toBe(true);
    expect(await adapter.getWorkspaceConfiguration("eslint", uri)).toEqual(settings);
    expect(adapter.getWorkspaceConfiguration("unknown", uri)).toBeUndefined();
    fs.rmSync(rootPath, { recursive: true, force: true });
  });

  it("uses the session root for unscoped settings and reads new configuration on the next lookup", async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ide-eslint-roots-"));
    try {
      const first = path.join(directory, "first");
      const second = path.join(directory, "second");
      await Promise.all([fs.promises.mkdir(first), fs.promises.mkdir(second)]);
      await fs.promises.writeFile(path.join(second, ".eslintrc.json"), "{}");
      spyOn(lumine.project, "getPaths").and.returnValue([first, second]);
      const context = { rootPath: second };
      const [startup, workspace] = await Promise.all([
        adapter.getSettings(context),
        adapter.getWorkspaceConfiguration("eslint", undefined, context),
      ]);
      expect(startup.workspaceFolder.uri).toBe(pathToFileURL(second).href);
      expect(startup.useFlatConfig).toBeFalse();
      expect(workspace).toEqual(startup);
      await fs.promises.writeFile(path.join(second, "eslint.config.js"), "");
      expect((await adapter.getSettings(context)).useFlatConfig).toBeTrue();
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });

  it("uses explicit null and complete nested objects for server-sensitive defaults", async () => {
    const settings = await adapter.getSettings();
    expect(settings.nodePath).toBeNull();
    expect(settings.options).toEqual({});
    expect(settings.rulesCustomizations).toEqual([]);
    expect(settings.codeActionOnSave).toEqual({ mode: "all" });
    expect(settings.problems).toEqual({ shortenToSingleLine: false });
  });

  it("maps feature switches onto document-scoped server settings", async () => {
    lumine.config.set("ide-eslint.features.diagnostics", false);
    lumine.config.set("ide-eslint.features.format", false);
    lumine.config.set("ide-eslint.features.codeActions", false);
    const uri = pathToFileURL(path.join(__dirname, "fixture.js")).href;
    const settings = await adapter.getWorkspaceConfiguration("", uri);
    expect(settings.validate).toBe("off");
    expect(settings.format).toBe(false);
    expect(settings.codeAction.disableRuleComment.enable).toBe(false);
    expect(settings.codeAction.showDocumentation.enable).toBe(false);
    expect((await adapter.getSettings()).validate).toBe("on");
    expect(Object.keys(require("../package.json").configSchema.features.properties)).toEqual([
      "diagnostics",
      "format",
      "codeActions",
    ]);
  });

  it("preserves grammar-scoped feature overrides", async () => {
    const jsUri = pathToFileURL(path.join(__dirname, "fixture.js")).href;
    const tsUri = pathToFileURL(path.join(__dirname, "fixture.ts")).href;
    lumine.config.set("ide-eslint.features.diagnostics", false);
    lumine.config.set("ide-eslint.features.diagnostics", true, {
      scopeSelector: ".source.ts",
    });
    expect((await adapter.getWorkspaceConfiguration("", jsUri)).validate).toBe("off");
    expect((await adapter.getWorkspaceConfiguration("", tsUri)).validate).toBe("on");
    // The unscoped startup payload must not globally turn the server off.
    expect((await adapter.getSettings()).validate).toBe("on");
  });

  it("restarts when launch-time engine fallback policy changes", () => {
    expect(adapter.restartKeyPaths).toEqual([
      "ide-eslint.serverPath",
      "ide-eslint.useBuiltin",
      "ide-eslint.configurationMode",
    ]);
  });

  it("describes every titled configuration setting", () => {
    const pkg = require("../package.json");
    const missing = [];
    const visit = (value, keyPath = "") => {
      if (value?.title && !value.description) missing.push(keyPath);
      for (const [key, child] of Object.entries(value?.properties || {}))
        visit(child, keyPath ? `${keyPath}.${key}` : key);
    };
    visit({ properties: pkg.configSchema });
    expect(missing).toEqual([]);
    expect(pkg.keywords.some((keyword) => pkg.name.includes(keyword))).toBe(false);
  });
});

describe("ide-eslint protocol extensions", () => {
  let adapter;
  let disposable;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-eslint")).mainModule;
    ({ adapter, disposable } = registerAdapter());
  });

  afterEach(async () => {
    disposable.dispose();
    await lumine.packages.deactivatePackage("ide-eslint");
  });

  it("opens rule documentation requested by the server", async () => {
    spyOn(lumine.shell, "openExternal").and.returnValue(Promise.resolve());
    const url = "https://eslint.org/docs/latest/rules/semi";
    expect(
      await adapter.handleServerRequest("eslint/openDoc", { url }, { session: {} }),
    ).toBeNull();
    expect(lumine.shell.openExternal).toHaveBeenCalledOnceWith(url);
  });

  it("rejects unsupported rule-documentation protocols", async () => {
    spyOn(lumine.shell, "openExternal").and.resolveTo();
    spyOn(lumine.notifications, "addWarning");

    expect(
      await adapter.handleServerRequest(
        "eslint/openDoc",
        { url: "javascript:alert(1)" },
        { session: {} },
      ),
    ).toBeNull();
    expect(lumine.shell.openExternal).not.toHaveBeenCalled();
    expect(lumine.notifications.addWarning).toHaveBeenCalledWith(
      "ESLint Language Server returned an unsupported documentation URL.",
      { dismissable: true },
    );
  });

  it("reports a failure to open rule documentation", async () => {
    const error = new Error("no browser");
    spyOn(lumine.shell, "openExternal").and.rejectWith(error);
    spyOn(lumine.notifications, "addWarning");

    expect(
      await adapter.handleServerRequest(
        "eslint/openDoc",
        { url: "https://eslint.org/docs/latest/rules/semi" },
        { session: {} },
      ),
    ).toBeNull();
    expect(lumine.notifications.addWarning).toHaveBeenCalledWith(
      "Unable to open the ESLint documentation.",
      { detail: error.message, dismissable: true },
    );
  });

  it("handles missing setup and failed probes without rejecting the server", async () => {
    const session = {};
    spyOn(lumine.notifications, "addHint");
    const missingConfig = (uri) => ({ message: "No configuration found", document: { uri } });
    // The server asks once per document; the remedy is the same for all of
    // them, so each condition is hinted at once for the whole session.
    await adapter.handleServerRequest("eslint/noConfig", missingConfig("file:///a.js"), {
      session,
    });
    await adapter.handleServerRequest("eslint/noConfig", missingConfig("file:///b.js"), {
      session,
    });
    for (const uri of ["file:///a.js", "file:///b.js", "file:///c.js"]) {
      await adapter.handleServerRequest("eslint/noLibrary", { source: { uri } }, { session });
    }
    expect(
      await adapter.handleServerRequest(
        "eslint/probeFailed",
        { textDocument: { uri: "file:///fixture.js" } },
        { session },
      ),
    ).toBeNull();
    // Neither condition is a failure, so both arrive as autohiding hints
    // rather than as a dismissable box per file.
    expect(lumine.notifications.addHint.calls.count()).toBe(2);
    expect(lumine.notifications.addHint.calls.first().args[1].dismissable).toBeUndefined();
    // A restarted server is a new session, and hints again.
    await adapter.handleServerRequest(
      "eslint/noLibrary",
      { source: { uri: "file:///a.js" } },
      { session: {} },
    );
    expect(lumine.notifications.addHint.calls.count()).toBe(3);
  });

  it("surfaces output once while accepting status notifications", () => {
    spyOn(lumine.notifications, "addHint");
    const session = {};
    adapter.handleServerNotification("eslint/status", { state: 1 }, { session });
    adapter.handleServerNotification("eslint/showOutputChannel", undefined, { session });
    adapter.handleServerNotification("eslint/showOutputChannel", undefined, { session });
    expect(lumine.notifications.addHint.calls.count()).toBe(1);
  });

  it("reports an intercepted exit once per live session and unwraps both payload shapes", () => {
    spyOn(lumine.notifications, "addError");
    const running = { state: "running" };
    adapter.handleServerNotification("eslint/exitCalled", [[0, "Error: stack"]], {
      session: running,
    });
    adapter.handleServerNotification("eslint/exitCalled", [[0, "duplicate stack"]], {
      session: running,
    });

    expect(lumine.notifications.addError.calls.count()).toBe(1);
    const [title, options] = lumine.notifications.addError.calls.mostRecent().args;
    expect(title).toBe("ESLint Language Server is stopping unexpectedly");
    expect(options.detail).toBe("Exit code: 0");
    expect(options.stack).toBe("Error: stack");
    expect(options.dismissable).toBe(true);

    adapter.handleServerNotification("eslint/exitCalled", [2, "plugin stack"], {
      session: { state: "starting" },
    });
    expect(lumine.notifications.addError.calls.count()).toBe(2);
    const nextOptions = lumine.notifications.addError.calls.mostRecent().args[1];
    expect(nextOptions.detail).toBe("Exit code: 2");
    expect(nextOptions.stack).toBe("plugin stack");
  });

  it("ignores the server's own intercepted exits during orderly shutdown", () => {
    spyOn(lumine.notifications, "addError");
    for (const state of ["stopping", "stopped"]) {
      adapter.handleServerNotification("eslint/exitCalled", [[0, "framework stack"]], {
        session: { state },
      });
    }
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
  });
});

describe("ide-eslint feature contracts", () => {
  const features = ["diagnostics", "format", "codeActions"];
  const definitions = require("../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-eslint");
  });

  afterEach(async () => {
    for (const feature of features) lumine.config.unset(`ide-eslint.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-eslint");
  });

  for (const feature of features) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      expect(definitions[feature].type).toBe("boolean");
      expect(definitions[feature].default).toBe(true);
      const keyPath = `ide-eslint.features.${feature}`;
      expect(lumine.config.get(keyPath)).toBe(true);
      lumine.config.set(keyPath, false);
      expect(lumine.config.get(keyPath)).toBe(false);
    });
  }
});

describe("ide-eslint shared server resolution", () => {
  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../lib/server");
    const launch = await resolveWithContext(context, process.execPath);
    expect(launch.command).toBe(process.execPath);
    expect(launch.version).toBeUndefined();
    expect(getManagedServer).not.toHaveBeenCalled();
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../lib/server");
    await expectAsync(resolveWithContext(context, "")).toBeRejectedWithError(
      "The managed installation is corrupt.",
    );
    expect(getManagedServer).toHaveBeenCalledOnceWith();
  });

  it("preserves an unavailable selection as null", async () => {
    const { resolveServer: resolveWithContext } = require("../lib/server");
    const resolver = { select: jasmine.createSpy("select").and.resolveTo(null) };
    expect(await resolveWithContext({ rootPath: __dirname, resolver }, "")).toBeNull();
  });
});
