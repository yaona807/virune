import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const ignoredEntries = new Set(['node_modules', 'dist', '.git', '.virune-cache']);
const runtimeExtensions = new Set(['.js', '.mjs', '.cjs']);

function isDescendant(parent: string, path: string): boolean {
	const local = relative(parent, path);
	return local !== '' && local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local);
}

async function collectInteropFiles(root: string, outputRoot: string): Promise<{ adapters: string[]; assets: string[] }> {
	const adapters: string[] = [];
	const assets: string[] = [];
	const visit = async (directory: string): Promise<void> => {
		let entries;
		try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (ignoredEntries.has(entry.name)) continue;
			const path = join(directory, entry.name);
			if (entry.isDirectory()) {
				// Do not feed a nested output directory back into the next copy.
				if (relative(path, outputRoot) !== '') await visit(path);
			} else if (entry.name.endsWith('.interop.ts')) adapters.push(path);
			else if (runtimeExtensions.has(extname(entry.name))) assets.push(path);
		}
	};
	await visit(root);
	return { adapters: adapters.sort(), assets: assets.sort() };
}

// Keep the copy plan on the provider instance that checks this build.
// A concurrent project (or a normal provider) must see only its own files.
export const runtimeAssetCopies = Symbol.for('virune.project.runtime-assets.v1');
export type PlannedAsset = string | { readonly text: string };
interface PlannedProviderOptions {
	readonly projectRoot: string;
	readonly [runtimeAssetCopies]: ReadonlyMap<string, PlannedAsset>;
}

// The adapter emitter and CLI must agree on which files are inputs.
// Keep the file list and collision checks together until copying finishes.
export async function planInteropFiles(options: { readonly projectRoot: string; readonly sourceDir?: string; readonly outDir?: string }) {
	const root = resolve(options.projectRoot);
	const sourceRoot = resolve(root, options.sourceDir ?? 'src');
	const outputRoot = resolve(root, options.outDir ?? 'dist');
	const { adapters, assets } = await collectInteropFiles(sourceRoot, outputRoot);
	// When outDir is an ancestor, a nested input can map back into the
	// scanned tree. Even a new file there would be copied on the next build.
	const ancestor = isDescendant(outputRoot, sourceRoot);
	const feedsBack = (path: string) => ancestor && isDescendant(sourceRoot, path)
		&& runtimeExtensions.has(extname(path))
		&& !relative(sourceRoot, path).split(sep).some(name => ignoredEntries.has(name));
	const copies = new Map<string, string>();
	const copyErrors: string[] = [];
	const copyKeys = new Map<string, string>();
	// Windows path resolution treats these names as equivalent, even if
	// they use different casing. Keep the real path for I/O.
	const pathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
	if (relative(sourceRoot, outputRoot) !== '') {
		for (const asset of assets) {
			const target = resolve(outputRoot, relative(sourceRoot, asset));
			if (feedsBack(target)) {
				copyErrors.push(`Cannot copy ${relative(root, asset)} to ${relative(root, target)} inside the source directory. Choose a separate outDir.`);
			}
			const key = pathKey(target);
			const previous = copyKeys.get(key);
			if (previous !== undefined && previous !== asset) {
				copyErrors.push(`Cannot copy ${relative(root, asset)} and ${relative(root, previous)} to the same runtime output path.`);
			}
			copyKeys.set(key, asset);
			copies.set(target, asset);
		}
	}
	const outputConflict = (path: string) => {
		if (feedsBack(path)) return 'the output would become a JavaScript input inside the source directory';
		const asset = copyKeys.get(pathKey(path));
		return asset === undefined ? undefined : `the JavaScript asset ${relative(root, asset)} is copied to the same path`;
	};
	const providerOptions: PlannedProviderOptions = { projectRoot: root, [runtimeAssetCopies]: copies };
	return {
		providerOptions, outputConflict,
		root, sourceRoot, outputRoot, adapters, copyErrors,
		async copyRuntimeAssets() {
			if (copyErrors.length > 0) throw new Error(copyErrors.join('\n'));
			for (const [outputPath, sourcePath] of copies) {
				await mkdir(dirname(outputPath), { recursive: true });
				await copyFile(sourcePath, outputPath);
			}
			return { files: assets };
		},
	};
}
