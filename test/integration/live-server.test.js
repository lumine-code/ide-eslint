const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
let main;
const { LiveLspClient, fileUri, position } = require("../../spec/helpers/live-lsp-client");
const { installProjectESLint } = require("../../spec/helpers/project-eslint");

const registerAdapter = () => {
  let adapter;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
  });
  return { adapter, disposable };
};

const eslintNodePath = path.dirname(path.dirname(require.resolve("eslint/package.json")));
const bundledEslintPath = require.resolve("eslint");

const offsetAt = (text, point) => {
  const lines = text.split("\n");
  return (
    lines.slice(0, point.line).reduce((total, line) => total + line.length + 1, 0) + point.character
  );
};

const applyTextEdits = (text, edits) =>
  [...edits]
    .sort((left, right) => offsetAt(text, right.range.start) - offsetAt(text, left.range.start))
    .reduce((result, edit) => {
      const start = offsetAt(result, edit.range.start);
      const end = offsetAt(result, edit.range.end);
      return `${result.slice(0, start)}${edit.newText}${result.slice(end)}`;
    }, text);

describe("ide-eslint bundled server", () => {
  let adapter, client, disposable, rootPath;

  beforeEach(
    async () => {
      main = (await lumine.packages.activatePackage("ide-eslint")).mainModule;
      lumine.config.set("ide-eslint.nodePath", eslintNodePath);
      ({ adapter, disposable } = registerAdapter());
      rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-eslint-live-"));
      fs.writeFileSync(
        path.join(rootPath, "eslint.config.mjs"),
        [
          "export default [{",
          '  files: ["**/*.{js,jsx,ts,tsx}"],',
          "  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },",
          '  rules: { semi: ["error", "always"], quotes: ["error", "double"], "no-console": "warn" },',
          "}];",
          "",
        ].join("\n"),
      );
      client = new LiveLspClient(adapter, rootPath);
    },
    { timeout: 30000 },
  );

  afterEach(
    async () => {
      await client.stop();
      disposable.dispose();
      try {
        await fs.promises.rm(rootPath, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch (error) {
        if (process.platform !== "win32" || error.code !== "EPERM") throw error;
      }
      await lumine.packages.deactivatePackage("ide-eslint");
    },
    { timeout: 30000 },
  );

  it(
    "exercises diagnostics, every command family, code actions, formatting and lifecycle",
    { timeout: 30000 },
    async (t) => {
      const filePath = path.join(rootPath, "fixture.js");
      const source = ["const message = 'hello'", "console.log(message)", ""].join("\n");
      fs.writeFileSync(filePath, source);
      const uri = fileUri(filePath);
      const { capabilities } = await client.start();

      assert.equal(capabilities.diagnosticProvider.identifier, "eslint");
      for (const name of ["hoverProvider", "signatureHelpProvider", "completionProvider"])
        assert.equal(capabilities[name], undefined, name);
      assert.deepEqual(capabilities.codeActionProvider.codeActionKinds, [
        "quickfix",
        "source.fixAll.eslint",
      ]);
      assert.deepEqual(capabilities.executeCommandProvider.commands, [
        "eslint.applySingleFix",
        "eslint.applySuggestion",
        "eslint.applySameFixes",
        "eslint.applyAllFixes",
        "eslint.applyDisableLine",
        "eslint.applyDisableFile",
        "eslint.openRuleDoc",
      ]);

      client.open(uri, "javascript", source);
      const diagnostics = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.equal(diagnostics.kind, "full");
      assert.deepEqual(
        diagnostics.items.map(({ code }) => code),
        ["quotes", "semi", "no-console", "semi"],
      );
      assert.equal(
        diagnostics.items.every(({ codeDescription }) => codeDescription.href),
        true,
      );
      await client.waitFor(
        () => client.registrations.some(({ method }) => method === "textDocument/formatting"),
        "formatter registration",
      );
      assert.equal(client.messages("eslint/status").at(-1).params.state, 1);

      const actions = await client.request("textDocument/codeAction", {
        textDocument: { uri },
        range: { start: position(0, 0), end: position(1, 30) },
        context: { diagnostics: diagnostics.items },
      });
      const commands = actions.map(({ command }) => command?.command).filter(Boolean);
      for (const command of [
        "eslint.applySingleFix",
        "eslint.applySuggestion",
        "eslint.applySameFixes",
        "eslint.applyDisableLine",
        "eslint.applyDisableFile",
        "eslint.openRuleDoc",
      ]) {
        assert.ok(commands.includes(command));
      }
      assert.ok(commands.includes("eslint.applyAllFixes"));

      const openExternalResult = Promise.resolve();
      t.mock.method(lumine.shell, "openExternal", () => openExternalResult);
      for (const command of [
        "eslint.applySingleFix",
        "eslint.applySuggestion",
        "eslint.applySameFixes",
        "eslint.applyAllFixes",
        "eslint.applyDisableLine",
        "eslint.applyDisableFile",
        "eslint.openRuleDoc",
      ]) {
        const action = actions.find((candidate) => candidate.command?.command === command);
        await client.request("workspace/executeCommand", {
          command,
          arguments: action.command.arguments,
        });
      }
      assert.equal(client.appliedEdits.length, 6);
      assert.equal(
        client.appliedEdits.every(({ edit }) => edit.documentChanges.length > 0),
        true,
      );
      await client.waitFor(
        () => lumine.shell.openExternal.mock.callCount() > 0,
        "rule documentation request",
      );
      assert.match(
        lumine.shell.openExternal.mock.calls.at(-1).arguments[0],
        /^https:\/\/eslint\.org\/docs\/latest\/rules\//,
      );

      const fixAll = await client.request("textDocument/codeAction", {
        textDocument: { uri },
        range: { start: position(0, 0), end: position(0, 0) },
        context: { diagnostics: [], only: ["source.fixAll.eslint"] },
      });
      assert.equal(fixAll[0].kind, "source.fixAll.eslint");
      assert.ok(fixAll[0].edit.documentChanges[0].edits.length > 0);

      const formatting = await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 2, insertSpaces: true },
      });
      assert.ok(formatting.length > 0);
      assert.equal(
        applyTextEdits(source, formatting),
        ['const message = "hello";', "console.log(message);", ""].join("\n"),
      );

      const fixed = ['const message = "hello";', "void message;", ""].join("\n");
      client.change(uri, fixed);
      const cleared = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.deepEqual(cleared.items, []);

      client.closeDocument(uri);
      const closed = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.deepEqual(closed.items, []);
    },
  );

  it(
    "uses bundled ESLint v10 for flat config when no library is installed",
    { timeout: 30000 },
    async () => {
      lumine.config.unset("ide-eslint.nodePath");
      const uri = fileUri(path.join(rootPath, "fixture.js"));
      await client.start();
      client.open(uri, "javascript", "const value = 1\n");
      const diagnostics = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.equal(
        diagnostics.items.some(({ code }) => code === "semi"),
        true,
      );
      assert.equal(
        client
          .messages("window/logMessage")
          .some(({ params }) => params.message.includes(bundledEslintPath)),
        true,
        JSON.stringify({
          launch: client.launch,
          settings: await adapter.getWorkspaceConfiguration("", uri),
          nodePath: process.env.NODE_PATH,
          messages: client.messages("window/logMessage"),
        }),
      );
    },
  );

  it(
    "detects legacy config and uses ESLint v8 installed in the project",
    { timeout: 30000 },
    async () => {
      lumine.config.unset("ide-eslint.nodePath");
      const modulePath = installProjectESLint(rootPath);
      fs.rmSync(path.join(rootPath, "eslint.config.mjs"));
      fs.writeFileSync(
        path.join(rootPath, ".eslintrc.json"),
        JSON.stringify({
          parserOptions: { ecmaVersion: 2021 },
          rules: { semi: ["error", "always"] },
        }),
      );
      const uri = fileUri(path.join(rootPath, "fixture.js"));
      assert.equal((await adapter.getWorkspaceConfiguration("", uri)).useFlatConfig, false);
      await client.start();
      client.open(uri, "javascript", "const value = 1\n");
      const diagnostics = await client
        .request("textDocument/diagnostic", { textDocument: { uri } })
        .catch((error) => {
          throw new Error(
            `${error.message}; ${JSON.stringify(client.messages("window/logMessage"))}`,
          );
        });
      assert.equal(
        diagnostics.items.some(({ code }) => code === "semi"),
        true,
      );
      assert.equal(
        client
          .messages("window/logMessage")
          .some(({ params }) => params.message.includes(modulePath)),
        true,
      );
    },
  );

  it("prefers a project library over the bundled fallback", { timeout: 30000 }, async () => {
    lumine.config.set("ide-eslint.nodePath", path.join(rootPath, "missing-module-directory"));
    const modulePath = installProjectESLint(rootPath);
    const uri = fileUri(path.join(rootPath, "fixture.js"));
    await client.start();
    client.open(uri, "javascript", "const value = 1\n");
    const diagnostics = await client.request("textDocument/diagnostic", { textDocument: { uri } });
    assert.equal(
      diagnostics.items.some(({ code }) => code === "semi"),
      true,
    );
    assert.equal(
      client
        .messages("window/logMessage")
        .some(({ params }) => params.message.includes(modulePath)),
      true,
    );
  });

  it(
    "keeps a loose ancestor installation out of a nested project's live diagnostics",
    { timeout: 30000 },
    async () => {
      const project = path.join(rootPath, "project");
      fs.mkdirSync(project);
      fs.copyFileSync(
        path.join(rootPath, "eslint.config.mjs"),
        path.join(project, "eslint.config.mjs"),
      );
      installProjectESLint(rootPath);
      lumine.config.unset("ide-eslint.nodePath");
      client = new LiveLspClient(adapter, project);
      const uri = fileUri(path.join(project, "fixture.js"));
      await client.start();
      client.open(uri, "javascript", "const value = 1\n");
      const diagnostics = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.ok(diagnostics.items.some(({ code }) => code === "semi"));
      assert.ok(
        client
          .messages("window/logMessage")
          .some(({ params }) => params.message.includes(bundledEslintPath)),
      );
    },
  );

  it(
    "keeps bundled engine fallback when launching a managed server copy",
    { timeout: 30000 },
    async () => {
      lumine.config.unset("ide-eslint.nodePath");
      const resolveServer = adapter.resolveServer;
      adapter.resolveServer = (context) =>
        resolveServer({
          ...context,
          getManagedServer: () => ({
            modulePath:
              require.resolve("vscode-langservers-extracted/bin/vscode-eslint-language-server"),
            version: "4.10.0",
          }),
        });
      const uri = fileUri(path.join(rootPath, "fixture.js"));
      await client.start();
      client.open(uri, "javascript", "const value = 1\n");
      const diagnostics = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.equal(
        diagnostics.items.some(({ code }) => code === "semi"),
        true,
      );
      assert.equal(client.launch.version, "4.10.0");
      assert.equal(
        client
          .messages("window/logMessage")
          .some(({ params }) => params.message.includes(bundledEslintPath)),
        true,
      );
    },
  );

  it(
    "validates every advertised language mode and applies live configuration changes",
    { timeout: 30000 },
    async () => {
      const fixtures = [
        ["fixture.js", "source.js", "javascript"],
        ["fixture.jsx", "source.js", "javascriptreact"],
        ["fixture.ts", "source.ts", "typescript"],
        ["fixture.tsx", "source.tsx", "typescriptreact"],
      ];
      await client.start();
      for (const [name, scope, expectedLanguageId] of fixtures) {
        const filePath = path.join(rootPath, name);
        const source = "const value = 1\n";
        fs.writeFileSync(filePath, source);
        const uri = fileUri(filePath);
        const languageId = adapter.languageIdForScope(scope, { filePath });
        assert.equal(languageId, expectedLanguageId);
        client.open(uri, languageId, source);
        const report = await client.request("textDocument/diagnostic", {
          textDocument: { uri },
        });
        assert.ok(report.items.map(({ code }) => code).includes("semi"));
      }

      await client.waitFor(
        () => client.registrations.some(({ method }) => method === "textDocument/formatting"),
        "formatter registration",
      );
      lumine.config.set("ide-eslint.features.format", false);
      client.notify("workspace/didChangeConfiguration", { settings: await adapter.getSettings() });
      await client.waitFor(
        () => !client.registrations.some(({ method }) => method === "textDocument/formatting"),
        "formatter unregistration",
      );
      await client.waitFor(() => client.diagnosticRefreshes > 0, "diagnostic refresh");

      lumine.config.set("ide-eslint.features.diagnostics", false);
      client.notify("workspace/didChangeConfiguration", { settings: await adapter.getSettings() });
      const uri = fileUri(path.join(rootPath, "fixture.js"));
      const disabled = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.deepEqual(disabled.items, []);
    },
  );

  it(
    "shuts down cleanly without reporting the server's own intercepted exits",
    { timeout: 30000 },
    async (t) => {
      t.mock.method(lumine.notifications, "addError", () => {});
      await client.start();
      const child = client.child;

      await client.stop();

      assert.equal(child.exitCode, 0);
      assert.equal(lumine.notifications.addError.mock.callCount(), 0);
    },
  );
});
