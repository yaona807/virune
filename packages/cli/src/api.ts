import { isUtf8 } from 'node:buffer';
import { constants, lstat, mkdir, open, readdir, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { buildProject, loadConfig, type AttributeNode, type Declaration, type ModuleNode, type RecordExpression, type RecordFieldNode, type SemanticModel, type TypeReferenceNode } from '@virune/compiler/experimental';
import { TypeScriptInteropProvider } from '@virune/js-interop';

export interface ApiSnapshotOptions {
	readonly root: string;
	readonly output?: string;
	readonly check?: boolean;
}

interface ApiAttribute {
	readonly name: string;
	readonly arguments: readonly string[];
}

interface ApiDeclaration {
	readonly kind: string;
	readonly name: string;
	readonly signature: string;
	readonly attributes: readonly ApiAttribute[];
}

interface ApiModule {
	readonly path: string;
	readonly declarations: readonly ApiDeclaration[];
}

interface ApiSnapshot {
	readonly schemaVersion: 1;
	readonly languageVersion: string;
	readonly modules: readonly ApiModule[];
}

// Keep the existing English ordering even when the developer and CI use
// different locales. Distinct spellings can compare equal under collation.
const snapshotOrder = new Intl.Collator('en');
function compareNames(left: string, right: string): number {
	return snapshotOrder.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0);
}

export async function createApiSnapshot(options: ApiSnapshotOptions): Promise<{ readonly path: string; readonly snapshot: ApiSnapshot; readonly changed: boolean }> {
	const root = resolve(options.root);
	const config = await loadConfig(root);
	const sources = await collectViruneFiles(resolve(root, config.sourceDir));
	const result = await buildProject(root, { write: false, additionalEntries: sources, jsInteropProvider: new TypeScriptInteropProvider({ projectRoot: root }) });
	const errors = result.diagnostics.filter(diagnostic => diagnostic.severity === 'error');
	if (errors.length > 0) throw new Error(`Cannot create API snapshot because the project has ${errors.length} compilation error(s)`);
	const sourceRoot = resolve(root, result.config.sourceDir);
	const modules = result.modules
		.filter(module => module.ast !== undefined && isInside(sourceRoot, resolve(module.source.path)))
		.map(module => snapshotModule(module.ast!, relative(sourceRoot, module.source.path).replaceAll('\\', '/'), module.semantic))
		.filter(module => module.declarations.length > 0)
		.sort((left, right) => compareNames(left.path, right.path));
	const snapshot: ApiSnapshot = { schemaVersion: 1, languageVersion: result.config.languageVersion, modules };
	const path = resolve(root, options.output ?? 'virune.api.json');
	const changed = await syncSnapshot(path, Buffer.from(JSON.stringify(snapshot, null, 2) + '\n'), options.check === true);
	return { path, snapshot, changed };
}

// Inspect, compare and update the same open file. No existing path is
// opened with truncation, and creating a missing snapshot is exclusive.
async function syncSnapshot(path: string, contents: Buffer, check: boolean): Promise<boolean> {
	const refused = () => new Error('Cannot overwrite ' + path + '. Choose another snapshot path with --out.');
	const stale = () => new Error('Public API snapshot is out of date: ' + path);
	const flags = (constants.O_NONBLOCK ?? 0) | (check ? 0 : constants.O_NOFOLLOW ?? 0);
	let file: FileHandle;
	let writable = !check;
	try {
		file = await open(path, flags | (check ? constants.O_RDONLY : constants.O_RDWR));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') {
			if (check) throw stale();
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, contents, { flag: 'wx' });
			return true;
		}
		if (!check && (code === 'ELOOP' || code === 'EMLINK' || code === 'EISDIR')) throw refused();
		// An exact match still succeeds on a read-only checkout.
		if (check || (code !== 'EACCES' && code !== 'EPERM' && code !== 'EROFS')) throw error;
		file = await open(path, flags | constants.O_RDONLY);
		writable = false;
	}
	try {
		const info = await file.stat({ bigint: true });
		if (!info.isFile()) throw check ? stale() : refused();
		if (!check) {
			if (info.nlink !== 1n) throw refused();
			// Platforms without O_NOFOLLOW must also check the directory entry.
			if (!constants.O_NOFOLLOW) {
				const entry = await lstat(path, { bigint: true });
				if (!entry.isFile() || entry.ino !== info.ino || entry.dev !== info.dev) throw refused();
			}
		}
		const previous = await file.readFile();
		if (previous.equals(contents)) return false;
		if (check) throw stale();
		if (!writable || !isSnapshot(previous)) throw refused();
		// readFile left the cursor at EOF. Use explicit byte offsets and
		// remove any old suffix only after writing the complete replacement.
		for (let offset = 0; offset < contents.length;) {
			const { bytesWritten } = await file.write(contents, offset, contents.length - offset, offset);
			if (bytesWritten === 0) throw new Error('Could not finish writing ' + path);
			offset += bytesWritten;
		}
		if (previous.length > contents.length) await file.truncate(contents.length);
		return true;
	} finally {
		await file.close();
	}
}

function hasFields(value: unknown, ...fields: string[]): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		&& Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

// A snapshot can be committed and updated in another checkout. Recognize
// the complete v1 structure, including nested keys, before replacing it.
function isSnapshot(bytes: Buffer): boolean {
	if (!isUtf8(bytes)) return false;
	let data: unknown;
	try { data = JSON.parse(bytes.toString('utf8')); }
	catch { return false; }
	if (!hasFields(data, 'schemaVersion', 'languageVersion', 'modules') || data.schemaVersion !== 1
		|| typeof data.languageVersion !== 'string' || !Array.isArray(data.modules)) return false;
	for (const entry of data.modules) {
		if (!hasFields(entry, 'path', 'declarations') || typeof entry.path !== 'string' || !Array.isArray(entry.declarations)) return false;
		for (const item of entry.declarations) {
			if (!hasFields(item, 'kind', 'name', 'signature', 'attributes') || typeof item.kind !== 'string'
				|| typeof item.name !== 'string' || typeof item.signature !== 'string' || !Array.isArray(item.attributes)) return false;
			for (const attribute of item.attributes) {
				if (!hasFields(attribute, 'name', 'arguments') || typeof attribute.name !== 'string'
					|| !Array.isArray(attribute.arguments) || !attribute.arguments.every(arg => typeof arg === 'string')) return false;
			}
		}
	}
	return true;
}

type TypePrinter = (reference: TypeReferenceNode | RecordExpression) => string;

function snapshotModule(module: ModuleNode, path: string, semantic: SemanticModel | undefined): ApiModule {
	const importedTypes = new Map<string, string>();
	const declarations: ApiDeclaration[] = [];
	// Re-exports also form part of the public surface. Track each binding
	// separately so grouping and import order do not change the snapshot.
	for (const entry of module.imports) {
		if (entry.sourceKind !== 'virune') continue;
		for (const { imported, local } of entry.items) {
			const binding = semantic?.namedTypes.get(local);
			if (binding !== undefined && semantic?.arena.get(binding).kind === 'named') {
				importedTypes.set(local, `import(${JSON.stringify(entry.source)}).${imported}`);
			}
			if (!entry.public) continue;
			const item = imported === local ? imported : `${imported} as ${local}`;
			const signature = `import${entry.typeOnly ? ' type' : ''} { ${item} } from ${JSON.stringify(entry.source)}`;
			declarations.push({ kind: 'reexport', name: local, signature, attributes: [] });
		}
	}
	// A private import contributes only where its type occurs in the public
	// surface. A generic parameter can shadow the import even in optional types.
	const print: TypePrinter = reference => {
		let name = reference.name;
		const origin = importedTypes.get(name);
		if (reference.kind === 'RecordExpression') return (origin ?? name) + typeArguments(reference.typeArguments, print);
		if (origin !== undefined && semantic && reference.resolvedTypeId !== undefined) {
			let resolved = semantic.arena.get(reference.resolvedTypeId);
			if (reference.optional && resolved.kind === 'option') resolved = semantic.arena.get(resolved.value);
			if (resolved.kind !== 'typeVariable') name = origin;
		}
		return formatType(reference, name, print);
	};
	for (const declaration of module.declarations) {
		if (isPublicDeclaration(declaration)) declarations.push(snapshotDeclaration(declaration, print));
	}
	declarations.sort((left, right) => compareNames(left.name, right.name) || compareNames(left.kind, right.kind));
	return { path, declarations };
}

function isPublicDeclaration(declaration: Declaration): boolean {
	return 'public' in declaration && declaration.public === true;
}

function snapshotDeclaration(declaration: Declaration, typeReference: TypePrinter): ApiDeclaration {
	const attributes = 'attributes' in declaration ? declaration.attributes.map(attribute => snapshotAttribute(attribute, typeReference)) : [];
	switch (declaration.kind) {
		case 'FunctionDeclaration': {
			const parameters = declaration.parameters.map(parameter => `${parameter.name}: ${typeReference(parameter.type)}`).join(', ');
			const result = declaration.returnType === undefined ? '<inferred>' : typeReference(declaration.returnType);
			const effects = declaration.effects.length === 0 ? '' : ` uses ${declaration.effects.join(', ')}`;
			return { kind: 'function', name: declaration.name, signature: `${declaration.async ? 'async ' : ''}fn ${declaration.name}${typeParameters(declaration.typeParameters)}(${parameters}) -> ${result}${effects}`, attributes };
		}
		case 'RecordDeclaration':
			return { kind: 'record', name: declaration.name, signature: `record ${declaration.name}${typeParameters(declaration.typeParameters)}${deriveClause(declaration.derives)} { ${declaration.fields.map(field => fieldSignature(field, typeReference)).join(', ')} }`, attributes };
		case 'EnumDeclaration':
			return { kind: 'enum', name: declaration.name, signature: `enum ${declaration.name}${typeParameters(declaration.typeParameters)}${deriveClause(declaration.derives)} { ${declaration.variants.map(variant => `${variant.name}${variant.values.length === 0 ? '' : `(${variant.values.map(typeReference).join(', ')})`}`).join(', ')} }`, attributes };
		case 'NewtypeDeclaration': return { kind: 'newtype', name: declaration.name, signature: `newtype ${declaration.name} = ${typeReference(declaration.underlying)}`, attributes };
		case 'TypeAliasDeclaration': return { kind: 'type', name: declaration.name, signature: `type ${declaration.name}${typeParameters(declaration.typeParameters)} = ${typeReference(declaration.target)}`, attributes };
		case 'TopLevelLetDeclaration': return { kind: 'const', name: declaration.name, signature: `const ${declaration.name}: ${declaration.annotation === undefined ? '<inferred>' : typeReference(declaration.annotation)}`, attributes };
		default: throw new Error(`Unsupported public declaration ${declaration.kind}`);
	}
}

function fieldSignature(field: RecordFieldNode, typeReference: TypePrinter): string {
	const annotations = field.attributes.map(attribute => snapshotAttribute(attribute, typeReference))
		.sort((left, right) => compareNames(left.name, right.name))
		.map(item => `@${item.name}${item.arguments.length === 0 ? '' : `(${item.arguments.join(', ')})`}`);
	return [...annotations, `${field.name}: ${typeReference(field.type)}`].join(' ');
}

function snapshotAttribute(attribute: AttributeNode, print: TypePrinter): ApiAttribute {
	return { name: attribute.name, arguments: attribute.arguments.map(argument => attributeArgument(argument, print)) };
}

// JSON defaults can be nested constants. Keep their values independent of
// source offsets, spacing and comments.
function attributeArgument(value: AttributeNode['arguments'][number], print: TypePrinter): string {
	const render = (argument: AttributeNode['arguments'][number]) => attributeArgument(argument, print);
	switch (value.kind) {
		case 'LiteralExpression':
			if (value.literalKind === 'String') return JSON.stringify(value.value);
			if (value.literalKind === 'BigInt') return `${String(value.value)}n`;
			return String(value.value);
		case 'IdentifierExpression': return value.name;
		case 'ListExpression': return `[${value.items.map(render).join(', ')}]`;
		case 'TupleExpression': return `(${value.items.map(render).join(', ')})`;
		case 'RecordExpression': {
			const fields = value.entries.map(entry => `${entry.name}: ${render(entry.value)}`);
			return `${print(value)} { ${fields.join(', ')} }`;
		}
		case 'CallExpression':
			return `${render(value.callee)}${typeArguments(value.typeArguments, print)}(${value.arguments.map(render).join(', ')})`;
		default: return `<${value.kind}>`;
	}
}

function typeParameters(parameters: readonly { readonly name: string }[]): string {
	return parameters.length === 0 ? '' : `<${parameters.map(item => item.name).join(', ')}>`;
}

function deriveClause(derives: readonly string[]): string { return derives.length === 0 ? '' : ` derives ${derives.join(', ')}`; }

function typeArguments(types: readonly TypeReferenceNode[], typeReference: TypePrinter): string {
	return types.length === 0 ? '' : `<${types.map(typeReference).join(', ')}>`;
}

function formatType(reference: TypeReferenceNode, name: string, typeReference: TypePrinter): string {
	if (reference.functionType !== undefined) {
		const { async, parameters, result, effects } = reference.functionType;
		const uses = effects.length === 0 ? '' : ` uses ${effects.join(', ')}`;
		return `${async ? 'async ' : ''}fn(${parameters.map(typeReference).join(', ')}) -> ${typeReference(result)}${uses}${reference.optional ? '?' : ''}`;
	}
	if (reference.name === '$Tuple') return `(${reference.arguments.map(typeReference).join(', ')})${reference.optional ? '?' : ''}`;
	return `${name}${typeArguments(reference.arguments, typeReference)}${reference.optional ? '?' : ''}`;
}

function isInside(root: string, target: string): boolean {
	const path = relative(root, target);
	return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !path.startsWith(sep));
}

async function collectViruneFiles(path: string): Promise<string[]> {
	const info = await stat(path);
	if (info.isFile()) return path.endsWith('.virune') ? [path] : [];
	const files: string[] = [];
	for (const entry of await readdir(path, { withFileTypes: true })) {
		if (['node_modules', 'dist', '.git', '.virune-cache'].includes(entry.name)) continue;
		const child = resolve(path, entry.name);
		if (entry.isDirectory()) files.push(...await collectViruneFiles(child));
		else if (entry.name.endsWith('.virune')) files.push(child);
	}
	return files.sort();
}
