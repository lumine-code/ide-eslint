const { serverContext } = require("./server-context");
const path = require("path");
const { pathToFileURL } = require("url");

const { LspTestClient } = require(
  path.join(lumine.packages.resolvePackagePath("ide"), "spec", "helpers", "live-lsp-client"),
);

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

class LiveLspClient extends LspTestClient {
  constructor(adapter, rootPath) {
    super(adapter, rootPath, { shutdownTimeout: 2000, exitTimeout: 1500 });
    this.registrations = [];
    this.appliedEdits = [];
    this.state = "stopped";
  }

  recordNotification(method, params) {
    this.adapter.handleServerNotification?.(method, params, { session: this });
    this.notifications.push({ method, params });
  }

  async start() {
    this.state = "starting";
    const launch = await this.adapter.resolveServer(serverContext({ rootPath: this.rootPath }));
    this.connect(launch);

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

  async stop() {
    if (this.state === "stopped") return;
    this.state = "stopping";
    try {
      await super.stop();
    } finally {
      this.state = "stopped";
    }
  }
}

exports.LiveLspClient = LiveLspClient;
exports.fileUri = (filePath) => pathToFileURL(filePath).href;
exports.position = (line, character) => ({ line, character });
