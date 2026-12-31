const path = require("path");
const { fileURLToPath, pathToFileURL } = require("url");
const { resolveServer, managedServer } = require("./server");
const { handleServerRequest, handleServerNotification } = require("./messages");
const { configurationFor, containsPath } = require("./engine");
const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");

const GRAMMAR_SCOPES = [
  "source.js",
  "source.jsx",
  "source.es6",
  "source.js.jsx",
  "source.babel",
  "source.js-semantic",
  "source.ts",
  "source.tsx",
];

const setting = (key, scope) =>
  scope
    ? lumine.config.get(`ide-eslint.${key}`, { scope: [scope] })
    : lumine.config.get(`ide-eslint.${key}`);

const grammarScopeFor = (scopeUri) => {
  let extension = "";
  try {
    if (scopeUri?.startsWith("file:"))
      extension = path.extname(fileURLToPath(scopeUri)).toLowerCase();
  } catch {
    return "source.js";
  }
  if ([".tsx", ".ctsx", ".mtsx"].includes(extension)) return "source.tsx";
  if ([".ts", ".cts", ".mts"].includes(extension)) return "source.ts";
  return "source.js";
};

const featureSetting = (name, scopeUri) =>
  scopeUri ? setting(`features.${name}`, grammarScopeFor(scopeUri)) : true;

const filePathFor = (scopeUri) => {
  try {
    if (scopeUri?.startsWith("file:")) return fileURLToPath(scopeUri);
  } catch {
    // Invalid URIs use session defaults.
  }
};

const workspaceFolderFor = (filePath, sessionRoot) => {
  const projectRoots = lumine.project.getPaths();
  const root = filePath
    ? [...projectRoots, ...(sessionRoot ? [sessionRoot] : [])]
        .filter((candidate) => containsPath(candidate, filePath))
        .sort((left, right) => right.length - left.length)[0] || path.dirname(filePath)
    : sessionRoot || projectRoots[0];
  if (!root) return undefined;
  return root;
};

const settingsFor = async (scopeUri, context) => {
  const codeActions = featureSetting("codeActions", scopeUri);
  const filePath = filePathFor(scopeUri);
  const rootPath = workspaceFolderFor(filePath, context?.rootPath);
  const workspaceFolder = rootPath && {
    uri: pathToFileURL(rootPath).href,
    name: path.basename(rootPath) || rootPath,
  };
  const mode = setting("configurationMode") ?? "auto";
  const useFlatConfig =
    rootPath && mode === "auto"
      ? (await configurationFor(rootPath, filePath)).useFlatConfig
      : mode !== "legacy";
  const codeActionOnSaveRules = setting("codeActionOnSave.rules") || [];
  const rulesCustomizations = (setting("rulesCustomizations") || []).map(
    ({ fixability, ...customization }) => ({
      ...customization,
      ...(fixability === "fixable"
        ? { fixable: true }
        : fixability === "unfixable"
          ? { fixable: false }
          : {}),
    }),
  );
  return {
    validate: featureSetting("diagnostics", scopeUri) ? "on" : "off",
    // The extracted server eagerly runs the named package manager before
    // checking the project. Our launcher already owns that last lookup.
    // Configured servers still receive the user's normal ESLint settings.
    ...(context?.launch?.env?.LUMINE_ESLINT_ENGINE_OPTIONS
      ? {}
      : { packageManager: setting("packageManager") }),
    useESLintClass: true,
    useFlatConfig,
    // vscode-langservers-extracted 4.10's experimental loader expects a
    // FlatESLint export removed by ESLint 10. The normal ESLint loader supports
    // both flat and legacy configuration through `useFlatConfig`.
    experimental: { useFlatConfig: false },
    options: setting("options") || {},
    run: setting("run"),
    onIgnoredFiles: setting("onIgnoredFiles"),
    quiet: setting("quiet"),
    rulesCustomizations,
    problems: { shortenToSingleLine: setting("problems.shortenToSingleLine") },
    // The server treats undefined as a path and calls path.isAbsolute on it.
    nodePath: setting("nodePath") || null,
    workingDirectory: { mode: setting("workingDirectory") },
    ...(workspaceFolder ? { workspaceFolder } : {}),
    format: featureSetting("format", scopeUri),
    codeActionOnSave: {
      mode: setting("codeActionOnSave.mode"),
      // The extracted server interprets an empty array as "disable every
      // rule", while absence means its normal fix-all behavior.
      ...(codeActionOnSaveRules.length ? { rules: codeActionOnSaveRules } : {}),
    },
    codeAction: {
      disableRuleComment: {
        enable: codeActions && setting("codeAction.disableRuleComment"),
        location: setting("codeAction.disableRuleCommentLocation"),
        commentStyle: "line",
      },
      showDocumentation: {
        enable: codeActions && setting("codeAction.showDocumentation"),
      },
    },
  };
};

function connectService(owner, connections, service, open, onChange) {
  if (!connections || owner.disposed) return new Disposable();
  // Priority belongs to each registration. Equal payloads share the same
  // adapter or delegate until their last registration is withdrawn.
  const active = () => [...connections.values()].at(-1);
  const existing = [...connections.values()].find((entry) => entry.service === service);
  const entry = existing ?? { service, resource: open(service) };
  if (owner.disposed) {
    if (!existing) entry.resource?.dispose();
    return new Disposable();
  }

  const previous = active();
  const edge = {};
  connections.set(edge, entry);
  const registration = new Disposable(() => {
    owner.remove(registration);
    const current = active();
    connections.delete(edge);
    const remaining = [...connections.values()];
    const next = remaining.at(-1);
    const retained = remaining.includes(entry);
    try {
      if (!owner.disposed && current !== next) onChange(next, current, retained);
    } finally {
      if (!retained) entry.resource?.dispose();
    }
  });
  owner.add(registration);
  try {
    if (previous !== entry) onChange(entry, previous, true);
  } catch (error) {
    registration.dispose();
    throw error;
  }
  return registration;
}

module.exports = {
  activate() {
    this.treeSelection = new ServiceSelection({
      onDidChange: () => lumine.commands.invalidateAvailability(),
    });
    this.busySelection = new ServiceSelection({
      onDidChange: () => this.scanner?.refreshBusyMessage(),
    });
    this.disposables = new CompositeDisposable(this.treeSelection, this.busySelection);
    this.ideConnections = new Map();
    this.linterConnections = new Map();
    this.scanMessages = [];
    this.scanSnapshotPublished = false;
    this.disposables.add(
      lumine.commands.add("lumine-workspace", {
        "ide-eslint:lint-projects": {
          description: "Run ESLint over every supported file in the project folders.",
          isAvailable: () => this.canScan(false),
          didDispatch: () => this.ensureScanner().run(),
        },
        "ide-eslint:lint-selected": {
          description: "Run ESLint over selected tree-view files and folders.",
          isAvailable: () => this.canScan(true),
          didDispatch: () => this.ensureScanner().runSelected(),
        },
      }),
      lumine.project.onDidChangePaths(() => {
        this.scanner?.dispose();
        this.publishScanMessages([]);
      }),
    );
  },

  canScan(selected = false) {
    if (!this.indieDelegate || this.scanner?.scanning) return false;
    return selected
      ? Boolean(this.treeView?.getSelectionSnapshot?.().count)
      : lumine.project.getPaths().length > 0;
  },

  deactivate() {
    this.scanner?.dispose();
    this.scanner = null;
    this.projectDiagnostics?.dispose();
    this.projectDiagnostics = null;
    this.ide = null;
    this.ideConnections = null;
    this.indieDelegate = null;
    this.linterConnections = null;
    lumine.commands.invalidateAvailability();
    this.busySelection = null;
    this.treeSelection = null;
    this.scanMessages = [];
    this.scanSnapshotPublished = false;
    this.disposables?.dispose();
  },

  ensureScanner() {
    if (!this.scanner) {
      const ProjectScanner = require("./project-scanner");
      this.scanner = new ProjectScanner({
        hasDelegate: () => Boolean(this.indieDelegate),
        isPathIgnored: (filePath) => this.indieDelegate?.isPathIgnored?.(filePath) ?? false,
        getBusySignal: () => this.busySignal,
        getTreeView: () => this.treeView,
        getSettings: () => ({
          configurationMode: setting("configurationMode"),
          workingDirectory: setting("workingDirectory"),
          packageManager: setting("packageManager"),
          nodePath: setting("nodePath"),
          useBuiltin: setting("useBuiltin"),
          options: setting("options") || {},
          quiet: setting("quiet"),
          rulesCustomizations: setting("rulesCustomizations") || [],
          shortenToSingleLine: setting("problems.shortenToSingleLine"),
        }),
        publish: (messages) => this.publishScanMessages(messages, { showProjectView: true }),
      });
    }
    return this.scanner;
  },

  publishScanMessages(messages = this.scanMessages || [], options) {
    this.scanMessages = messages;
    // Service attachment clears a fresh delegate, but has no scan to reconcile
    // against live server reports. Start that observer graph for a real scan,
    // including an explicitly requested empty result, and keep it for clears.
    if (
      this.scanSnapshotPublished ||
      !Array.isArray(messages) ||
      messages.length > 0 ||
      options !== undefined
    ) {
      this.scanSnapshotPublished = true;
      this.ensureProjectDiagnostics();
    }
    const publisher = this.projectDiagnostics || this.indieDelegate;
    publisher?.setAllMessages(messages, options);
  },

  ensureProjectDiagnostics() {
    if (
      !this.projectDiagnostics &&
      this.scanSnapshotPublished &&
      this.indieDelegate &&
      this.ide?.createProjectDiagnostics
    ) {
      this.projectDiagnostics = this.ide.createProjectDiagnostics("ide-eslint", this.indieDelegate);
    }
    return this.projectDiagnostics;
  },

  updateProjectDiagnostics() {
    this.projectDiagnostics?.dispose();
    this.projectDiagnostics = null;
    this.ensureProjectDiagnostics();
    this.publishScanMessages();
  },

  consumeLinterRegistry(registerIndie) {
    return connectService(
      this.disposables,
      this.linterConnections,
      registerIndie,
      (register) => register({ name: "ESLint/Project", deleteOnOpen: false }),
      (current, previous, previousRetained) => {
        this.indieDelegate = current?.resource ?? null;
        if (previous) this.scanner?.dispose();
        this.scanMessages = [];
        this.scanSnapshotPublished = false;
        this.updateProjectDiagnostics();
        if (previousRetained) previous?.resource?.setAllMessages?.([]);
        lumine.commands.invalidateAvailability();
      },
    );
  },

  get busySignal() {
    return this.busySelection?.current ?? null;
  },

  consumeBusySignal(service, delivery) {
    return this.busySelection?.add(service, delivery) ?? new Disposable();
  },

  get treeView() {
    return this.treeSelection?.current ?? null;
  },

  consumeTreeViewSelection(service, delivery) {
    return this.treeSelection?.add(service, delivery) ?? new Disposable();
  },

  provideBackgroundTips() {
    return {
      packageName: "ide-eslint",
      tips: [
        "{% if keys['ide-eslint:lint-projects'] %}You can check every JavaScript and TypeScript file in the project with {{ 'ide-eslint:lint-projects' | keystroke }}{% else %}Use Packages > IDE ESLint > Lint Projects to check files you have not opened, or Lint Selected to check selected tree-view files and folders.{% endif %}",
      ],
    };
  },

  consumeIde(service) {
    return connectService(
      this.disposables,
      this.ideConnections,
      service,
      (provider) =>
        provider.registerAdapter(this.createAdapter(provider.supportsManagedNpmOverrides === true)),
      (current) => {
        this.ide = current?.service ?? null;
        this.updateProjectDiagnostics();
      },
    );
  },

  createAdapter(withManagedServer = true) {
    return {
      id: "ide-eslint",
      displayName: "ESLint Language Server",
      grammarScopes: GRAMMAR_SCOPES,
      languageIdForScope(scope, { filePath } = {}) {
        if (scope === "source.tsx") return "typescriptreact";
        if (scope === "source.ts") return "typescript";
        if (scope === "source.js" && path.extname(filePath || "").toLowerCase() === ".jsx")
          return "javascriptreact";
        if (["source.jsx", "source.js.jsx", "source.babel"].includes(scope))
          return "javascriptreact";
        return "javascript";
      },
      sessionScope: "project-root",
      settingsKeyPaths: ["ide-eslint"],
      restartKeyPaths: [
        "ide-eslint.serverPath",
        "ide-eslint.useBuiltin",
        "ide-eslint.configurationMode",
        "ide-eslint.packageManager",
      ],
      ...(withManagedServer ? { managedServer } : {}),
      async resolveServer(context) {
        return resolveServer(context, setting("serverPath"), {
          rootPath: context.rootPath,
          useBuiltin: setting("useBuiltin"),
          configurationMode: setting("configurationMode"),
          packageManager: setting("packageManager"),
        });
      },
      getSettings(context) {
        return settingsFor(undefined, context);
      },
      getWorkspaceConfiguration(section, scopeUri, context) {
        if (section === "" || section === "eslint" || section === undefined)
          return settingsFor(scopeUri, context);
        return undefined;
      },
      handleServerRequest,
      handleServerNotification,
    };
  },
};
