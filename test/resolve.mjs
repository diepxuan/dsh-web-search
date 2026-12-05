// Resolve `@deepseek-ai/*` peers for the tests without a `node_modules` symlink.
//
// At runtime DSH's profile resolver supplies these packages to a plugin from the
// installation scope, so the plugin's own `import` statements work with no local
// `node_modules` at all. A bare `node test/*.mjs` gets no such resolver, which is
// why this hook exists: it points the same bare specifiers at the DSH packages
// the running service uses, in the loader's own preference order.
//
// Import it BEFORE any `@deepseek-ai/*` import:
//   import "./resolve.mjs";
import { readFileSync, existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";

/** Installation scope the `dsh-web` service runs from — the same anchor DSH uses. */
const INSTALL_SCOPE = "/root/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules";

/** Profile scope, which also carries the packages when the service has them installed. */
const PROFILE_SCOPE = "/root/.dsh/profiles/node_modules";

const PREFIX = "@deepseek-ai/";

/**
 * Find a package directory across the known scopes.
 * @param name - bare package name, e.g. `@deepseek-ai/dsh-web`.
 * @returns absolute package directory, or undefined when no scope carries it.
 */
function findPackage(name) {
	for (const scope of [INSTALL_SCOPE, PROFILE_SCOPE]) {
		const directory = join(scope, name);
		if (existsSync(join(directory, "package.json"))) return directory;
	}
	return void 0;
}

/**
 * Resolve an `exports` target the way Node does for an ESM import.
 *
 * Conditions are tried in Node's own preference order:'import' before 'default'.
 * `schemastery` ships `{"import": "./lib/index.mjs"}` while the DSH packages ship
 * `{"default": "./lib/index.js"}`, so picking only 'default' would miss it and
 * picking only 'import' would miss the rest.
 *
 * @param entry - the `exports` value, a string or a conditions object.
 * @returns the relative target path, or undefined when no supported condition matches.
 */
function pickTarget(entry) {
	if (typeof entry === "string") return entry;
	if (typeof entry !== "object" || entry === null) return void 0;
	for (const condition of ["import", "default", "node"]) {
		const target = entry[condition];
		if (typeof target === "string") return target;
	}
	return void 0;
}

/**
 * Resolve a subpath inside a package through its own manifest.
 * @param directory - package directory.
 * @param subpath - the part after the package name, `""` for the root.
 * @returns absolute file path, or undefined when the manifest declares nothing usable.
 */
function resolveSubpath(directory, subpath) {
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
	} catch {
		return void 0;
	}
	if (subpath === "" || subpath === ".") {
		const target = pickTarget(manifest.exports?.["."]) ?? manifest.main;
		return typeof target === "string" ? join(directory, target) : void 0;
	}
	const target = pickTarget(manifest.exports?.[`./${subpath}`]);
	return target === void 0 ? void 0 : join(directory, target);
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.startsWith(PREFIX)) {
			const rest = specifier.slice(PREFIX.length);
			const slash = rest.indexOf("/");
			const name = slash < 0 ? specifier : `${PREFIX}${rest.slice(0, slash)}`;
			const subpath = slash < 0 ? "" : rest.slice(slash + 1);
			const directory = findPackage(name);
			if (directory !== void 0) {
				const file = resolveSubpath(directory, subpath);
				if (file !== void 0 && existsSync(file)) return { url: `file://${file}`, shortCircuit: true };
			}
		}
		return nextResolve(specifier, context);
	}
});
