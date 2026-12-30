// Fixed AI-authored inputs. These templates do not read expectations.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import cases from './cases.json' with { type: 'json' };

export const ids = cases.map(row => row.id);
export const variants = ['virune', 'structural', 'brand', 'witness'];
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function sources(spec, variant, local) {
  const virune = variant === 'virune';
  const pub = virune ? 'pub' : 'export';
  const number = virune ? 'Int' : 'number';
  const string = virune ? 'String' : 'string';
  const tuple = (a, b) => virune ? '(' + a + ', ' + b + ')' : 'readonly [' + a + ', ' + b + ']';
  const list = item => (virune ? 'List<' : 'ReadonlyArray<') + item + '>';
  const fn = (a, b) => virune ? 'fn(' + a + ') -> ' + b : '(item: ' + a + ') => ' + b;
  const alias = (name, target) => pub + ' type ' + name + ' = ' + target;
  const files = {};
  function file(name, lines) {
    files['src/' + name + (virune ? '.virune' : '.ts')] = lines.join('\n') + '\n';
  }
  function link(names, name, reexport = false) {
    const verb = reexport ? (virune ? 'pub import' : 'export') : 'import';
    return verb + ' { ' + names + ' } from "./' + name + (virune ? '.virune' : '') + '"';
  }

  function record(name, field, type, generic = false, extra = false) {
    const extraText = extra ? (virune ? ', batch: Int' : '; readonly batch: number') : '';
    const declared = name + (generic ? '<T>' : '');
    if (virune) return 'pub record ' + declared + ' { ' + field + ': ' + type + extraText + ' }';
    const tagged = variant !== 'structural';
    const tag = name + 'Tag';
    const marker = variant === 'witness' && generic ? '(value: T) => T' : 'true';
    const prefix = tagged ? 'declare const ' + tag + ': unique symbol\n' : '';
    const property = tagged ? '; readonly [' + tag + ']: ' + marker : '';
    return prefix + 'export type ' + declared + ' = { readonly ' + field + ': ' + type + extraText + property + ' }';
  }

  function provider(name) {
    if (name.startsWith('via')) {
      const next = name === 'viaSouth' ? 'south' : 'north';
      provider(next);
      file(name, [link('Permit', next, true)]);
    } else if (name.startsWith('alias') || name === 'chainNorth') {
      const next = name === 'chainNorth' ? 'aliasNorth' : name === 'aliasSouth' ? 'south' : 'north';
      provider(next);
      if (!local) file(name, [link('Permit as Original', next), alias('Permit', 'Original')]);
    } else {
      const kind = spec[name + 'Field'];
      file(name, [record('Permit', 'stamp', kind === 'string' ? string : number, false, kind === 'extended')]);
    }
  }

  // Same-module inputs use role-specific local names and local transparent
  // aliases. A consumer of a public signature crossing an unsupported import
  // boundary in the original layout must keep the original failed result.
  const imports = [], aliases = [], declarations = [];
  const receiverName = spec.renameFunction ? 'accept' : 'receive';
  function endpoint(receiver) {
    const module = receiver ? 'receiver' : 'supplier';
    const role = local ? (receiver ? 'Received' : 'Supplied') : '';
    const owner = spec[module];
    const form = (receiver ? spec.arg : spec.returned) ?? spec.form;
    const permit = role + (receiver && spec.rename ? 'LocalPermit' : 'Permit');
    const parcel = role + 'Parcel', marker = role + 'Marker';
    const uses = [];
    provider(owner);
    if (!['markerString', 'markerNumber'].includes(form)) {
      if (local && (owner.startsWith('alias') || owner === 'chainNorth')) {
        uses.push(link('Permit as ' + role + 'Origin', owner === 'aliasSouth' ? 'south' : 'north'));
        if (owner === 'chainNorth') aliases.push(alias(role + 'Via', role + 'Origin'));
        aliases.push(alias(permit, role + (owner === 'chainNorth' ? 'Via' : 'Origin')));
      } else {
        uses.push(link(permit === 'Permit' ? 'Permit' : 'Permit as ' + permit, owner));
      }
    }
    if (['box', 'phantom', 'boxedMarker', 'markerList', 'markerNumber', 'markerString'].includes(form)) {
      const vault = spec[module + 'Vault'] ?? 'vault-a';
      file(vault, [record('Parcel', 'item', 'T', true), record('Marker', 'stamp', number, true)]);
      const names = form === 'boxedMarker' ? ['Parcel', 'Marker'] : [form === 'box' ? 'Parcel' : 'Marker'];
      uses.push(link(names.map(n => local ? n + ' as ' + role + n : n).join(', '), vault));
    }
    const tag = marker + '<' + permit + '>';
    const forms = {
      permit, pair: tuple(permit, number), reverse: tuple(number, permit), repeat: tuple(permit, permit),
      stringPair: tuple(permit, string), list: list(permit), nested: tuple(list(permit), permit),
      box: parcel + '<' + permit + '>', phantom: tag, boxedMarker: parcel + '<' + tag + '>',
      markerList: list(tag), callback: fn(permit, number), factory: fn(number, permit),
      markerNumber: marker + '<' + number + '>', markerString: marker + '<' + string + '>',
    };
    assert.ok(Object.hasOwn(forms, form));
    const type = receiver && spec.invalid ? 'NonexistentPermit' : forms[form];
    const body = [];
    if (receiver) {
      const params = 'item: ' + type + (spec.more ? ', extra: ' + number : '');
      const result = spec.result === 'string' ? string : number;
      const value = spec.result === 'string' ? '"ok"' : String(spec.amount ?? 1);
      body.push(virune ? 'pub fn ' + receiverName + '(' + params + ') -> ' + result + ' => ' + value :
        'export function ' + receiverName + '(' + params + '): ' + result + ' { return ' + value + ' }');
    } else {
      body.push(alias('Issued', type), virune ? 'pub fn supply(item: Issued) -> ' + type + ' => item' :
        'export function supply(item: Issued): ' + type + ' { return item }');
    }
    if (local) {
      imports.push(...uses);
      declarations.push(...body);
    } else file(module, [...uses, ...body]);
  }
  endpoint(false);
  endpoint(true);
  file('main', local ? [...imports, ...aliases, ...declarations] :
    [link('supply, Issued', 'supplier', true), link(receiverName, 'receiver', true)]);
  // The final line is appended only for the same-module client check.
  const forward = virune ? 'pub fn forward(item: Issued) -> Int => receive(supply(item))' :
    'export function forward(item: Issued): number { return receive(supply(item)) }';
  file('client', local ? [forward] : [link('supply, Issued, receive', 'main'), forward]);
  return Object.fromEntries(Object.keys(files).sort().map(path => [path, files[path]]));
}

export function materialize(id, variant, layout) {
  assert.ok(variants.includes(variant) && ['public', 'modules', 'local'].includes(layout));
  const row = cases.find(c => c.id === id);
  assert.ok(row);
  const state = { supplier: 'north', receiver: 'north', form: 'permit', ...row.base };
  const base = sources(state, variant, layout === 'local');
  const head = sources({ ...state, ...row.patch }, variant, layout === 'local');
  const client = variant === 'virune' ? 'src/client.virune' : 'src/client.ts';
  assert.equal(base[client], head[client]);
  return { base, head };
}

export function selectedFiles(sources, local, client) {
  const files = { ...sources };
  const ext = Object.hasOwn(files, 'src/main.ts') ? 'ts' : 'virune';
  if (client && local) files['src/main.' + ext] += files['src/client.' + ext];
  if (!client || local) delete files['src/client.' + ext];
  return files;
}
