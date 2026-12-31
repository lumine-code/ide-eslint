const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { serverContext } = require("../../spec/helpers/server-context");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
let main;
const { resolveServer: resolveServerWithContext, managedServer } = require("../../lib/server");
const resolveServer = (configuredPath, managedServer = null) =>
  resolveServerWithContext(
    serverContext({ rootPath: specDirectory, managedServer }),
    configuredPath,
  );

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
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["--stdio"]);
    assert.equal(launch.startupFeatures, undefined);
  });

  it("falls back to the bundled server module", async () => {
    const launch = await resolveServer("");
    assert.equal(launch.command, process.execPath);
    assert.equal(fs.existsSync(launch.args[0]), true);
    assert.ok(launch.args[0].includes("server-launcher.js"));
    assert.equal(launch.args[2], "--stdio");
    assert.deepEqual(launch.startupFeatures, ["diagnostics", "codeActions", "format"]);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
  });

  it("prefers a managed install over the bundled server", async () => {
    const managed = {
      modulePath: require.resolve("vscode-langservers-extracted/bin/vscode-eslint-language-server"),
      version: "9.9.9",
    };
    const launch = await resolveServer("", managed);
    assert.equal(launch.args[1], managed.modulePath);
    assert.equal(launch.startupFeatures, undefined);
    // Reported in the session details, so which copy is running is visible.
    assert.equal(launch.version, "9.9.9");
    assert.equal((await resolveServer(process.execPath, managed)).command, process.execPath);
  });

  it("declares the bundled floor so uninstall falls back", () => {
    // The dependency is always present, so removing the managed copy returns to
    // a working server rather than to none.
    assert.equal(managedServer.source, "npm");
    assert.equal(managedServer.bundled, true);
    assert.ok(managedServer.module.includes("node_modules/"));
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
    assert.equal(adapter.managedServer, undefined);
    assert.equal(typeof adapter.resolveServer, "function");

    const upgraded = registerAdapter({ supportsManagedNpmOverrides: true });
    try {
      assert.deepEqual(
        upgraded.adapter.managedServer.npmOverrides,
        require("../../package.json").overrides,
      );
    } finally {
      upgraded.disposable.dispose();
    }
  });

  it("registers every JavaScript and TypeScript grammar with its protocol language ID", () => {
    assert.equal(adapter.id, "ide-eslint");
    assert.deepEqual(adapter.grammarScopes, [
      "source.js",
      "source.jsx",
      "source.es6",
      "source.js.jsx",
      "source.babel",
      "source.js-semantic",
      "source.ts",
      "source.tsx",
    ]);
    assert.equal(adapter.languageIdForScope("source.js"), "javascript");
    assert.equal(
      adapter.languageIdForScope("source.js", { filePath: path.join(specDirectory, "view.jsx") }),
      "javascriptreact",
    );
    assert.equal(adapter.languageIdForScope("source.es6"), "javascript");
    assert.equal(adapter.languageIdForScope("source.jsx"), "javascriptreact");
    assert.equal(adapter.languageIdForScope("source.babel"), "javascriptreact");
    assert.equal(adapter.languageIdForScope("source.ts"), "typescript");
    assert.equal(adapter.languageIdForScope("source.tsx"), "typescriptreact");
    assert.equal(adapter.sessionScope, "project-root");
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-eslint"]);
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
    assert.equal(settings.validate, "on");
    assert.equal(settings.packageManager, "npm");
    assert.equal(settings.useESLintClass, true);
    assert.equal(settings.useFlatConfig, true);
    assert.deepEqual(settings.experimental, { useFlatConfig: false });
    assert.equal(settings.nodePath, "vendor/modules");
    assert.equal(settings.run, "onSave");
    assert.equal(settings.quiet, true);
    assert.equal(settings.problems.shortenToSingleLine, true);
    assert.equal(settings.rulesCustomizations[0].rule, "no-*");
    assert.equal(settings.rulesCustomizations[0].fixable, true);
    assert.equal(settings.rulesCustomizations[0].fixability, undefined);
    assert.deepEqual(settings.workingDirectory, { mode: "location" });
    assert.equal(settings.workspaceFolder.uri, pathToFileURL(rootPath).href);
    assert.deepEqual(settings.codeAction.disableRuleComment, {
      enable: true,
      location: "separateLine",
      commentStyle: "line",
    });
    assert.equal(settings.codeAction.showDocumentation.enable, true);
    assert.deepEqual(await adapter.getWorkspaceConfiguration("eslint", uri), settings);
    assert.equal(adapter.getWorkspaceConfiguration("unknown", uri), undefined);
    fs.rmSync(rootPath, { recursive: true, force: true });
  });

  it("uses the session root for unscoped settings and reads new configuration on the next lookup", async (t) => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ide-eslint-roots-"));
    try {
      const first = path.join(directory, "first");
      const second = path.join(directory, "second");
      await Promise.all([fs.promises.mkdir(first), fs.promises.mkdir(second)]);
      await fs.promises.writeFile(path.join(second, ".eslintrc.json"), "{}");
      const getPathsResult = [first, second];
      t.mock.method(lumine.project, "getPaths", () => getPathsResult);
      const context = { rootPath: second };
      const [startup, workspace] = await Promise.all([
        adapter.getSettings(context),
        adapter.getWorkspaceConfiguration("eslint", undefined, context),
      ]);
      assert.equal(startup.workspaceFolder.uri, pathToFileURL(second).href);
      assert.equal(startup.useFlatConfig, false);
      assert.deepEqual(workspace, startup);
      await fs.promises.writeFile(path.join(second, "eslint.config.js"), "");
      assert.equal((await adapter.getSettings(context)).useFlatConfig, true);
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });

  it("uses explicit null and complete nested objects for server-sensitive defaults", async () => {
    const settings = await adapter.getSettings();
    assert.equal(settings.nodePath, null);
    assert.deepEqual(settings.options, {});
    assert.deepEqual(settings.rulesCustomizations, []);
    assert.deepEqual(settings.codeActionOnSave, { mode: "all" });
    assert.deepEqual(settings.problems, { shortenToSingleLine: false });
  });

  it("maps feature switches onto document-scoped server settings", async () => {
    lumine.config.set("ide-eslint.features.diagnostics", false);
    lumine.config.set("ide-eslint.features.format", false);
    lumine.config.set("ide-eslint.features.codeActions", false);
    const uri = pathToFileURL(path.join(specDirectory, "fixture.js")).href;
    const settings = await adapter.getWorkspaceConfiguration("", uri);
    assert.equal(settings.validate, "off");
    assert.equal(settings.format, false);
    assert.equal(settings.codeAction.disableRuleComment.enable, false);
    assert.equal(settings.codeAction.showDocumentation.enable, false);
    assert.equal((await adapter.getSettings()).validate, "on");
    assert.deepEqual(Object.keys(require("../../package.json").configSchema.features.properties), [
      "diagnostics",
      "format",
      "codeActions",
    ]);
  });

  it("preserves grammar-scoped feature overrides", async () => {
    const jsUri = pathToFileURL(path.join(specDirectory, "fixture.js")).href;
    const tsUri = pathToFileURL(path.join(specDirectory, "fixture.ts")).href;
    lumine.config.set("ide-eslint.features.diagnostics", false);
    lumine.config.set("ide-eslint.features.diagnostics", true, {
      scopeSelector: ".source.ts",
    });
    assert.equal((await adapter.getWorkspaceConfiguration("", jsUri)).validate, "off");
    assert.equal((await adapter.getWorkspaceConfiguration("", tsUri)).validate, "on");
    // The unscoped startup payload must not globally turn the server off.
    assert.equal((await adapter.getSettings()).validate, "on");
  });

  it("restarts when launch-time engine fallback policy changes", () => {
    assert.deepEqual(adapter.restartKeyPaths, [
      "ide-eslint.serverPath",
      "ide-eslint.useBuiltin",
      "ide-eslint.configurationMode",
      "ide-eslint.packageManager",
    ]);
  });

  it("delegates global discovery only to the package-owned server launcher", async (t) => {
    lumine.config.set("ide-eslint.packageManager", "pnpm");
    t.after(() => lumine.config.unset("ide-eslint.packageManager"));
    const rootPath = specDirectory;
    const launch = await adapter.resolveServer(serverContext({ rootPath }));
    assert.equal(JSON.parse(launch.env.LUMINE_ESLINT_ENGINE_OPTIONS).packageManager, "pnpm");
    const uri = pathToFileURL(path.join(rootPath, "fixture.js")).href;
    assert.equal((await adapter.getSettings({ rootPath, launch })).packageManager, undefined);
    const owned = await adapter.getWorkspaceConfiguration("", uri, { rootPath, launch });
    assert.equal(owned.packageManager, undefined);

    const configured = await resolveServer(process.execPath);
    const external = await adapter.getWorkspaceConfiguration("", uri, {
      rootPath,
      launch: configured,
    });
    assert.equal(external.packageManager, "pnpm");
  });

  it("describes every titled configuration setting", () => {
    const pkg = require("../../package.json");
    const missing = [];
    const visit = (value, keyPath = "") => {
      if (value?.title && !value.description) missing.push(keyPath);
      for (const [key, child] of Object.entries(value?.properties || {}))
        visit(child, keyPath ? `${keyPath}.${key}` : key);
    };
    visit({ properties: pkg.configSchema });
    assert.deepEqual(missing, []);
    assert.equal(
      pkg.keywords.some((keyword) => pkg.name.includes(keyword)),
      false,
    );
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

  it("opens rule documentation requested by the server", async (t) => {
    const openExternalResult = Promise.resolve();
    t.mock.method(lumine.shell, "openExternal", () => openExternalResult);
    const url = "https://eslint.org/docs/latest/rules/semi";
    assert.equal(
      await adapter.handleServerRequest("eslint/openDoc", { url }, { session: {} }),
      null,
    );
    assert.deepEqual(globalThis.callArgs(lumine.shell.openExternal), [[url]]);
  });

  it("rejects unsupported rule-documentation protocols", async (t) => {
    t.mock.method(lumine.shell, "openExternal", async () => {});
    t.mock.method(lumine.notifications, "addWarning", () => {});

    assert.equal(
      await adapter.handleServerRequest(
        "eslint/openDoc",
        { url: "javascript:alert(1)" },
        { session: {} },
      ),
      null,
    );
    assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
    globalThis.assertCalledWith(
      lumine.notifications.addWarning,
      "ESLint Language Server returned an unsupported documentation URL.",
      { persistent: true },
    );
  });

  it("reports a failure to open rule documentation", async (t) => {
    const error = new Error("no browser");
    const openExternalResult = error;
    t.mock.method(lumine.shell, "openExternal", async () => {
      throw openExternalResult;
    });
    t.mock.method(lumine.notifications, "addWarning", () => {});

    assert.equal(
      await adapter.handleServerRequest(
        "eslint/openDoc",
        { url: "https://eslint.org/docs/latest/rules/semi" },
        { session: {} },
      ),
      null,
    );
    globalThis.assertCalledWith(
      lumine.notifications.addWarning,
      "Unable to open the ESLint documentation.",
      { detail: error.message, persistent: true },
    );
  });

  it("handles missing setup and failed probes without rejecting the server", async (t) => {
    const session = {};
    t.mock.method(lumine.notifications, "addHint", () => {});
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
    assert.equal(
      await adapter.handleServerRequest(
        "eslint/probeFailed",
        { textDocument: { uri: "file:///fixture.js" } },
        { session },
      ),
      null,
    );
    // Neither condition is a failure, so both arrive as autohiding hints
    // rather than as a persistent box per file.
    assert.equal(lumine.notifications.addHint.mock.callCount(), 2);
    assert.equal(lumine.notifications.addHint.mock.calls[0].arguments[1].persistent, undefined);
    // A restarted server is a new session, and hints again.
    await adapter.handleServerRequest(
      "eslint/noLibrary",
      { source: { uri: "file:///a.js" } },
      { session: {} },
    );
    assert.equal(lumine.notifications.addHint.mock.callCount(), 3);
  });

  it("surfaces output once while accepting status notifications", (t) => {
    t.mock.method(lumine.notifications, "addHint", () => {});
    const session = {};
    adapter.handleServerNotification("eslint/status", { state: 1 }, { session });
    adapter.handleServerNotification("eslint/showOutputChannel", undefined, { session });
    adapter.handleServerNotification("eslint/showOutputChannel", undefined, { session });
    assert.equal(lumine.notifications.addHint.mock.callCount(), 1);
  });

  it("reports an intercepted exit once per live session and unwraps both payload shapes", (t) => {
    t.mock.method(lumine.notifications, "addError", () => {});
    const running = { state: "running" };
    adapter.handleServerNotification("eslint/exitCalled", [[0, "Error: stack"]], {
      session: running,
    });
    adapter.handleServerNotification("eslint/exitCalled", [[0, "duplicate stack"]], {
      session: running,
    });

    assert.equal(lumine.notifications.addError.mock.callCount(), 1);
    const [title, options] = lumine.notifications.addError.mock.calls.at(-1).arguments;
    assert.equal(title, "ESLint Language Server is stopping unexpectedly");
    assert.equal(options.detail, "Exit code: 0");
    assert.equal(options.stack, "Error: stack");
    assert.equal(options.persistent, true);

    adapter.handleServerNotification("eslint/exitCalled", [2, "plugin stack"], {
      session: { state: "starting" },
    });
    assert.equal(lumine.notifications.addError.mock.callCount(), 2);
    const nextOptions = lumine.notifications.addError.mock.calls.at(-1).arguments[1];
    assert.equal(nextOptions.detail, "Exit code: 2");
    assert.equal(nextOptions.stack, "plugin stack");
  });

  it("ignores the server's own intercepted exits during orderly shutdown", (t) => {
    t.mock.method(lumine.notifications, "addError", () => {});
    for (const state of ["stopping", "stopped"]) {
      adapter.handleServerNotification("eslint/exitCalled", [[0, "framework stack"]], {
        session: { state },
      });
    }
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
  });
});

describe("ide-eslint feature contracts", () => {
  const features = ["diagnostics", "format", "codeActions"];
  const definitions = require("../../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-eslint");
  });

  afterEach(async () => {
    for (const feature of features) lumine.config.unset(`ide-eslint.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-eslint");
  });

  for (const feature of features) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      assert.equal(definitions[feature].type, "boolean");
      assert.equal(definitions[feature].default, true);
      const keyPath = `ide-eslint.features.${feature}`;
      assert.equal(lumine.config.get(keyPath), true);
      lumine.config.set(keyPath, false);
      assert.equal(lumine.config.get(keyPath), false);
    });
  }
});

describe("ide-eslint shared server resolution", () => {
  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    const launch = await resolveWithContext(context, process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.version, undefined);
    assert.equal(getManagedServer.mock.callCount(), 0);
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    await assert.rejects(resolveWithContext(context, ""), {
      message: "The managed installation is corrupt.",
    });
    assert.deepEqual(globalThis.callArgs(getManagedServer), [[]]);
  });

  it("preserves an unavailable selection as null", async () => {
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    const resolver = { select: mock.fn(async () => null) };
    assert.equal(await resolveWithContext({ rootPath: specDirectory, resolver }, ""), null);
  });
});
