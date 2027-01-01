// Experimental projection of one *trusted, unmodified* checked result.
// This code does not resolve modules or consume snapshots from disk.
import { externalExecutionReadiness, externalOperationSequence } from '@virune/compiler/experimental';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const offsets = span => [span.start.offset, span.end.offset];
// Raw compiler anchors can cover just one binding. A point (even a
// single-character binding) is conservatively treated as unavailable.
// Never interpret these as half-open ranges for the entire declaration.
const anchor = span => span.start.offset === span.end.offset ? null : offsets(span);

function observedLoad(operation, declaration, source, platform) {
	const { span, decision, runtimeWitness, moduleSpecifier } = operation;
	const [start, end] = offsets(span);
	if (operation.nodeId !== declaration.id || moduleSpecifier !== declaration.source
		|| declaration.span.fileId !== source.id || !same(offsets(declaration.span), [start, end])
		|| start < 0 || start > end || end > source.text.length
		|| (runtimeWitness && (runtimeWitness.platform !== platform || runtimeWitness.moduleSpecifier !== moduleSpecifier))) {
		throw new Error('Load provenance mismatch');
	}
	// Only the fixed fixture layout has one directory per package name.
	// Keep the full witness, including format, version and conditions, separate from this key.
	let locator = null;
	if (decision.status === 'resolved' && decision.obligations.some(obligation =>
		obligation.kind === 'runtime-resolution' && obligation.status === 'discharged')) {
		if (runtimeWitness?.runtimeFormat === 'builtin' && runtimeWitness.runtimeEntry) locator = [null, runtimeWitness.runtimeEntry];
		else if (runtimeWitness?.packageName && runtimeWitness.runtimeEntry) locator = [runtimeWitness.packageName, runtimeWitness.runtimeEntry];
	}
	return { moduleSpecifier, compilerOffsets: anchor(span), decision, runtimeWitness: runtimeWitness ?? null, locator };
}

export function project(checked, platform) {
	const { source, ast, semantic, diagnostics } = checked;
	const errors = diagnostics.filter(item => item.severity === 'error').map(item => item.code);
	const incomplete = reason => ({ status: 'incomplete', reason, errors });
	// A failed check may have an empty registered sequence. It is never evidence of zero loads.
	if (errors.length || !ast || !semantic || semantic.diagnostics.hasErrors) return incomplete('check-failed');
	const declarations = ast.imports.filter(item => item.sourceKind === 'javascript');
	const runtime = declarations.filter(item => !item.typeOnly);
	const extern = ast.declarations.filter(item => item.kind === 'ExternDeclaration');
	let operations;
	try {
		operations = externalOperationSequence(semantic);
	} catch {
		return incomplete('operation-evidence-unavailable');
	}
	const loads = operations.filter(item => item.kind === 'module-load');
	if (loads.length !== runtime.length) return incomplete('load-count-mismatch');
	let facts;
	try {
		facts = loads.map((item, index) => observedLoad(item, runtime[index], source, platform));
	} catch {
		return incomplete('load-provenance-mismatch');
	}
	const readiness = externalExecutionReadiness(semantic);
	const reasons = readiness.blockers.map(item => item.reason);
	if (facts.some(item => item.locator === null) && reasons.length === 0) reasons.push('locator-unavailable');
	return {
		status: 'observed',
		errors,
		declaredEffects: ast.declarations.filter(item => item.kind === 'FunctionDeclaration')
			.map(item => [item.name, [...item.effects].sort()]),
		readiness,
		loads: facts,
		// Provider entry metadata, one per binding (also for type-only imports).
		// The current declarationGraphHash reads just the selected declaration file.
		declarationInputs: semantic.interop.moduleWitnesses.map(witness => ({
			moduleSpecifier: witness.moduleSpecifier,
			packageName: witness.declarationPackageName ?? null,
			version: witness.declarationPackageVersion ?? null,
			entry: witness.declarationEntry ?? null,
			entryHash: witness.declarationGraphHash ?? null,
			manifestHash: witness.declarationPackageJsonHash ?? null,
		})),
		coverage: {
			reasons,
			observed: facts.length,
			located: facts.filter(item => item.locator !== null).length,
			typeOnlyImports: declarations.length - runtime.length,
			otherOperations: operations.length - loads.length,
			unsafeModule: ast.unsafe,
			missingAnchors: facts.filter(item => item.compilerOffsets === null).length,
			excludedExterns: extern.map(item => ({ unsafe: item.unsafe, compilerOffsets: anchor(item.span) })),
		},
	};
}

function comparableLoads(checked) {
	return checked.loads.map(({ moduleSpecifier, decision, runtimeWitness }) => ({ moduleSpecifier, decision, runtimeWitness }));
}

function locators(checked) {
	return checked.loads.map(item => JSON.stringify(item.locator)).sort();
}

// A fold over two snapshots from the same trusted invocation. Keep both intact.
export function compare(base, head) {
	const a = base.checked;
	const b = head.checked;
	const inputs = {
		sourceChanged: base.sourceSha256 !== head.sourceSha256,
		suppliedFilesChanged: !same(base.materials, head.materials),
	};
	if (base.platform !== head.platform) return { ...inputs, status: 'incompatible', reason: 'different-platform' };
	if (a.status !== 'observed' || b.status !== 'observed') return { ...inputs, status: 'incomplete', reason: 'missing-observation' };
	const loadFactsChanged = !same(comparableLoads(a), comparableLoads(b));
	const locatorCountsOrReasonsChanged = !same(a.coverage.reasons, b.coverage.reasons)
		|| a.coverage.observed !== b.coverage.observed || a.coverage.located !== b.coverage.located;
	const facts = { ...inputs, loadFactsChanged, locatorCountsOrReasonsChanged };
	if (a.coverage.excludedExterns.length || b.coverage.excludedExterns.length) {
		return { ...facts, status: 'unknown', reason: 'extern-outside-scope' };
	}
	if (a.coverage.reasons.length || b.coverage.reasons.length) {
		return { ...facts, status: 'unknown', reason: 'unlocated-load' };
	}
	return { ...facts, status: 'partial', locatorMultisetChanged: !same(locators(a), locators(b)) };
}
