const { serverContext } = require("./server-context");
const childProcess = require("child_process");
const { createRequire } = require("node:module");
const path = require("path");
const { pathToFileURL } = require("url");

const requireIde = createRequire(
  path.join(lumine.packages.resolvePackagePath("ide"), "package.json"),
);
const { configurationContext, workspaceConfiguration } = requireIde(
  "./lib/workspace-configuration",
);
const { createMessageConnection, StreamMessageReader, StreamMessageWriter } =
  requireIde("vscode-jsonrpc/node");

const TIMEOUT_MS = 10000;

const withTimeout = (promise, label, timeout = TIMEOUT_MS) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeout}ms`)), timeout);
    }),
  ]).finally(() => clearTimeout(timer));
};

const capabilities = () => ({
  workspace: {
    applyEdit: true,
    configuration: true,
    workspaceFolders: true,
    workspaceEdit: {
      documentChanges: true,
      resourceOperations: ["create", "rename", "delete"],
    },
    didChangeConfiguration: { dynamicRegistration: true },
    didChangeWatchedFiles: { dynamicRegistration: true, relativePatternSupport: true },
    diagnostics: { refreshSupport: true },
  },
  textDocument: {
    synchronization: {
      dynamicRegistration: false,
      willSave: false,
      willSaveWaitUntil: true,
      didSave: true,
    },
    formatting: { dynamicRegistration: true },
    codeAction: {
      dynamicRegistration: true,
      isPreferredSupport: true,
      disabledSupport: true,
      dataSupport: true,
      codeActionLiteralSupport: {
        codeActionKind: {
          valueSet: [
            "",
            "quickfix",
            "refactor",
            "refactor.extract",
            "refactor.inline",
            "refactor.rewrite",
            "source",
            "source.organizeImports",
            "source.fixAll",
            "source.fixAll.eslint",
          ],
        },
      },
      resolveSupport: { properties: ["edit", "command"] },
    },
    diagnostic: { dynamicRegistration: false, relatedDocumentSupport: true },
    publishDiagnostics: {
      relatedInformation: true,
      tagSupport: { valueSet: [1, 2] },
      versionSupport: true,
      codeDescriptionSupport: true,
      dataSupport: true,
    },
  },
  window: { workDoneProgress: true, showDocument: { support: true } },
  general: { positionEncodings: ["utf-16"] },
});

class LiveLspClient {
  constructor(adapter, rootPath) {
    this.adapter = adapter;
    this.rootPath = rootPath;
    this.notifications = [];
    this.registrations = [];
    this.appliedEdits = [];
    this.stderr = "";
    this.state = "stopped";
    this.stopPromise = null;
  }

  configurationContext() {
    return configurationContext(this.rootPath, this.launch, this.session);
  }

  configuration(items) {
    return workspaceConfiguration(this.adapter, items, this.configurationContext());
  }

  async start() {
    this.state = "starting";
    const launch = await this.adapter.resolveServer(serverContext({ rootPath: this.rootPath }));
    this.launch = launch;
    this.child = childProcess.spawn(launch.command, launch.args || [], {
      cwd: launch.cwd || this.rootPath,
      env: { ...process.env, ...(launch.env || {}) },
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (chunk) => (this.stderr += chunk.toString()));
    this.connection = createMessageConnection(
      new StreamMessageReader(this.child.stdout),
      new StreamMessageWriter(this.child.stdin),
      {
        error: (message) => (this.stderr += `${message}\n`),
        warn: (message) => (this.stderr += `${message}\n`),
        info() {},
        log() {},
      },
    );
    this.connection.onNotification((method, params) => {
      this.adapter.handleServerNotification?.(method, params, { session: this });
      this.notifications.push({ method, params });
    });
    this.connection.onRequest("workspace/configuration", ({ items }) => this.configuration(items));
    this.connection.onRequest("client/registerCapability", ({ registrations }) => {
      this.registrations.push(...registrations);
      return null;
    });
    this.connection.onRequest("client/unregisterCapability", (params) => {
      // LSP 3.17 retains the historical `unregisterations` misspelling.
      const entries = params.unregisterations || params.unregistrations || [];
      const ids = new Set(entries.map(({ id }) => id));
      this.registrations = this.registrations.filter(({ id }) => !ids.has(id));
      return null;
    });
    this.connection.onRequest("workspace/workspaceFolders", () => this.workspaceFolders);
    this.connection.onRequest("workspace/applyEdit", (params) => {
      this.appliedEdits.push(params);
      return { applied: true };
    });
    this.connection.onRequest("window/workDoneProgress/create", () => null);
    this.connection.onRequest("window/showDocument", () => ({ success: true }));
    this.connection.onRequest("workspace/diagnostic/refresh", () => {
      this.diagnosticRefreshes = (this.diagnosticRefreshes || 0) + 1;
      return null;
    });
    this.connection.onRequest((method, params) =>
      this.adapter.handleServerRequest?.(method, params, { session: this }),
    );
    this.connection.listen();

    const rootUri = pathToFileURL(this.rootPath).href;
    this.workspaceFolders = [{ uri: rootUri, name: path.basename(this.rootPath) }];
    this.initializeResult = await this.request("initialize", {
      processId: process.pid,
      clientInfo: { name: "Lumine adapter integration specs", version: "1.0.0" },
      rootUri,
      workspaceFolders: this.workspaceFolders,
      capabilities: capabilities(),
      initializationOptions: await this.adapter.getInitializationOptions?.({
        rootPath: this.rootPath,
        rootUri,
      }),
    });
    this.connection.sendNotification("initialized", {});
    const settings = (await this.adapter.getSettings?.(this.configurationContext())) ?? {};
    this.connection.sendNotification("workspace/didChangeConfiguration", { settings });
    this.state = "running";
    return this.initializeResult;
  }

  request(method, params, timeout) {
    return withTimeout(
      this.connection.sendRequest(method, params),
      `${this.adapter.displayName} ${method}; stderr: ${this.stderr}`,
      timeout,
    );
  }

  notify(method, params) {
    return this.connection.sendNotification(method, params);
  }

  open(uri, languageId, text, version = 1) {
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version, text },
    });
  }

  change(uri, text, version = 2) {
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
  }

  closeDocument(uri) {
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  messages(method) {
    return this.notifications.filter((message) => message.method === method);
  }

  async waitFor(check, label, timeout = TIMEOUT_MS) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`${label} timed out; stderr: ${this.stderr}`);
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    if (!this.connection || this.state === "stopped") return Promise.resolve();
    this.state = "stopping";
    this.stopPromise = (async () => {
      try {
        await withTimeout(this.connection.sendRequest("shutdown"), "shutdown", 2000);
        this.connection.sendNotification("exit");
      } catch {
        this.child?.kill();
      }
      if (this.child.exitCode === null) {
        await Promise.race([
          new Promise((resolve) => this.child.once("exit", resolve)),
          new Promise((resolve) =>
            setTimeout(() => {
              this.child.kill();
              resolve();
            }, 1500),
          ),
        ]);
      }
      this.connection.dispose();
      this.connection = null;
      this.state = "stopped";
    })();
    return this.stopPromise;
  }
}

exports.LiveLspClient = LiveLspClient;
exports.fileUri = (filePath) => pathToFileURL(filePath).href;
exports.position = (line, character) => ({ line, character });
