const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { installProjectESLint } = require("../../spec/helpers/project-eslint");

describe("ESLint real project containment", () => {
  let directory, root, file, previousPaths, main, engine;
  beforeEach(async () => {
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "eslint-containment-")),
    );
    root = path.join(directory, "project");
    fs.mkdirSync(path.join(root, "..config"), { recursive: true });
    file = path.join(root, "..config", "source.js");
    fs.writeFileSync(file, "const unused = 1;\n");
    fs.writeFileSync(
      path.join(root, "..config", ".eslintrc.json"),
      JSON.stringify({
        root: true,
        parserOptions: { ecmaVersion: 2021 },
        rules: { "no-unused-vars": "error" },
      }),
    );
    previousPaths = lumine.project.getPaths();
    lumine.project.setPaths([root]);
    main = (await lumine.packages.activatePackage("ide-eslint")).mainModule;
    engine = require("../../lib/engine");
    // Keep the real worker and engine while isolating this containment test
    // from global package-manager discovery and the user's installed ESLint.
    installProjectESLint(root);
    lumine.config.unset("ide-eslint.nodePath");
    lumine.config.set("ide-eslint.configurationMode", "auto");
    lumine.config.set("ide-eslint.useBuiltin", true);
    lumine.config.set("ide-eslint.workingDirectory", "auto");
    // Scanning a dot directory is explicit here; retain ESLint's default
    // ignore policy everywhere else while testing containment and discovery.
    lumine.config.set("ide-eslint.options", { ignore: false });
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-eslint");
    lumine.project.setPaths(previousPaths);
    for (const key of [
      "configurationMode",
      "useBuiltin",
      "workingDirectory",
      "options",
      "nodePath",
    ])
      lumine.config.unset(`ide-eslint.${key}`);
    fs.unlinkSync(path.join(root, "node_modules", "eslint", "index.js"));
    fs.rmdirSync(path.join(root, "node_modules", "eslint"));
    fs.rmdirSync(path.join(root, "node_modules"));
    for (const name of ["source.js", ".eslintrc.json"])
      fs.unlinkSync(path.join(root, "..config", name));
    fs.rmdirSync(path.join(root, "..config"));
    fs.rmdirSync(root);
    fs.rmdirSync(directory);
  });
  it("accepts valid double-dot-prefixed segments while excluding actual parents and siblings", async () => {
    assert.equal(engine.containsPath(root, file), true);
    assert.equal(engine.containsPath(root, root), true);
    assert.equal(engine.containsPath(root, directory), false);
    assert.equal(
      engine.containsPath(root, path.join(directory, "project-sibling", "file.js")),
      false,
    );
    assert.deepEqual(await engine.configurationFor(root, file, "auto", "auto"), {
      useFlatConfig: false,
      directory: path.dirname(file),
    });
  });
  it("runs the actual selected-file worker with that directory's legacy configuration", async (t) => {
    const publications = [];
    const delegate = main.consumeLinterRegistry(() => ({
      setAllMessages(messages) {
        publications.push(...messages);
      },
      dispose() {},
    }));
    const selection = main.consumeTreeViewSelection({
      getSelectionSnapshot: () => ({ count: [file].length }),
      selectedPaths: () => [file],
    });
    const scanner = main.ensureScanner();
    const warning = t.mock.method(lumine.notifications, "addWarning");
    lumine.commands.dispatch(lumine.workspace.getElement(), "ide-eslint:lint-selected");
    assert.equal(scanner.scanning, true);
    // The first worker loads the project ESLint installation in a separate process.
    await conditionPromise(() => !scanner.scanning, "selected double-dot project scan", 30000);
    assert.ok(
      !warning.mock.calls.some(
        ({ arguments: args }) =>
          args.length === 2 &&
          isDeepStrictEqual(args[0], "ESLint selected scan skipped") &&
          args[1] != null,
      ),
    );
    assert.ok(
      !warning.mock.calls.some(
        ({ arguments: args }) =>
          args.length === 2 &&
          isDeepStrictEqual(args[0], "ESLint project scan failed") &&
          args[1] != null,
      ),
    );
    assert.equal(
      publications.some(
        (message) => message.location.file === file && message.excerpt.includes("no-unused-vars"),
      ),
      true,
    );
    selection.dispose();
    delegate.dispose();
  });
});
