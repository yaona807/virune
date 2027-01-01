import { isUtf8 } from 'node:buffer';
import { lstat, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { buildProject, loadConfig, type AttributeNode, type Declaration, type ModuleNode, type RecordFieldNode, type TypeReferenceNode } from '@virune/compiler/experimental';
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
		.map(module => snapshotModule(module.ast!, relative(sourceRoot, module.source.path).replaceAll('\\', '/')))
		.filter(module => module.declarations.length > 0)
		.sort((left, right) => compareNames(left.path, right.path));
	const snapshot: ApiSnapshot = { schemaVersion: 1, languageVersion: result.config.languageVersion, modules };
	const path = resolve(root, options.output ?? 'virune.api.json');
	const text = `${JSON.stringify(snapshot, null, 2)}\n`;
	const refused = () => new Error('Cannot overwrite ' + path + '. Choose another snapshot path with --out.');
	let previous: Buffer | undefined;
	try {
		const info = await lstat(path);
		if (!options.check && (!info.isFile() || info.nlink !== 1)) throw refused();
		previous = await readFile(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	const changed = previous === undefined || !previous.equals(Buffer.from(text));
	if (options.check) {
		if (changed) throw new Error(`Public API snapshot is out of date: ${path}`);
	} else if (changed) {
		if (previous !== undefined && !isSnapshot(previous)) throw refused();
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, text, { encoding: 'utf8', flag: previous === undefined ? 'wx' : 'w' });
	}
	return { path, snapshot, changed };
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

function snapshotModule(module: ModuleNode, path: string): ApiModule {
	const declarations = module.declarations.filter(isPublicDeclaration).map(snapshotDeclaration);
	// Re-exports also form part of the public surface. Track each binding
	// separately so grouping and import order do not change the snapshot.
	for (const entry of module.imports) {
		if (!entry.public || entry.sourceKind !== 'virune') continue;
		for (const { imported, local } of entry.items) {
			const item = imported === local ? imported : `${imported} as ${local}`;
			const signature = `import${entry.typeOnly ? ' type' : ''} { ${item} } from ${JSON.stringify(entry.source)}`;
			declarations.push({ kind: 'reexport', name: local, signature, attributes: [] });
		}
	}
	declarations.sort((left, right) => compareNames(left.name, right.name) || compareNames(left.kind, right.kind));
	return { path, declarations };
}

function isPublicDeclaration(declaration: Declaration): boolean {
	return 'public' in declaration && declaration.public === true;
}

function snapshotDeclaration(declaration: Declaration): ApiDeclaration {
	const attributes = 'attributes' in declaration ? declaration.attributes.map(snapshotAttribute) : [];
	switch (declaration.kind) {
		case 'FunctionDeclaration': {
			const parameters = declaration.parameters.map(parameter => `${parameter.name}: ${typeReference(parameter.type)}`).join(', ');
			const result = declaration.returnType === undefined ? '<inferred>' : typeReference(declaration.returnType);
			const effects = declaration.effects.length === 0 ? '' : ` uses ${declaration.effects.join(', ')}`;
			return { kind: 'function', name: declaration.name, signature: `${declaration.async ? 'async ' : ''}fn ${declaration.name}${typeParameters(declaration.typeParameters)}(${parameters}) -> ${result}${effects}`, attributes };
		}
		case 'RecordDeclaration':
			return { kind: 'record', name: declaration.name, signature: `record ${declaration.name}${typeParameters(declaration.typeParameters)}${deriveClause(declaration.derives)} { ${declaration.fields.map(fieldSignature).join(', ')} }`, attributes };
		case 'EnumDeclaration':
			return { kind: 'enum', name: declaration.name, signature: `enum ${declaration.name}${typeParameters(declaration.typeParameters)}${deriveClause(declaration.derives)} { ${declaration.variants.map(variant => `${variant.name}${variant.values.length === 0 ? '' : `(${variant.values.map(typeReference).join(', ')})`}`).join(', ')} }`, attributes };
		case 'NewtypeDeclaration': return { kind: 'newtype', name: declaration.name, signature: `newtype ${declaration.name} = ${typeReference(declaration.underlying)}`, attributes };
		case 'TypeAliasDeclaration': return { kind: 'type', name: declaration.name, signature: `type ${declaration.name}${typeParameters(declaration.typeParameters)} = ${typeReference(declaration.target)}`, attributes };
		case 'TopLevelLetDeclaration': return { kind: 'const', name: declaration.name, signature: `const ${declaration.name}: ${declaration.annotation === undefined ? '<inferred>' : typeReference(declaration.annotation)}`, attributes };
		default: throw new Error(`Unsupported public declaration ${declaration.kind}`);
	}
}

function fieldSignature(field: RecordFieldNode): string {
	const annotations = field.attributes.map(snapshotAttribute)
		.sort((left, right) => compareNames(left.name, right.name))
		.map(item => `@${item.name}${item.arguments.length === 0 ? '' : `(${item.arguments.join(', ')})`}`);
	return [...annotations, `${field.name}: ${typeReference(field.type)}`].join(' ');
}

function snapshotAttribute(attribute: AttributeNode): ApiAttribute {
	return { name: attribute.name, arguments: attribute.arguments.map(attributeArgument) };
}

// JSON defaults can be nested constants. Keep their values independent of
// source offsets, spacing and comments.
function attributeArgument(value: AttributeNode['arguments'][number]): string {
	switch (value.kind) {
		case 'LiteralExpression':
			if (value.literalKind === 'String') return JSON.stringify(value.value);
			if (value.literalKind === 'BigInt') return `${String(value.value)}n`;
			return String(value.value);
		case 'IdentifierExpression': return value.name;
		case 'ListExpression': return `[${value.items.map(attributeArgument).join(', ')}]`;
		case 'TupleExpression': return `(${value.items.map(attributeArgument).join(', ')})`;
		case 'RecordExpression': {
			const fields = value.entries.map(entry => `${entry.name}: ${attributeArgument(entry.value)}`);
			return `${value.name}${typeArguments(value.typeArguments)} { ${fields.join(', ')} }`;
		}
		case 'CallExpression':
			return `${attributeArgument(value.callee)}${typeArguments(value.typeArguments)}(${value.arguments.map(attributeArgument).join(', ')})`;
		default: return `<${value.kind}>`;
	}
}

function typeParameters(parameters: readonly { readonly name: string }[]): string {
	return parameters.length === 0 ? '' : `<${parameters.map(item => item.name).join(', ')}>`;
}

function deriveClause(derives: readonly string[]): string { return derives.length === 0 ? '' : ` derives ${derives.join(', ')}`; }

function typeArguments(types: readonly TypeReferenceNode[]): string {
	return types.length === 0 ? '' : `<${types.map(typeReference).join(', ')}>`;
}

function typeReference(reference: TypeReferenceNode): string {
	if (reference.functionType !== undefined) {
		const { async, parameters, result, effects } = reference.functionType;
		const uses = effects.length === 0 ? '' : ` uses ${effects.join(', ')}`;
		return `${async ? 'async ' : ''}fn(${parameters.map(typeReference).join(', ')}) -> ${typeReference(result)}${uses}${reference.optional ? '?' : ''}`;
	}
	if (reference.name === '$Tuple') return `(${reference.arguments.map(typeReference).join(', ')})${reference.optional ? '?' : ''}`;
	return `${reference.name}${typeArguments(reference.arguments)}${reference.optional ? '?' : ''}`;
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
