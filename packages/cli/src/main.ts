#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { buildProject, compileSource, diagnosticCategory, diagnosticCategoryDescription, diagnosticsToJson, explainDiagnosticCode, externalExecutionReadiness, loadConfig, projectRuntimeModuleClosure, renderDiagnostic, validateEntryPoint, zeroSpan, type BuiltModule, type Diagnostic, type ProjectBuildResult, type SourceFile } from '@virune/compiler/experimental';
import { formatSource } from '@virune/formatter';
import { buildInteropAdapters, copyInteropRuntimeAssets, createInteropAdapterTemplate, TypeScriptInteropProvider, type TypeScriptInteropProviderOptions } from '@virune/js-interop';
import { generateBindings } from './bind.js';
import { createApiSnapshot } from './api.js';
import { buildGeneratedProjectPackageManifest } from './init-manifest.js';

class InteropAdapterBuildError extends Error {
	public constructor(readonly diagnostics: readonly string[]) { super('TypeScript interop adapter validation failed'); }
}

const interopPlanKey = Symbol.for('@virune/js-interop/build-plan/v1');
const outputPlanKey = Symbol.for('@virune/compiler/project-output-plan/v1');

const VERSION = '1.1.0';
const args = process.argv.slice(2);
const command = args[0] ?? 'help';

try {
	switch (command) {
		case '--version': case '-v': case 'version': console.log(`virune ${VERSION}`); break;
		case 'init': await initProject(resolve(args[1] ?? '.')); break;
		case 'check': process.exitCode = await checkProject(resolve(args[1] ?? '.'), args.includes('--diagnostic-format=json')); break;
		case 'build': process.exitCode = await build(resolve(args[1] ?? '.')); break;
		case 'run': process.exitCode = await runProject(resolve(args[1] ?? '.'), normalizeProgramArgs(args.slice(2))); break;
		case 'test': process.exitCode = await testProject(resolve(args[1] ?? '.')); break;
		case 'fmt': process.exitCode = await formatPaths(args.slice(1)); break;
		case 'clean': await cleanProject(resolve(args[1] ?? '.')); break;
		case 'bind': process.exitCode = await bindCommand(args.slice(1)); break;
		case 'interop': process.exitCode = await interopCommand(args.slice(1)); break;
		case 'api': process.exitCode = await apiCommand(args.slice(1)); break;
		case 'explain': explain(args[1]); break;
		case 'test-conformance': process.exitCode = await testConformance(resolve(args[1] ?? '.')); break;
		default: printHelp(); process.exitCode = command === 'help' || command === '--help' || command === '-h' ? 0 : 2;
	}
} catch (error) {
	if (error instanceof InteropAdapterBuildError) {
		for (const diagnostic of error.diagnostics) console.error(`error[INTEROP_ADAPTER]: ${diagnostic}`);
		process.exitCode = 1;
	} else {
		console.error(error instanceof Error ? error.stack ?? error.message : String(error));
		process.exitCode = 3;
	}
}

async function initProject(root: string): Promise<void> {
	await mkdir(join(root, 'src'), { recursive: true });
	await writeFile(join(root, 'virune.json'), JSON.stringify({ languageVersion: '1.0', platform: 'node', sourceDir: 'src', outDir: 'dist', entry: 'src/main.virune', target: 'es2022', sourceMap: true, sourcesContent: true }, null, 2) + '\n', { flag: 'wx' }).catch(ignoreExisting);
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Unit uses Console {\n\tConsole.print("Hello from Virune")\n}\n', { flag: 'wx' }).catch(ignoreExisting);
	await writeFile(join(root, 'package.json'), JSON.stringify(buildGeneratedProjectPackageManifest(basename(root), VERSION), null, 2) + '\n', { flag: 'wx' }).catch(ignoreExisting);
	console.log(`Initialized Virune project in ${root}`);
}

function ignoreExisting(error: unknown): void { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }

interface InteropBuildPlan {
	readonly providerOptions: TypeScriptInteropProviderOptions;
	readonly outputConflict: (path: string) => string | undefined;
	readonly copyRuntimeAssets: () => Promise<unknown>;
	readonly writeAdapters?: () => Promise<void>;
}

async function prepareInteropAdapters(root: string, write: boolean, mode: 'standalone' | 'project' = 'standalone') {
	const config = await loadConfig(root);
	const paths = { projectRoot: root, sourceDir: config.sourceDir, outDir: config.outDir };
	const compilerPlan = (buildProject as typeof buildProject & { readonly [outputPlanKey]?: boolean })[outputPlanKey];
	const adapterPlan = (buildInteropAdapters as typeof buildInteropAdapters & { readonly [interopPlanKey]?: boolean })[interopPlanKey];
	if (write && (!compilerPlan || !adapterPlan)) {
		const sourceFromOutput = relative(resolve(root, config.outDir), resolve(root, config.sourceDir));
		const shared = sourceFromOutput === '' || (!isAbsolute(sourceFromOutput) && sourceFromOutput !== '..' && !sourceFromOutput.startsWith('..' + sep));
		if (shared) throw new InteropAdapterBuildError(['An in-place or parent output directory requires matching compiler and JS-interop build protection. Choose a separate outDir or update both packages.']);
		console.error('warning: mixed compiler and JS-interop versions do not provide all build-output protections.');
	}
	const options = { ...paths, write, [interopPlanKey]: mode === 'project' ? 'project' : true };
	const result = await buildInteropAdapters(options);
	if (result.diagnostics.length > 0) throw new InteropAdapterBuildError(result.diagnostics);
	const plan = (result as typeof result & { readonly [interopPlanKey]?: InteropBuildPlan })[interopPlanKey];
	return { ...result, paths, plan };
}

async function buildViruneProject(root: string, write: boolean, additionalEntries: readonly string[]): Promise<ProjectBuildResult> {
	const { paths, plan } = await prepareInteropAdapters(root, write, 'project');
	if (plan === undefined) {
		// Older JS-interop packages do not supply a plan. Keep the original
		// CLI behavior for those explicitly mixed installations.
		if (write) await copyInteropRuntimeAssets(paths);
		return buildProject(root, { write, additionalEntries, jsInteropProvider: new TypeScriptInteropProvider({ projectRoot: root }) });
	}
	const jsInteropProvider = new TypeScriptInteropProvider(plan.providerOptions);
	const options = { write: false, additionalEntries, jsInteropProvider, [outputPlanKey]: true };
	const result = await buildProject(root, options);
	// Compare actual emit paths, including JSX and custom output directories.
	// An extern reference alone can legitimately target a generated module.
	const conflicts: Diagnostic[] = [];
	for (const { source, outputPath } of result.modules) {
		if (outputPath === undefined) continue;
		const conflict = plan.outputConflict(outputPath);
		if (conflict !== undefined) conflicts.push({
			code: 'L4021', severity: 'error', span: zeroSpan(source.id),
			message: `Cannot emit ${relative(root, outputPath)} because ${conflict}`,
			help: 'Choose a separate outDir or rename the conflicting module or asset and update its imports.',
		});
	}
	if (conflicts.length > 0) return { ...result, diagnostics: [...result.diagnostics, ...conflicts] };
	interface OutputPlan { readonly diagnostics: readonly Diagnostic[]; readonly write: () => Promise<void> }
	const outputPlan = (result as ProjectBuildResult & { readonly [outputPlanKey]?: () => Promise<OutputPlan> })[outputPlanKey];
	if (outputPlan === undefined) {
		// The old compiler cannot preflight generated files. Do not publish
		// only half of a rejected project, or assume its protection exists.
		if (!write || result.diagnostics.some(item => item.severity === 'error')) return result;
		await plan.copyRuntimeAssets();
		await plan.writeAdapters?.();
		return buildProject(root, { write: true, additionalEntries, jsInteropProvider });
	}
	const outputs = await outputPlan();
	if (outputs.diagnostics.length > 0) return { ...result, diagnostics: [...result.diagnostics, ...outputs.diagnostics] };
	// Do not emit modules from a rejected build without their runtime
	// assets. It would replace a previously usable module with one whose
	// imports are missing, even though both sets were planned together.
	if (write && !result.diagnostics.some(item => item.severity === 'error')) {
		await plan.copyRuntimeAssets();
		await outputs.write();
		await plan.writeAdapters?.();
	}
	return result;
}

function requireDirectExecutionReadiness(modules: readonly BuiltModule[]): boolean {
	let ready = true;
	for (const module of modules) {
		if (module.semantic === undefined) continue;
		const readiness = externalExecutionReadiness(module.semantic);
		if (readiness.status === 'ready') continue;
		ready = false;
		for (const blocker of readiness.blockers) {
			if (blocker.reason === 'operation-evidence-unavailable') {
				console.error('error[INTEROP_RUNTIME_RESOLUTION]: External Operation evidence is unavailable; refusing direct execution');
				continue;
			}
			const state = blocker.reason === 'runtime-resolution-pending' ? 'pending' : 'unresolved';
			console.error(`error[INTEROP_RUNTIME_RESOLUTION]: Runtime resolution for ${JSON.stringify(blocker.moduleSpecifier)} is ${state}; refusing direct execution`);
		}
	}
	return ready;
}

function requireProjectDirectExecutionReadiness(result: ProjectBuildResult, rootPaths: readonly string[]): boolean {
	let modules: readonly BuiltModule[];
	try { modules = projectRuntimeModuleClosure(result, rootPaths); }
	catch {
		console.error('error[INTEROP_RUNTIME_RESOLUTION]: Project runtime dependency evidence is unavailable; refusing direct execution');
		return false;
	}
	return requireDirectExecutionReadiness(modules);
}

async function checkProject(root: string, json: boolean): Promise<number> {
	const result = await buildViruneProject(root, false, await configuredSourceFiles(root));
	printDiagnostics(result.diagnostics, result.modules.map(module => module.source), json);
	if (result.diagnostics.some(item => item.severity === 'error')) return 1;
	console.log(`Checked ${result.modules.length} module(s).`); return 0;
}

async function build(root: string): Promise<number> {
	const result = await buildViruneProject(root, true, await configuredSourceFiles(root));
	printDiagnostics(result.diagnostics, result.modules.map(module => module.source), false);
	if (result.diagnostics.some(item => item.severity === 'error')) return 1;
	console.log(`Built ${result.modules.length} module(s) into ${resolve(root, result.config.outDir)}.`); return 0;
}


function normalizeProgramArgs(programArgs: readonly string[]): readonly string[] {
	return programArgs[0] === '--' ? programArgs.slice(1) : programArgs;
}

async function runProject(root: string, programArgs: readonly string[]): Promise<number> {
	const result = await buildViruneProject(root, true, await configuredSourceFiles(root));
	printDiagnostics(result.diagnostics, result.modules.map(module => module.source), false);
	if (result.diagnostics.some(item => item.severity === 'error')) return 1;
	const entrySource = resolve(root, result.config.entry);
	const entryModule = result.modules.find(module => resolve(module.source.path) === entrySource);
	const entry = entryModule?.outputPath;
	if (entryModule === undefined) {
		console.error('error[L5010]: Entry module was not found');
		return 1;
	}
	const validation = validateEntryPoint(entryModule);
	printDiagnostics(validation.diagnostics, [entryModule.source], false);
	if (validation.main === undefined || validation.diagnostics.some(item => item.severity === 'error')) return 1;
	if (entry === undefined) {
		console.error('error[L5010]: Entry module was not emitted');
		return 1;
	}
	if (!requireProjectDirectExecutionReadiness(result, [entryModule.source.path])) return 1;
	const main = validation.main;
	const invocation = main.parameters.length === 0 ? 'module.main()' : `module.main(${JSON.stringify(programArgs)})`;
	const runner = join(root, '.virune-cache', 'run-entry.mjs');
	await mkdir(dirname(runner), { recursive: true });
	await writeFile(runner, `import * as module from ${JSON.stringify(pathToImport(runner, entry))};\ntry {\n\tconst result = await ${invocation};\n\tif (result?.$tag === 'Err') { console.error(result.$values[0]); process.exitCode = 1; }\n} catch (error) {\n\tconsole.error(error instanceof Error ? error.message : String(error));\n\tprocess.exitCode = 1;\n}\n`, 'utf8');
	return spawnAndWait(process.execPath, ['--enable-source-maps', runner], root);
}

async function testProject(root: string): Promise<number> {
	const config = await loadConfig(root);
	const sourceFiles = await collectViruneFiles(resolve(root, config.sourceDir));
	const patterns = config.test?.include ?? ['**/*.test.virune'];
	const testFiles = sourceFiles.filter(file => patterns.some(pattern => matchesGlob(relative(resolve(root, config.sourceDir), file).replaceAll('\\', '/'), pattern)));
	const result = await buildViruneProject(root, true, sourceFiles);
	printDiagnostics(result.diagnostics, result.modules.map(module => module.source), false);
	if (result.diagnostics.some(item => item.severity === 'error')) return 1;
	const testPaths = new Set(testFiles.map(file => resolve(file)));
	const executableTestModules = result.modules.filter(module => testPaths.has(resolve(module.source.path)) && module.ast?.declarations.some(item => item.kind === 'TestDeclaration') && module.outputPath !== undefined);
	const outputs = executableTestModules.map(module => module.outputPath).filter((value): value is string => value !== undefined);
	if (outputs.length === 0) { console.log('No Virune tests found.'); return 0; }
	if (!requireProjectDirectExecutionReadiness(result, executableTestModules.map(module => module.source.path))) return 1;
	return spawnAndWait(process.execPath, ['--test', '--enable-source-maps', ...outputs], root);
}

async function formatPaths(rawArgs: readonly string[]): Promise<number> {
	const check = rawArgs.includes('--check');
	const roots = rawArgs.filter(arg => arg !== '--check');
	const paths = roots.length === 0 ? ['.'] : roots;
	const files = (await Promise.all(paths.map(path => collectViruneFiles(resolve(path))))).flat().sort();
	let changed = 0;
	for (const file of files) {
		const source = await readFile(file, 'utf8'); const result = formatSource(source);
		if (result.errors.length > 0) { console.error(`${file}: ${result.errors.join(', ')}`); return 1; }
		if (!result.changed) continue;
		changed++;
		if (!check) await writeFile(file, result.text, 'utf8');
		console.log(`${check ? 'Would format' : 'Formatted'} ${file}`);
	}
	if (check && changed > 0) return 1;
	console.log(`${check ? 'Checked' : 'Formatted'} ${files.length} file(s).`); return 0;
}

async function configuredSourceFiles(root: string): Promise<string[]> {
	try {
		const config = await loadConfig(root);
		return await collectViruneFiles(resolve(root, config.sourceDir));
	} catch {
		return [];
	}
}

async function collectViruneFiles(path: string): Promise<string[]> {
	const info = await stat(path);
	if (info.isFile()) return path.endsWith('.virune') ? [path] : [];
	const output: string[] = [];
	for (const entry of await readdir(path, { withFileTypes: true })) {
		if (['node_modules', 'dist', '.git', '.virune-cache'].includes(entry.name)) continue;
		const child = join(path, entry.name);
		if (entry.isDirectory()) output.push(...await collectViruneFiles(child));
		else if (entry.name.endsWith('.virune')) output.push(child);
	}
	return output;
}

async function bindCommand(commandArgs: readonly string[]): Promise<number> {
	const usage = () => {
		console.error('Usage: virune bind <package-or-d.ts> [--out path] [--module specifier]');
		return 2;
	};
	let parsed;
	try {
		parsed = parseArgs({
			args: [...commandArgs], allowPositionals: true,
			options: { out: { type: 'string', multiple: true }, module: { type: 'string', multiple: true } },
		});
	} catch { return usage(); }
	const { positionals: [input, ...extra], values: { out = [], module = [] } } = parsed;
	if (!input || extra.length || out.length > 1 || module.length > 1 || out[0] === '' || module[0] === '') return usage();
	const [output] = out;
	const [moduleSpecifier] = module;
	const result = await generateBindings({ cwd: process.cwd(), input, ...(output === undefined ? {} : { output }), ...(moduleSpecifier === undefined ? {} : { moduleSpecifier }) });
	console.log(`Generated ${result.generatedFunctions} function binding(s) and ${result.generatedRecords} record binding(s) in ${result.outputPath} (${result.unknownMappings} Unknown fallback(s))`);
	for (const warning of result.warnings) console.warn(`warning: ${warning}`);
	return 0;
}

async function interopCommand(commandArgs: readonly string[]): Promise<number> {
	const subcommand = commandArgs[0] ?? 'check';
	const valueAfter = (name: string): string | undefined => { const index = commandArgs.indexOf(name); return index < 0 ? undefined : commandArgs[index + 1]; };
	if (subcommand === 'init') {
		const moduleSpecifier = commandArgs[1];
		if (moduleSpecifier === undefined) { console.error('Usage: virune interop init <module> [--out path]'); return 2; }
		const output = await createInteropAdapterTemplate({ projectRoot: process.cwd(), moduleSpecifier, ...(valueAfter('--out') === undefined ? {} : { output: valueAfter('--out')! }) });
		console.log(`Created TypeScript interop adapter ${output}`);
		return 0;
	}
	if (subcommand !== 'check' && subcommand !== 'build') {
		console.error('Usage: virune interop <check|build|init> [path]');
		return 2;
	}
	const root = resolve(commandArgs[1] ?? '.');
	try {
		const result = await prepareInteropAdapters(root, subcommand === 'build');
		if (subcommand === 'build') await copyInteropRuntimeAssets(result.paths);
		console.log(`${subcommand === 'build' ? 'Built' : 'Checked'} ${result.files.length} TypeScript interop adapter(s).`);
		return 0;
	} catch (error) {
		if (!(error instanceof InteropAdapterBuildError)) throw error;
		for (const diagnostic of error.diagnostics) console.error(`error[INTEROP_ADAPTER]: ${diagnostic}`);
		return 1;
	}
}

async function apiCommand(commandArgs: readonly string[]): Promise<number> {
	const usage = () => {
		console.error('Usage: virune api [project] [--out path] [--check]');
		return 2;
	};
	let parsed;
	try {
		parsed = parseArgs({
			args: [...commandArgs], allowPositionals: true,
			options: { out: { type: 'string', multiple: true }, check: { type: 'boolean' } },
		});
	} catch { return usage(); }
	const { positionals, values: { out = [], check = false } } = parsed;
	if (positionals.length > 1 || out.length > 1 || out[0] === '') return usage();
	const root = resolve(positionals[0] ?? '.');
	const [output] = out;
	const result = await createApiSnapshot({ root, ...(output === undefined ? {} : { output }), check });
	console.log(`${check ? 'Checked' : 'Wrote'} public API snapshot ${result.path}`);
	return 0;
}

function withinPath(parent: string, path: string): boolean {
	const local = relative(parent, path);
	return local === '' || (!isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep));
}

// Keep the resolved prefix of a configured path even when an entry or
// source directory has not been created yet. Broken links are ambiguous.
async function cleanInputPaths(path: string): Promise<{ paths: string[]; exists: boolean }> {
	let existing = path;
	for (;;) {
		try { await lstat(existing); break; }
		catch (error) {
			const parent = dirname(existing);
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === existing) throw error;
			existing = parent;
		}
	}
	const paths = [resolve(await realpath(existing), relative(existing, path))];
	// realpath alone loses intermediate links. Keep each directory needed
	// to reach the input, including the directories of link targets.
	const pending = [existing];
	const seen = new Set<string>();
	while (pending.length > 0) {
		const current = pending.pop()!;
		const parent = dirname(current);
		if (parent === current || seen.has(current)) continue;
		seen.add(current);
		pending.push(parent);
		const directory = await realpath(parent);
		paths.push(directory);
		const component = join(directory, basename(current));
		if ((await lstat(component)).isSymbolicLink()) {
			const target = await readlink(component);
			// A link can traverse a directory before leaving it via "..".
			// Preserve that dependency instead of normalizing the target.
			pending.push(isAbsolute(target) ? target : directory + sep + target);
		}
	}
	return { paths, exists: existing === path };
}

// Never follow directory symlinks while inspecting what rm would remove.
// A nested output can otherwise contain an input other than the entry.
async function containsCleanProtectedInput(directory: string): Promise<boolean> {
	const pending = [directory];
	while (pending.length > 0) {
		const current = pending.pop()!;
		for (const entry of await readdir(current, { withFileTypes: true })) {
			const name = entry.name.toLowerCase();
			if (name === '.git' || name === 'virune.json' || name.endsWith('.virune') || name.endsWith('.interop.ts')) return true;
			if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(join(current, entry.name));
		}
	}
	return false;
}

async function cleanProject(root: string): Promise<void> {
	const config = await loadConfig(root);
	const output = resolve(root, config.outDir);
	const cache = resolve(root, '.virune-cache');
	const source = resolve(root, config.sourceDir);
	const entry = resolve(root, config.entry);
	const settings = resolve(root, 'virune.json');
	const [realRoot, realSource, realEntry, realSettings] = await Promise.all([
		realpath(root), cleanInputPaths(source), cleanInputPaths(entry), cleanInputPaths(settings),
	]);
	// loadConfig also supplies defaults in a directory unrelated to Virune.
	// Only a configured project or a real default entry identifies a project.
	if (!realSettings.exists && (!realEntry.exists || !(await stat(entry)).isFile())) {
		throw new Error('Cannot clean without virune.json or the default entry ' + config.entry);
	}
	const inputs = [source, entry, settings];
	const realInputs = [...realSource.paths, ...realEntry.paths, ...realSettings.paths];
	// Validate *both* destinations before deleting either. A clean must
	// never recursively remove a source directory, its parent, or a path
	// outside the project. Reject aliased output directories as well.
	for (const destination of [output, cache]) {
		const unsafe = () => new Error(`Cannot clean unsafe output directory ${relative(root, destination) || '.'}. Choose a dedicated outDir inside the project.`);
		if (relative(root, destination) === '' || !withinPath(root, destination)
			|| relative(root, destination).split(sep).some(part => part.toLowerCase() === '.git')
			|| inputs.some(input => withinPath(destination, input))) throw unsafe();
		let info;
		try { info = await lstat(destination); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
		if (info === undefined) continue;
		if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe();
		const real = await realpath(destination);
		if (!withinPath(realRoot, real) || relative(realRoot, real) === ''
			|| relative(resolve(realRoot, relative(root, destination)), real) !== ''
			|| realInputs.some(input => withinPath(real, input))
			|| await containsCleanProtectedInput(real)) throw unsafe();
	}
	await Promise.all([rm(output, { recursive: true, force: true }), rm(cache, { recursive: true, force: true })]);
	console.log('Removed Virune build artifacts.');
}

async function testConformance(root: string): Promise<number> {
	const directory = join(root, 'conformance');
	const files = await collectViruneFiles(directory).catch(() => []);
	let failed = 0;
	for (const [index, file] of files.entries()) {
		const source: SourceFile = { id: index + 1, path: file, text: await readFile(file, 'utf8') };
		const result = compileSource(source, { emit: false });
		const expectationPath = `${file}.expected.json`;
		let expectation: ConformanceExpectation;
		try {
			expectation = JSON.parse(await readFile(expectationPath, 'utf8')) as ConformanceExpectation;
		} catch (error) {
			failed++;
			console.error(`${relative(root, file)}: missing or invalid expectation file ${relative(root, expectationPath)} (${error instanceof Error ? error.message : String(error)})`);
			continue;
		}
		const actual = normalizeDiagnostics(result.diagnostics);
		const expectedStatus = actual.some(item => item.severity === 'error') ? 'compile-error' : 'compile-success';
		if (expectation.schemaVersion !== 1 || expectation.status !== expectedStatus || JSON.stringify(expectation.diagnostics) !== JSON.stringify(actual)) {
			failed++;
			console.error(`${relative(root, file)}: conformance expectation mismatch`);
			console.error(`expected: ${JSON.stringify(expectation, null, 2)}`);
			console.error(`actual:   ${JSON.stringify({ schemaVersion: 1, status: expectedStatus, diagnostics: actual }, null, 2)}`);
		}
	}
	console.log(`${files.length - failed}/${files.length} conformance files passed.`); return failed === 0 ? 0 : 1;
}

interface ConformanceDiagnosticExpectation {
	readonly severity: Diagnostic['severity'];
	readonly code: string;
	readonly line: number;
	readonly column: number;
	readonly endLine: number;
	readonly endColumn: number;
}

interface ConformanceExpectation {
	readonly schemaVersion: 1;
	readonly rules?: readonly string[];
	readonly status: 'compile-success' | 'compile-error';
	readonly diagnostics: readonly ConformanceDiagnosticExpectation[];
}

function normalizeDiagnostics(diagnostics: readonly Diagnostic[]): ConformanceDiagnosticExpectation[] {
	return diagnostics.map(item => ({
		severity: item.severity,
		code: item.code,
		line: item.span.start.line,
		column: item.span.start.column,
		endLine: item.span.end.line,
		endColumn: item.span.end.column,
	}));
}


function matchesGlob(path: string, pattern: string): boolean {
	let source = '^';
	for (let index = 0; index < pattern.length; index++) {
		const character = pattern[index]!;
		if (character === '*' && pattern[index + 1] === '*') {
			if (pattern[index + 2] === '/') { source += '(?:.*/)?'; index += 2; }
			else { source += '.*'; index++; }
		} else if (character === '*') source += '[^/]*';
		else if (character === '?') source += '[^/]';
		else source += /[\\.^$+{}()|[\]]/u.test(character) ? `\\${character}` : character;
	}
	return new RegExp(`${source}$`, 'u').test(path);
}

function printDiagnostics(diagnostics: readonly Diagnostic[], files: readonly SourceFile[], json: boolean): void {
	if (diagnostics.length === 0) return;
	const map = new Map(files.map(file => [file.id, file]));
	if (json) { console.log(diagnosticsToJson(diagnostics, map)); return; }
	for (const diagnostic of diagnostics) { const file = map.get(diagnostic.span.fileId); console.error(file === undefined ? `${diagnostic.severity}[${diagnostic.code}]: ${diagnostic.message}` : renderDiagnostic(diagnostic, file)); }
}

function explain(code: string | undefined): void {
	const category = code === undefined ? undefined : diagnosticCategory(code);
	const explanation = code === undefined ? undefined : explainDiagnosticCode(code);
	if (category === undefined || explanation === undefined || explanation === diagnosticCategoryDescription(category)) { console.error('Unknown diagnostic code. Example: virune explain L2043'); process.exitCode = 2; return; }
	console.log(`${code}: ${explanation}`);
}

function printHelp(): void {
	console.log(`Virune ${VERSION}\n\nUsage: virune <command> [path]\n\nCommands:\n  init       Create a project\n  check      Parse and type-check\n  build      Emit ES2022 modules\n  run        Build and run pub fn main (use -- before program arguments)\n  test       Build and run Virune tests\n  fmt        Format .virune files\n  clean      Remove generated files\n  bind       Generate safe FFI bindings from .d.ts\n  interop    Check or build TypeScript interop adapters\n  api        Write or check the public API snapshot\n  explain    Explain a diagnostic code\n  version    Print the version`);
}

function pathToImport(from: string, target: string): string { let value = relative(dirname(from), target).replaceAll('\\', '/'); if (!value.startsWith('.')) value = `./${value}`; return value; }
function spawnAndWait(command: string, childArgs: readonly string[], cwd: string): Promise<number> {
	const { NODE_TEST_CONTEXT: _nodeTestContext, ...env } = process.env;
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, childArgs, { cwd, stdio: 'inherit', env });
		child.once('error', reject);
		child.once('exit', code => resolvePromise(code ?? 1));
	});
}
