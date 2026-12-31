const path = require("path");
const { languageServerFiles, resolveInstalled, resolveWithFallback } = require("./engine");
const createGlobalLookup = require("./global-node-path");

const serverModule = path.resolve(process.argv[2]);
const files = languageServerFiles(serverModule);
const originalResolve = files.resolve;
const options = JSON.parse(process.env.LUMINE_ESLINT_ENGINE_OPTIONS || "{}");
const globalPath = createGlobalLookup(options.packageManager);

// The server first tries an explicitly configured module directory. Its
// second request follows the same project, global and bundled order as scans.
files.resolve = (moduleName, nodePath, cwd, tracer) => {
  if (moduleName !== "eslint") return originalResolve(moduleName, nodePath, cwd, tracer);
  if (nodePath && cwd === nodePath) return resolveInstalled(moduleName, nodePath, cwd);
  const directory = cwd || options.rootPath || process.cwd();
  return resolveWithFallback(
    resolveInstalled,
    moduleName,
    nodePath || globalPath,
    directory,
    tracer,
    {
      ...options,
      filePath: path.join(directory, "__lsp__.js"),
    },
  );
};

process.argv.splice(1, 2, serverModule);
require(serverModule);
