import type { TypeId } from '../source.js';
import type { Type } from './types.js';

type Named = Extract<Type, { kind: 'named' }>;
type Details = Pick<Named, 'fields' | 'variants' | 'underlying' | 'derives' | 'mustUse'>;

/** Internal arena entry. Factories use captured IDs only, never allocate types or read the arena. */
export class PendingNamed {
	readonly kind = 'named';
	readonly arguments: TypeId[] = [];

	constructor(
		readonly name: string,
		readonly declarationKind: Named['declarationKind'],
		private readonly details: () => Details,
		readonly definitionId = `std:${name}`,
	) {}

	materialize(): Named {
		const { kind, name, definitionId, declarationKind } = this;
		return { kind, name, definitionId, declarationKind, arguments: this.arguments, ...this.details() };
	}
}
