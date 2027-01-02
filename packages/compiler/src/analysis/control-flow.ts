import type * as A from '../ast/nodes.js';
import type { SourceSpan, TypeId } from '../source.js';
import type { TypeArena } from '../types/types.js';

export interface ControlFlowAnalysis {
	readonly alwaysTerminates: boolean;
	readonly unreachable: readonly SourceSpan[];
}

interface StatementAnalysis {
	readonly terminates: boolean;
	/** Loop exit analysis can rule out a later break after a literal branch.
	 * Keep ordinary return and unreachable diagnostics conservative. */
	readonly fallsThrough: boolean;
	/** A reachable break targets the immediately enclosing loop. */
	readonly breaksLoop: boolean;
	/** A reachable continue targets the immediately enclosing loop. */
	readonly continuesLoop: boolean;
	readonly unreachable: readonly SourceSpan[];
}

export function analyzeControlFlow(block: A.BlockStatement, arena: TypeArena): ControlFlowAnalysis {
	const result = analyzeBlock(block, arena);
	return { alwaysTerminates: result.terminates, unreachable: result.unreachable };
}

// Before type checking a body, unknown expression types conservatively
// fall through. A jump in a nested loop does not repeat its parent.
export function canRepeatLoop(body: A.BlockStatement, arena: TypeArena): boolean {
	const flow = analyzeBlock(body, arena);
	return flow.fallsThrough || flow.continuesLoop;
}

function analyzeBlock(block: A.BlockStatement, arena: TypeArena): StatementAnalysis {
	let terminated = false;
	let breaksLoop = false;
	let continuesLoop = false;
	let fallsThrough = true;
	const unreachable: SourceSpan[] = [];
	for (const statement of block.statements) {
		if (terminated) {
			unreachable.push(statement.span);
			continue;
		}
		const result = analyzeStatement(statement, arena);
		unreachable.push(...result.unreachable);
		terminated = result.terminates;
		if (fallsThrough) {
			breaksLoop ||= result.breaksLoop;
			continuesLoop ||= result.continuesLoop;
			fallsThrough = result.fallsThrough;
		}
	}
	return { terminates: terminated, fallsThrough, breaksLoop, continuesLoop, unreachable };
}

function flow(terminates: boolean, unreachable: readonly SourceSpan[] = [], breaksLoop = false): StatementAnalysis {
	return { terminates, fallsThrough: !terminates, breaksLoop, continuesLoop: false, unreachable };
}

function analyzeStatement(statement: A.Statement, arena: TypeArena): StatementAnalysis {
	switch (statement.kind) {
		case 'ReturnStatement': return flow(true);
		case 'ContinueStatement': return { ...flow(true), continuesLoop: true };
		case 'BreakStatement': return flow(true, [], true);
		case 'ExpressionStatement': case 'DiscardStatement': return flow(isNever(statement.expression.inferredTypeId, arena));
		case 'IfStatement': {
			const thenResult = analyzeBlock(statement.thenBlock, arena);
			const alternate = statement.elseBranch;
			const elseResult = alternate === undefined ? flow(false)
				: alternate.kind === 'BlockStatement' ? analyzeBlock(alternate, arena) : analyzeStatement(alternate, arena);
			// Both branches still contribute diagnostics. Only a possible path
			// can transfer control or exit the enclosing loop.
			const unreachable = [...thenResult.unreachable, ...elseResult.unreachable];
			const condition = literalBool(statement.condition);
			const selected = condition === undefined ? undefined : condition ? thenResult : elseResult;
			return {
				terminates: thenResult.terminates && elseResult.terminates,
				fallsThrough: selected?.fallsThrough ?? (thenResult.fallsThrough || elseResult.fallsThrough),
				breaksLoop: selected?.breaksLoop ?? (thenResult.breaksLoop || elseResult.breaksLoop),
				continuesLoop: selected?.continuesLoop ?? (thenResult.continuesLoop || elseResult.continuesLoop),
				unreachable,
			};
		}
		case 'WhileStatement': {
			const body = analyzeBlock(statement.body, arena);
			const alwaysRuns = literalBool(statement.condition) === true;
			// Falling off the body and continue both start another iteration. Only break exits while true.
			return flow(alwaysRuns && !body.breaksLoop, body.unreachable);
		}
		case 'ForStatement': return flow(false, analyzeBlock(statement.body, arena).unreachable);
		default: return flow(false);
	}
}

export function literalBool(expression: A.Expression): boolean | undefined {
	return expression.kind === 'LiteralExpression' && expression.literalKind === 'Bool' && typeof expression.value === 'boolean'
		? expression.value : undefined;
}

function isNever(typeId: TypeId | undefined, arena: TypeArena): boolean {
	return typeId !== undefined && arena.equals(typeId, arena.never);
}
