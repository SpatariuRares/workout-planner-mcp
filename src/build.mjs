// Builds the MCP server (src/server.ts) into one Node program, separate
// from main.js. The plugin modules it reuses import `obsidian`; here that
// module is the small stand-in in src/obsidian-node.ts, so the server runs
// in plain Node with Obsidian closed.
import esbuild from "esbuild";
import { realpathSync } from "fs";
import { writeFile } from "fs/promises";
import { pathToFileURL } from "url";
import { packedLocales } from "../plugin/scripts/esbuild-packed-locales.mjs";

export const MCP_SERVER_OUTFILE = "mcp-server.js";

/**
 * @param {{ outfile?: string, minify?: boolean, meta?: boolean } & Record<string, unknown>} [options]
 *   `meta` also writes `<outfile>.meta.json`; any other key overrides the
 *   esbuild option of that name
 */
export function mcpServerOptions(options = {}) {
  const { outfile = MCP_SERVER_OUTFILE, minify = false, meta: _meta, ...overrides } = options;
  return {
    entryPoints: ["src/server.ts"],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    banner: { js: "#!/usr/bin/env node" },
    alias: { obsidian: "./src/obsidian-node.ts" },
    charset: "utf8",
    minify,
    logLevel: "warning",
    metafile: true,
    loader: { ".png": "dataurl", ".webp": "dataurl", ".md": "text" },
    plugins: [packedLocales(), noObsidianModule()],
    ...overrides,
  };
}

export async function buildMcpServer(options = {}) {
  const result = await esbuild.build(mcpServerOptions(options));
  if (options.meta) {
    await writeFile(`${options.outfile ?? MCP_SERVER_OUTFILE}.meta.json`, JSON.stringify(result.metafile));
  }
  return result;
}

/**
 * Fails the build when the bundle would contain or load the real
 * `obsidian` module instead of the stand-in
 */
function noObsidianModule() {
  return {
    name: "no-obsidian-module",
    setup(build) {
      build.onEnd((result) => {
        if (!result.metafile) return;
        const bundled = Object.keys(result.metafile.inputs).filter((path) =>
          /(^|\/)node_modules\/obsidian\//.test(path),
        );
        const loaded = Object.values(result.metafile.outputs).flatMap((output) =>
          output.imports.filter((i) => i.path === "obsidian" || i.path.startsWith("obsidian/")),
        );
        if (bundled.length > 0 || loaded.length > 0) {
          throw new Error(
            "The MCP server bundle must not include or load the obsidian module " +
              `(src/obsidian-node.ts stands in for it): ${[...bundled, ...loaded.map((i) => i.path)].join(", ")}`,
          );
        }
      });
    },
  };
}

/**
 * Whether the module at `moduleUrl` is the program `node <argv1>` runs.
 * `pathToFileURL` encodes spaces and non-ASCII letters and writes Windows
 * paths as URLs; the real path follows a symlinked script as Node does.
 * @param {string} moduleUrl - `import.meta.url`
 * @param {string | undefined} argv1 - `process.argv[1]`
 */
export function isMainModule(moduleUrl, argv1) {
  if (!argv1) return false;
  let path = argv1;
  try {
    path = realpathSync(argv1);
  } catch {
    // Not on disk: compare the path as given
  }
  return moduleUrl === pathToFileURL(path).href;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  await buildMcpServer({ minify: process.argv[2] === "production" });
}
