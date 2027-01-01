// Run only on the fixed, preverified data-only study projection.
import { join } from 'node:path';
import { compareExperimentalProjectReview } from '../probe-project-semantic-review.mjs';

const root = process.argv[2];
const report = await compareExperimentalProjectReview(join(root, 'a'), join(root, 'b'), {
	includeObservedCallSiteCounts: true, includeUnresolvedCallSiteCounts: true,
	includeInternalSignatureDisplays: true, includeCheckedSourceClosure: true, includeProjectConfiguration: true,
});
process.stdout.write(JSON.stringify(report) + '\n');
