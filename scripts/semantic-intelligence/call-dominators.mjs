// Consume a fresh indexCalls result. A linked route stops at the first
// arrival at its destination. An unavoidable function need not have an
// unavoidable call site. No statement about a runtime trace follows.

function reversePostorder(index, from) {
  const frame = id => ({ id, children: index.get(id).outgoing.keys() });
  const stack = [frame(from)];
  const seen = new Set([from]);
  const order = [];
  while (stack.length) {
    const edge = stack.at(-1).children.next();
    if (edge.done) order.push(stack.pop().id);
    else if (!seen.has(edge.value)) {
      seen.add(edge.value);
      stack.push(frame(edge.value));
    }
  }
  return order.reverse();
}

// Cooper, Harvey & Kennedy, A Simple, Fast Dominance Algorithm, Fig. 3.
// Climb the later node in reverse postorder until the chains meet.
function intersect(parent, rank, a, b) {
  while (a !== b) {
    if (rank.get(a) > rank.get(b)) a = parent.get(a);
    else b = parent.get(b);
  }
  return a;
}

function immediateDominators(index, order, rank) {
  const parent = new Map([[order[0], order[0]]]);
  let changed;
  do {
    changed = false;
    for (let i = 1; i < order.length; i++) {
      const id = order[i];
      let next;
      for (const caller of index.get(id).incoming.keys()) {
        if (!parent.has(caller)) continue;
        next = next === undefined ? caller : intersect(parent, rank, next, caller);
      }
      // Every reachable non-root has an earlier DFS tree predecessor.
      if (next === undefined) throw new Error('Inconsistent call index');
      if (next !== parent.get(id)) {
        changed = true;
        parent.set(id, next);
      }
    }
  } while (changed);
  return parent;
}

// A caller dominated by v can only call v *again*. Each other reachable
// caller can enter v for the first time, through any of its sites. If
// exactly one such site exists, it comes from v's immediate dominator.
function uniqueEntry(index, parent, rank, v) {
  const caller = parent.get(v);
  const { incoming } = index.get(v);
  const sites = incoming.get(caller);
  if (sites?.length !== 1) return;
  for (const other of incoming.keys()) {
    if (other !== caller && parent.has(other) && intersect(parent, rank, v, other) !== v) return;
  }
  return { caller, callee: v, ...sites[0] };
}

export function requiredCalls(index, from, targets) {
  if (!index.has(from) || !Array.isArray(targets) || !targets.length
    || Array.from(targets).some(to => to === from || !index.has(to))) {
    throw new Error('Expected checked targets distinct from the entry function');
  }
  const order = reversePostorder(index, from);
  const rank = new Map(order.map((id, i) => [id, i]));
  const parent = immediateDominators(index, order, rank);
  const entries = new Map();
  const routes = targets.map(to => {
    if (!parent.has(to)) return { to, status: 'unlinked' };
    const functions = [], sites = [];
    for (let v = to; v !== from; v = parent.get(v)) {
      if (v !== to) functions.push(v);
      if (!entries.has(v)) entries.set(v, uniqueEntry(index, parent, rank, v));
      const site = entries.get(v);
      if (site) sites.push({ ...site });
    }
    return { to, status: 'linked', functions: functions.reverse(), sites: sites.reverse() };
  });
  return {
    from, routes,
    scope: 'Only linked calls between named functions. Endpoints excluded from functions. '
      + 'Unlinked calls anywhere downstream of the entry may hide other routes. No runtime guarantee.',
    unknown: order.sort().flatMap(id => index.get(id).unknown.map(site => ({ ...site }))),
  };
}
