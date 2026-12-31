const childProcess = require("node:child_process");
const path = require("node:path");
const { promisify } = require("node:util");

// Keep the package manager's own prefix rules, including project .npmrc
// settings. The command and arguments come exclusively from this list.
function commandFor(manager) {
  if (manager === "pnpm") return ["pnpm", "root", "-g"];
  if (manager === "yarn") return ["yarn", "global", "dir", "--json"];
  return ["npm", "config", "get", "prefix"];
}

async function findGlobalPath(manager, run) {
  const [command, ...args] = commandFor(manager);
  const windows = process.platform === "win32";
  try {
    const { stdout } = await run(
      windows ? process.env.ComSpec || "cmd.exe" : command,
      windows ? ["/d", "/s", "/c", [command + ".cmd", ...args].join(" ")] : args,
      {
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, NO_UPDATE_NOTIFIER: "true" },
      },
    );
    const output = stdout.trim();
    if (!output) return;
    if (command === "pnpm") return output;
    if (command === "npm") return path.join(output, ...(windows ? [] : ["lib"]), "node_modules");
    for (const line of output.split(/\r?\n/)) {
      try {
        const { type, data } = JSON.parse(line);
        if (type === "log" && typeof data === "string" && data)
          return path.join(data, "node_modules");
      } catch {
        // Yarn also prints plain text warnings before the JSON record.
      }
    }
  } catch {
    // The global manager is optional. The caller still checks the bundled engine.
  }
}

// A scan or server can handle many files with independent configurations.
// Only the first missing project installation needs to start a child process.
module.exports = function createGlobalLookup(manager, run = promisify(childProcess.execFile)) {
  let lookup;
  return () => (lookup ??= findGlobalPath(manager, run));
};
