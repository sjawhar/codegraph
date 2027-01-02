#!/usr/bin/env node
'use strict';

// INFRA-6812 E1, step 1. Run beside a build of the stock extractor. Both
// the input path list and the result belong on the worker's private scratch.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

const usage = 'Usage: node scripts/e1-go-summary.cjs --base-root BASE --target-root TARGET --changed-paths PATHS.json --output CHANGES.json [--base-go-files BASE.json --target-go-files TARGET.json]';
const goOS = new Set('aix android darwin dragonfly freebsd hurd illumos ios js linux nacl netbsd openbsd plan9 solaris wasip1 windows zos'.split(' '));
const goArch = new Set('386 amd64 amd64p32 arm armbe arm64 arm64be loong64 mips mipsle mips64 mips64le mips64p32 mips64p32le ppc ppc64 ppc64le riscv riscv64 s390 s390x sparc sparc64 wasm'.split(' '));

function folder(file) {
  const dir = path.posix.dirname(file);
  return dir === '.' ? '' : dir;
}

function relativePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\') ||
      value.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw new Error('invalid-path-list');
  }
  return value;
}

function readPathList(file) {
  const input = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(input)) throw new Error('invalid-path-list');
  return [...new Set(input.map(relativePath))].sort();
}

function stat(root, relative) {
  try {
    return fs.statSync(path.join(root, relative));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function readSource(root, relative) {
  const absolute = fs.realpathSync(path.join(root, relative));
  const withinRoot = path.relative(root, absolute);
  if (path.isAbsolute(withinRoot) || withinRoot === '..' || withinRoot.startsWith(`..${path.sep}`)) {
    throw new Error('path-outside-checkout');
  }
  return fs.readFileSync(absolute, 'utf8');
}

function tokens(node) {
  if (!node || node.type === 'comment' || node.type === ';' || node.type === 'block') return null;
  if (node.childCount === 0 || /(?:string|rune)_literal$/.test(node.type)) return node.text;
  const children = node.children.map(tokens).filter(child => child !== null);
  const closing = children.at(-1);
  if ((closing === ')' || closing === ']' || closing === '}') && children.at(-2) === ',') {
    children.splice(-2, 1);
  }
  return [node.type, ...children];
}

function importPath(literal) {
  const value = literal.text.slice(1, -1);
  if (literal.type === 'raw_string_literal') return value.replace(/\r/g, '');
  const escapes = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  const pieces = [];
  for (const match of value.matchAll(/[^\\]+|\\(?:[0-7]{3}|x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)/gs)) {
    const part = match[0];
    if (!part.startsWith('\\')) pieces.push(Buffer.from(part));
    else if (/^[0-7]/.test(part[1])) pieces.push(Buffer.from([parseInt(part.slice(1), 8)]));
    else if (part[1] === 'x' && part.length === 4) pieces.push(Buffer.from([parseInt(part.slice(2), 16)]));
    else if ((part[1] === 'u' || part[1] === 'U') && part.length > 2) {
      pieces.push(Buffer.from(String.fromCodePoint(parseInt(part.slice(2), 16))));
    } else {
      pieces.push(Buffer.from(escapes[part[1]] ?? part[1]));
    }
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces));
}

function specs(node, specList, kinds) {
  return node.namedChildren.flatMap(child => child.type === specList ? child.namedChildren : [child])
    .filter(child => kinds.includes(child.type));
}

function importsIn(top) {
  return top.filter(node => node.type === 'import_declaration')
    .flatMap(node => specs(node, 'import_spec_list', ['import_spec']))
    .map(node => ({ alias: node.childForFieldName('name')?.text ?? null, path: importPath(node.childForFieldName('path')) }));
}

function buildConstraints(top, file) {
  const comments = [];
  for (const node of top) {
    if (node.type !== 'comment') break;
    const modern = /^\/\/go:build\s+(.+)$/.exec(node.text);
    const legacy = /^\/\/\s*\+build\s+(.+)$/.exec(node.text);
    if (modern) comments.push(['go:build', modern[1].replace(/\s/g, '')]);
    if (legacy) comments.push(['+build', legacy[1].trim().split(/\s+/)]);
  }
  const basename = path.posix.basename(file, '.go');
  const test = basename.endsWith('_test');
  const name = test ? basename.slice(0, -5) : basename;
  const parts = name.split('_');
  const arch = parts.length > 1 && goArch.has(parts.at(-1)) ? parts.pop() : null;
  const os = parts.length > 1 && goOS.has(parts.at(-1)) ? parts.at(-1) : null;
  return { comments, os, arch, test };
}

function typeName(node) {
  switch (node?.type) {
    case 'pointer_type':
    case 'parenthesized_type': return typeName(node.namedChild(0));
    case 'generic_type': return typeName(node.childForFieldName('type'));
    case 'qualified_type': return node.childForFieldName('name')?.text;
    case 'type_identifier': return node.text;
    default: return undefined;
  }
}

function identifiers(node) {
  return node.childrenForFieldName('name').filter(child => child.isNamed && child.type !== 'comment');
}

function anchor(node, name) {
  return JSON.stringify([node.startPosition.row + 1, node.startPosition.column, name]);
}

function valueShape(node) {
  switch (node?.type) {
    case 'int_literal':
    case 'float_literal':
    case 'imaginary_literal':
    case 'rune_literal':
      return node.type;
    case 'interpreted_string_literal':
    case 'raw_string_literal':
      return 'string_literal';
    case 'true':
    case 'false':
      return 'boolean_literal';
    case 'func_literal':
      return ['function', tokens(node.childForFieldName('parameters')), tokens(node.childForFieldName('result'))];
    case 'composite_literal':
    case 'type_conversion_expression':
      return [node.type, tokens(node.childForFieldName('type'))];
    case 'unary_expression':
      return ['unary', node.childForFieldName('operator')?.text, valueShape(node.childForFieldName('operand'))];
    case 'parenthesized_expression':
      return valueShape(node.namedChildren.find(child => child.type !== 'comment'));
    default: return tokens(node);
  }
}

// The file-local part of stock readGoPackageValueType/goValueType. The
// qualifier and candidate type name still need stock's graph and import
// lookups. Keep the input distinct from that observed resolution answer.
function stockPackageValueInput(node, lines) {
  if (!node) return ['no-stock-node'];
  for (let i = node.startLine - 1; i >= 0 && i > node.startLine - 200; i--) {
    const line = (lines[i] ?? '').replace(/\/\/.*$/, '');
    const own = i === node.startLine - 1;
    if (!own && /^\s*(?:$|\/\*|\*)/.test(line)) continue;
    const spec = /^\s*(?:(?:var|const)\s*(?:\(\s*)?)?([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)(.*)$/.exec(line);
    if (!spec || (own && !spec[1].split(/\s*,\s*/).includes(node.name))) break;
    const rest = spec[2].trim();
    if (!rest) {
      if (node.kind !== 'constant' || /^\s*(?:var|const)\b/.test(line)) break;
      continue;
    }
    const equals = rest.search(/=(?!=)/);
    const written = (equals < 0 ? rest : rest.slice(0, equals)).trim();
    if (/[:"'`]/.test(written)) break;
    if (written) return ['written', written.replace(/\s/g, '')];
    const initializer = /^\s*&?\s*(?:([A-Za-z_]\w*)\s*\.\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]\n]*\]\s*)?([({])/.exec(rest.slice(equals + 1));
    if (initializer) {
      const [, qualifier, name, open] = initializer;
      return [open === '{' ? 'composite' : 'conversion-or-call', qualifier ?? null, name];
    }
    break;
  }
  return ['undefined'];
}

function hasIota(node) {
  return !!node && (node.type === 'iota' || node.namedChildren.some(hasIota));
}

function summarizeGo(parser, extractFromSource, file, source) {
  const extracted = extractFromSource(file, source, 'go', undefined, () => {});
  if (extracted.errors.some(error => error.severity === 'error') || !extracted.nodes.some(node => node.kind === 'file')) {
    throw new Error('stock-extraction-error');
  }
  // Positions only join this parse to the stock extractor's nodes. They are
  // never included in a summary or compared across revisions.
  const stock = new Map(extracted.nodes.map(node => [JSON.stringify([node.startLine, node.startColumn, node.name]), node]));
  const tree = parser.parse(source);
  if (!tree) throw new Error('go-parse-error');
  try {
    if (tree.rootNode.hasError) throw new Error('go-parse-error');
    const top = tree.rootNode.namedChildren;
    const pkg = top.find(node => node.type === 'package_clause')?.namedChildren.find(node => node.type === 'package_identifier')?.text;
    if (!pkg) throw new Error('missing-package-clause');
    const declarations = [];
    const valueInputs = new Map();
    const lines = source.split(/\r?\n/);
    const declaration = (node, fallbackKind, name, receiver, signature) => {
      const extractedNode = stock.get(anchor(node, name));
      return {
        kind: extractedNode?.kind ?? fallbackKind,
        name,
        qualifiedName: [pkg, receiver, name].filter(Boolean).join('.'),
        receiver: receiver ?? null,
        exported: exported(name),
        signature,
      };
    };

    for (const node of top) {
      switch (node.type) {
        case 'function_declaration':
        case 'method_declaration': {
          const name = node.childForFieldName('name')?.text;
          const receiver = node.childForFieldName('receiver');
          const receiverType = receiver?.namedChildren.find(child => child.type === 'parameter_declaration')?.childForFieldName('type');
          const owner = typeName(receiverType);
          if (!name || (receiver && !owner)) throw new Error('unsupported-go-declaration');
          const signature = ['receiver', 'type_parameters', 'parameters', 'result'].map(field => tokens(node.childForFieldName(field)));
          declarations.push(declaration(node, owner ? 'method' : 'function', name, owner, signature));
          break;
        }
        case 'type_declaration': {
          for (const spec of specs(node, '', ['type_spec', 'type_alias'])) {
            const name = spec.childForFieldName('name')?.text;
            const type = spec.childForFieldName('type');
            if (!name || !type) throw new Error('unsupported-go-declaration');
            const kind = type.type === 'struct_type' ? 'struct' : type.type === 'interface_type' ? 'interface' : 'type_alias';
            const members = [];
            const embeddings = [];
            const constraints = [];
            if (kind === 'struct') {
              const fields = type.namedChildren.find(child => child.type === 'field_declaration_list');
              for (const field of fields?.namedChildren ?? []) {
                if (field.type !== 'field_declaration') continue;
                const fieldType = field.childForFieldName('type');
                const tag = tokens(field.childForFieldName('tag'));
                const names = identifiers(field);
                if (names.length > 0) {
                  for (const id of names) members.push({ kind: 'field', name: id.text, exported: exported(id.text), signature: [tokens(fieldType), tag] });
                } else {
                  const base = typeName(fieldType);
                  if (!base) throw new Error('unsupported-go-embedding');
                  const pointer = field.children.some(child => child.type === '*');
                  const embedding = { kind: 'embedded-field', name: base, exported: exported(base), signature: [pointer, tokens(fieldType), tag] };
                  members.push(embedding);
                  embeddings.push(embedding);
                }
              }
            } else if (kind === 'interface') {
              for (const elem of type.namedChildren) {
                if (elem.type === 'method_elem' || elem.type === 'method_spec') {
                  const method = elem.childForFieldName('name') ?? elem.namedChild(0);
                  members.push(declaration(elem, 'method', method.text, name, ['parameters', 'result'].map(field => tokens(elem.childForFieldName(field)))));
                } else if (elem.type === 'type_elem' && elem.namedChildren.filter(child => child.type !== 'comment').length === 1) {
                  const term = elem.namedChildren.find(child => child.type !== 'comment');
                  const base = typeName(term);
                  if (base) embeddings.push({ kind: 'embedded-interface', name: base, exported: exported(base), signature: tokens(term) });
                  else constraints.push(tokens(elem));
                } else if (elem.type !== 'comment') {
                  constraints.push(tokens(elem));
                }
              }
            }
            const aggregate = kind === 'struct' || kind === 'interface';
            const head = [spec.type === 'type_alias', tokens(spec.childForFieldName('type_parameters')), aggregate ? null : tokens(type)];
            declarations.push({ ...declaration(spec, kind, name, null, head), shape: tokens(type), members, embeddings, constraints });
          }
          break;
        }
        case 'const_declaration':
        case 'var_declaration': {
          const constant = node.type === 'const_declaration';
          let previous = { type: null, values: [] };
          const items = specs(node, 'var_spec_list', ['var_spec', 'const_spec']);
          for (const [ordinal, spec] of items.entries()) {
            const names = identifiers(spec);
            const type = spec.childForFieldName('type');
            const value = spec.childForFieldName('value');
            const explicit = { type, values: value?.namedChildren.filter(child => child.type !== 'comment') ?? [] };
            const effective = constant && !type && !value ? previous : explicit;
            previous = effective;
            for (const [index, id] of names.entries()) {
              const expression = effective.values[index] ?? (effective.values.length === 1 ? effective.values[0] : null);
              const explicitType = tokens(effective.type);
              const inferred = effective.type ? null : valueShape(expression);
              const initializer = constant ? tokens(expression) : inferred;
              const signature = [explicitType, initializer, constant && hasIota(expression) ? ordinal : null];
              declarations.push(declaration(spec, constant ? 'constant' : 'variable', id.text, null, signature));
              if (id.text !== '_') {
                if (!valueInputs.has(id.text)) valueInputs.set(id.text, []);
                valueInputs.get(id.text).push({
                  package: pkg,
                  syntax: [explicitType, inferred],
                  stockInput: stockPackageValueInput(stock.get(anchor(spec, id.text)), lines),
                });
              }
            }
          }
          break;
        }
      }
    }
    const summary = { header: { package: pkg, constraints: buildConstraints(top, file) }, imports: importsIn(top), declarations };
    return { summary, valueInputs };
  } finally {
    tree.delete();
  }
}

function exported(name) {
  return /^\p{Lu}/u.test(name);
}

function addKey(map, key) {
  map.set(JSON.stringify(key), key);
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function declarationFacts(summary, dir) {
  const records = new Map();
  function add(key, value) {
    const serialized = JSON.stringify(key);
    if (!records.has(serialized)) records.set(serialized, { key, values: [] });
    records.get(serialized).values.push([summary.header.package, value]);
  }
  for (const declaration of summary?.declarations ?? []) {
    const { shape, members, embeddings, constraints, ...identity } = declaration;
    const { name, receiver } = identity;
    // A value's candidate identity and the type inferred from its initializer
    // have different readers. Adding or removing the binding changes both.
    if (name !== '_') {
      const { signature, ...nameIdentity } = identity;
      const value = identity.kind === 'variable' || identity.kind === 'constant';
      add(['go-name', dir, name], value ? nameIdentity : identity);
    }
    if (receiver) {
      add(['go-type', dir, receiver], identity);
      add(['go-member', dir, receiver, name], identity);
    } else if (members) {
      add(['go-type', dir, name], [identity, shape, members, embeddings, constraints]);
      for (const member of [...members, ...embeddings.filter(item => item.kind === 'embedded-interface')]) {
        if (member.name !== '_') add(['go-member', dir, name, member.name], member);
        if (member.kind === 'method') add(['go-name', dir, member.name], member);
      }
    }
  }
  return records;
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function changedValueInputs(file, before, after, keys) {
  const result = [];
  const dir = folder(file);
  const summarize = items => items ? {
    syntaxDigest: digest(items.map(item => [item.package, item.syntax])),
    stockInputDigest: digest(items.map(item => [item.package, item.stockInput])),
  } : null;
  for (const name of new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])])) {
    const left = summarize(before?.get(name));
    const right = summarize(after?.get(name));
    const changed = !same(left, right);
    if (changed) addKey(keys, ['go-package-value-type', dir, name]);
    result.push({ name, before: left, after: right, changed });
  }
  return result;
}

function changedGoKeys(file, before, after, keys) {
  const dir = folder(file);
  if (!same(before?.header, after?.header)) {
    addKey(keys, ['go-header', file]);
    addKey(keys, ['go-package-folder', dir]);
  }
  if (!same(before?.imports, after?.imports)) addKey(keys, ['go-imports', file]);
  if (!same(before, after)) addKey(keys, ['go-declarations', file]);
  const left = declarationFacts(before, dir);
  const right = declarationFacts(after, dir);
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    if (same(left.get(id)?.values, right.get(id)?.values)) continue;
    const key = (left.get(id) ?? right.get(id)).key;
    addKey(keys, key);
    if (key[0] === 'go-name') {
      addKey(keys, ['go-name-any', key[2]]);
      addKey(keys, ['go-name-lower', key[2].replace(/[A-Z]/g, letter => letter.toLowerCase())]);
    }
  }
}

function checkoutGoFiles(root) {
  const files = [];
  const pending = [''];
  for (const dir of pending) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const relative = path.posix.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith('.go')) files.push(relative);
      if (entry.isDirectory() && entry.name !== '.git' && entry.name !== '.codegraph') pending.push(relative);
    }
  }
  return files.sort();
}

function goCheckout(root, loadGoModule, indexedFiles) {
  const files = indexedFiles ?? checkoutGoFiles(root);
  const nearest = new Map();
  function nearestModule(dir) {
    if (nearest.has(dir)) return nearest.get(dir);
    const manifest = dir ? `${dir}/go.mod` : 'go.mod';
    if (stat(root, manifest)?.isFile()) readSource(root, manifest);
    const module = loadGoModule(path.join(root, dir)) ?? (dir ? nearestModule(folder(dir)) : null);
    nearest.set(dir, module);
    return module;
  }
  const modules = new Set();
  for (const dir of new Set(['', ...files.map(folder)])) {
    const module = nearestModule(dir);
    if (module && !/(?:^|\/)(?:testdata|[_.][^/]*)(?:\/|$)/.test(path.relative(root, module.rootDir))) modules.add(module);
  }
  return { root, files, nearestModule, modules: [...modules] };
}

function moduleMappings(parser, goModule, roots, indexedFiles, keys) {
  const [base, target] = roots.map((root, index) => goCheckout(root, goModule.loadGoModule, indexedFiles[index]));
  const moduleId = (checkout, mod) => mod ? [mod.modulePath, path.relative(checkout.root, mod.rootDir)] : null;
  const changedGlobal = !same(base.modules.map(mod => moduleId(base, mod)), target.modules.map(mod => moduleId(target, mod)));
  const origins = new Map();
  for (const file of new Set([...base.files, ...target.files])) {
    const dir = folder(file);
    const before = base.nearestModule(dir);
    const after = target.nearestModule(dir);
    const changedOwn = !same(moduleId(base, before), moduleId(target, after));
    if (changedOwn) addKey(keys, ['go-module-scope', dir]);
    if (changedGlobal || changedOwn) origins.set(file, [before, after]);
  }
  if (origins.size === 0 && !changedGlobal) return;
  const candidates = new Set();
  const mapping = (checkout, spec, own) => {
    const mod = goModule.findGoModuleForImport(spec, checkout.modules, own);
    if (!mod) return null;
    const dir = goModule.goModulePackageDir(spec, mod, checkout.root);
    return dir === '.' ? '' : dir;
  };
  for (const checkout of [base, target]) {
    for (const mod of checkout.modules) candidates.add(mod.modulePath);
    for (const dir of new Set(checkout.files.map(folder))) {
      const mod = checkout.nearestModule(dir);
      if (!mod) continue;
      const subdir = path.relative(mod.rootDir, path.join(checkout.root, dir));
      candidates.add(subdir ? `${mod.modulePath}/${subdir}` : mod.modulePath);
    }
  }
  const baseFiles = new Set(base.files);
  const targetFiles = new Set(target.files);
  for (const [file, [before, after]] of origins) {
    for (const [checkout, files] of [[base, baseFiles], [target, targetFiles]]) {
      if (!files.has(file)) continue;
      const tree = parser.parse(readSource(checkout.root, file));
      if (!tree) throw new Error('go-import-census-error');
      try {
        for (const { path: spec } of importsIn(tree.rootNode.namedChildren)) {
          candidates.add(spec);
          if (mapping(base, spec, before) !== mapping(target, spec, after)) addKey(keys, ['go-import-path', spec]);
        }
      } finally {
        tree.delete();
      }
    }
  }
  for (const spec of candidates) {
    if (mapping(base, spec, null) !== mapping(target, spec, null)) addKey(keys, ['go-import-path', spec]);
  }
}

function writePrivate(output, value) {
  const temporary = fs.mkdtempSync(path.join(path.dirname(output), '.e1-go-summary-'));
  const file = path.join(temporary, 'result');
  try {
    fs.writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    fs.renameSync(file, output);
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(temporary);
  }
}

async function main() {
  const required = ['base-root', 'target-root', 'changed-paths', 'output'];
  const options = Object.fromEntries([...required, 'base-go-files', 'target-go-files'].map(name => [name, { type: 'string' }]));
  const { values } = parseArgs({ options: { ...options, help: { type: 'boolean' } } });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (required.some(name => !values[name])) throw new Error('missing-arguments');
  const roots = ['base-root', 'target-root'].map(name => fs.realpathSync(values[name]));
  if (roots.some(root => !fs.statSync(root).isDirectory()) || roots[0] === roots[1]) throw new Error('invalid-checkout-roots');
  const changedPaths = readPathList(values['changed-paths']);
  const indexLists = ['base-go-files', 'target-go-files'].map(name => values[name]);
  if (Boolean(indexLists[0]) !== Boolean(indexLists[1])) throw new Error('missing-index-list');
  const indexedFiles = indexLists.map(file => file ? readPathList(file).filter(relative => relative.endsWith('.go')) : null);

  const { loadGrammarsForLanguages, getParser } = require('../dist/extraction/grammars.js');
  const { extractFromSource } = require('../dist/extraction/tree-sitter.js');
  const goModule = require('../dist/resolution/go-module.js');
  await loadGrammarsForLanguages(['go']);
  const parser = getParser('go');
  if (!parser) throw new Error('go-grammar-unavailable');

  const keys = new Map();
  const files = [];
  const existence = roots.map(() => new Map());
  const errors = [];
  const counts = { changedPaths: changedPaths.length, goFiles: 0, goModFiles: 0, bodyOnlyGoFiles: 0, summaryChangedGoFiles: 0, errors: 0 };
  let scanModules = false;
  for (const file of changedPaths) {
    let valueInputs = [];
    const fileKeys = new Map();
    addKey(fileKeys, ['go-body', file]);
    let status = 'outside-go';
    let bodyOnly = false;
    let side = 'both';
    try {
      const go = file.endsWith('.go');
      const manifest = path.posix.basename(file) === 'go.mod';
      if (go) counts.goFiles++;
      if (manifest) counts.goModFiles++;
      const stats = (relative, index) => {
        const cache = existence[index];
        if (!cache.has(relative)) cache.set(relative, stat(roots[index], relative));
        return cache.get(relative);
      };
      for (let relative = file; relative; relative = folder(relative)) {
        if (Boolean(stats(relative, 0)) !== Boolean(stats(relative, 1))) addKey(fileKeys, ['go-file-exists', relative]);
      }
      const regular = [0, 1].map(index => stats(file, index)?.isFile() ?? false);
      if (go || manifest) {
        if (!regular.some(Boolean)) throw new Error('missing-in-both-checkouts');
        if (manifest || regular[0] !== regular[1]) scanModules = true;
        const read = index => {
          side = index === 0 ? 'base' : 'target';
          return regular[index] ? readSource(roots[index], file) : null;
        };
        const beforeSource = read(0);
        const afterSource = read(1);
        status = beforeSource === null ? 'added' : afterSource === null ? 'deleted' : 'modified';
        if (go) {
          side = 'base';
          const before = beforeSource === null ? null : summarizeGo(parser, extractFromSource, file, beforeSource);
          side = 'target';
          const after = afterSource === null ? null : summarizeGo(parser, extractFromSource, file, afterSource);
          changedGoKeys(file, before?.summary, after?.summary, fileKeys);
          valueInputs = changedValueInputs(file, before?.valueInputs, after?.valueInputs, fileKeys);
          if (!same(before?.summary, after?.summary)) counts.summaryChangedGoFiles++;
          else if (beforeSource !== afterSource) {
            bodyOnly = true;
            counts.bodyOnlyGoFiles++;
          } else {
            status = 'unchanged';
          }
        }
      }
    } catch (error) {
      status = 'error';
      errors.push({ path: file, side, code: failureCode(error) });
    }
    files.push({ path: file, status, bodyOnly, keys: [...fileKeys.values()], valueInputs });
    for (const key of fileKeys.values()) addKey(keys, key);
  }
  if (scanModules) {
    try {
      moduleMappings(parser, goModule, roots, indexedFiles, keys);
    } catch (error) {
      errors.push({ side: 'module-mappings', code: failureCode(error) });
    }
  }
  counts.errors = errors.length;
  const sortedKeys = [...keys.keys()].sort().map(id => keys.get(id));
  const keyCounts = {};
  for (const key of sortedKeys) keyCounts[key[0]] = (keyCounts[key[0]] ?? 0) + 1;
  const complete = errors.length === 0;
  const moduleCensus = scanModules ? (indexedFiles[0] ? 'indexed-files' : 'checkout-files') : 'unchanged-layout';
  writePrivate(path.resolve(values.output), { version: 1, complete, changedPaths, keys: sortedKeys, files, counts, keyCounts, moduleCensus, errors });
  if (!complete) process.exitCode = 1;
}

function failureCode(error) {
  if (typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code)) return error.code;
  if (typeof error.message === 'string' && /^[a-z]+(?:-[a-z]+)+$/.test(error.message)) return error.message;
  return 'summary-error';
}

main().catch(error => {
  console.error(`Go summary failed (${failureCode(error)}). ${usage}`);
  process.exitCode = 2;
});
