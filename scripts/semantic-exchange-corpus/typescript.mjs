// Use only the repository TypeScript installation and the generated sources.
// No tsconfig discovery, ambient packages, project plugins or JS execution.
import assert from 'node:assert/strict';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { digest } from './sources.mjs';

const lib = dirname(fileURLToPath(import.meta.resolve('typescript')));
const fromLib = path => dirname(resolve(path)) === lib && /^lib\.[a-z0-9.]+\.d\.ts$/u.test(relative(lib, path));
const options = {
  strict: true, skipLibCheck: false, types: [], lib: ['lib.es5.d.ts'],
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ES2022, declaration: true, emitDeclarationOnly: true,
  noEmitOnError: true, incremental: false, newLine: ts.NewLineKind.LineFeed,
};

// Both endpoints are concrete, non-overloaded functions in these fixtures.
function assignment(program, root, layout) {
  function find(source, name) {
    const file = program.getSourceFile(resolve(root, 'src', (layout === 'local' ? 'main' : source) + '.ts'));
    return file.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === name);
  }
  const supply = find('supplier', 'supply');
  const parameter = find('receiver', 'receive')?.parameters[0];
  if (!supply || !parameter) return 'unpaired';
  const checker = program.getTypeChecker();
  const source = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(supply));
  return checker.isTypeAssignableTo(source, checker.getTypeAtLocation(parameter)) ? 'compatible' : 'incompatible';
}

export function checkTypeScript(root, files, layout, client) {
  assert.notEqual(layout, 'modules');
  const key = path => relative(root, path).split(sep).join('/');
  const reads = new Map();
  const declarations = new Map();
  const separate = layout === 'public' && client;
  const entry = separate ? 'src/client.ts' : 'src/main.ts';
  const surface = layout === 'local' ? 'src/main.d.ts' : 'src/receiver.d.ts';
  function readFile(path) {
    const id = key(path);
    if (Object.hasOwn(files, id)) {
      reads.set(id, digest(files[id]));
      return files[id];
    }
    if (!fromLib(path)) return undefined;
    const text = ts.sys.readFile(path);
    if (text !== undefined) reads.set('tslib/' + relative(lib, path), digest(text));
    return text;
  }
  const host = {
    getSourceFile(path, language) {
      const text = readFile(path);
      return text === undefined ? undefined : ts.createSourceFile(path, text, language);
    },
    getDefaultLibFileName: config => ts.getDefaultLibFilePath(config),
    getCurrentDirectory: () => root,
    getCanonicalFileName: path => path,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: path => Object.hasOwn(files, key(path)) || (fromLib(path) && ts.sys.fileExists(path)),
    readFile,
    directoryExists: path => [root, resolve(root, 'src'), lib].includes(resolve(path)),
    writeFile(path, text) {
      assert.match(key(path), /^src\/[A-Za-z0-9-]+\.d\.ts$/u);
      declarations.set(key(path), text);
    },
  };
  const program = ts.createProgram([resolve(root, entry)], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program).map(d => {
    const start = d.file?.getLineAndCharacterOfPosition(d.start ?? 0);
    return {
      code: 'TS' + d.code, level: ts.DiagnosticCategory[d.category].toLowerCase(),
      file: d.file ? key(d.file.fileName) : null,
      line: start ? start.line + 1 : null, column: start ? start.character + 1 : null,
    };
  });
  if (!diagnostics.some(d => d.level === 'error')) {
    assert.ok(reads.has(entry));
    assert.equal(reads.has('src/client.ts'), separate);
    if (!client) {
      const out = program.emit(undefined, host.writeFile, undefined, true);
      assert.ok(!out.emitSkipped && !out.diagnostics.length && declarations.has(surface));
    }
  }
  const report = {};
  if (declarations.size) {
    report.declarations = [...declarations.keys()].sort().map(k =>
      [k, digest(declarations.get(k)), Buffer.byteLength(declarations.get(k))]);
    report.receiver = declarations.get(surface);
    report.assignment = assignment(program, root, layout);
  }
  return { diagnostics, reads, report };
}
