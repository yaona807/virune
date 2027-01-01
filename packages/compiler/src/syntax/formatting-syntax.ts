import type { IToken } from 'chevrotain';
import type * as A from '../ast/nodes.js';

// The checker consumes normalized expressions. A formatter also needs to know
// which parentheses kept comments inside expressions, and which operand an
// await had before the parser lifted a trailing question mark.
export class FormattingSyntax {
	public readonly groups: WeakMap<A.Expression | A.VariantPattern, number> = new WeakMap();
	public readonly awaitOperands = new WeakMap<A.TryExpression, A.TryExpression>();
	public readonly assignmentTargets = new WeakMap<A.Statement, A.Expression>();

	readonly #commented = new Set<number>();

	public constructor(tokens: readonly IToken[], comments: readonly IToken[]) {
		if (comments.length === 0) return;
		// Removing an inner pair can move a comment past a neighboring ')'.
		// Keep every pair inside the outermost group containing the comment.
		const opens: number[] = [];
		let depth = 0;
		let comment = 0;
		for (const token of tokens) {
			if (token.tokenType.name === 'LParen') {
				opens.push(token.startOffset);
				depth++;
			} else if (token.tokenType.name === 'RParen' && depth > 0) {
				depth--;
				if (depth !== 0) continue;
				while (comment < comments.length && comments[comment]!.startOffset < opens[0]!) comment++;
				if (comment < comments.length && comments[comment]!.startOffset < token.startOffset) {
					for (const offset of opens) this.#commented.add(offset);
				}
				opens.length = 0;
			}
		}
	}

	public group(node: A.Expression | A.VariantPattern, token: IToken | undefined): void {
		if (token !== undefined && this.#commented.has(token.startOffset)) this.groups.set(node, (this.groups.get(node) ?? 0) + 1);
	}
}
