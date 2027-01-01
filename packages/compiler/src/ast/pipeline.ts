import type { CallExpression, PipelineExpression } from './nodes.js';

/**
 * Insert the input on the original target before lowering any nested pipes.
 * The outer call has the pipeline's span, node identity and checked result.
 * An explicit target also carries the syntax and evidence of its invocation.
 */
export function pipelineCall(expression: PipelineExpression): CallExpression {
	const { left, right, ...node } = expression;
	if (right.kind === 'CallExpression') {
		return { ...right, ...node, kind: 'CallExpression', arguments: [left, ...right.arguments] };
	}
	return { ...node, kind: 'CallExpression', callee: right, typeArguments: [], arguments: [left] };
}
