// What the kept engines put on the wire, read from their source:
// - sends: object literals with a literal `type` (socket, data channel,
//   service worker and worker messages), with their keys;
// - handles: the `type` values they compare against or switch on;
// - constants: strings passed to TextEncoder().encode (HKDF info strings);
// - storage: localStorage/sessionStorage keys and IndexedDB names.
// Section sessions may add to these; removing or renaming breaks old pages,
// the Android app, or data people already have.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'espree';

export const ENGINE_FILES = [
  'chat-ws.js',
  'chat-e2e.js',
  'chat-secret.js',
  'chat-calls.js',
  'chat-key-backup.js',
  'chat-notify.js',
  'chat-dock.js',
  'core/ws.js',
  'core/chat-crypto.js',
  'pages/chat.js',
  'pages/p2p-page.js',
  'pages/meet.js',
  'pages/meet-join.js',
  'pwa.js',
  'sw.js',
  'transfer-background.js',
  'transfer-manager.js',
  'download-manager.js',
  'file-transfer-http.js',
  'runtime-config.js',
  'folder-size-scan.js',
  'transfer-engine/scheduler.js',
  'transfer-engine/worker-lib.js',
  'collab/blocks/sync-client.js',
  'collab/blocks/local-db.js',
  'onedrive-fe/auth.js',
  'onedrive-fe/graph.js',
  'onedrive-fe/index.js',
  'onedrive-fe/settings.js',
  'onedrive-fe/sign-in.js',
  'onedrive-fe/tokens.js',
];

const WIRE_TYPE = /^[a-z][a-z0-9]*(?:[_.:-][a-z0-9]+)*$/;
// `type` values of DOM and Web API option objects, not messages.
const NOT_WIRE = new Set([
  'basic', 'button', 'checkbox', 'classic', 'color', 'cors', 'date', 'email', 'file', 'hidden', 'image',
  'module', 'number', 'opaque', 'password', 'radio', 'range', 'reset', 'search', 'submit', 'tel', 'text',
  'time', 'url', 'window', 'all', 'worker', 'sharedworker',
]);
const STORAGE_CALLS = new Set(['getItem', 'setItem', 'removeItem']);

function parseSource(source) {
  const options = { ecmaVersion: 'latest', range: false, loc: false };
  try {
    return parse(source, { ...options, sourceType: 'module' });
  } catch {
    return parse(source, { ...options, sourceType: 'script' });
  }
}

function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit));
    else if (value && typeof value.type === 'string') walk(value, visit);
  }
}

// String constants of the file being read (`const DB_NAME = 'aird-chat-e2e'`).
let constants = new Map();

function text(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral') return node.quasis.map((quasi) => quasi.value.cooked).join('*');
  if (node?.type === 'Identifier') return constants.get(node.name) ?? null;
  return null;
}

function stringConstants(ast) {
  const found = new Map();
  walk(ast, (node) => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    for (const one of node.declarations) {
      const value = one.id.type === 'Identifier' && one.init?.type !== 'Identifier' ? text(one.init) : null;
      if (value !== null) found.set(one.id.name, value);
    }
  });
  return found;
}

function propName(prop) {
  if (prop.type === 'SpreadElement') return '...';
  if (prop.computed) return '[computed]';
  return prop.key.type === 'Identifier' ? prop.key.name : String(prop.key.value);
}

function isTypeRef(node) {
  if (!node) return false;
  if (node.type === 'ChainExpression') return isTypeRef(node.expression);
  if (node.type === 'MemberExpression') {
    return node.computed ? node.property.value === 'type' : node.property.name === 'type';
  }
  return node.type === 'Identifier' && (node.name === 'type' || /[a-z]Type$/.test(node.name));
}

function calleeName(node) {
  const callee = node.callee?.type === 'ChainExpression' ? node.callee.expression : node.callee;
  if (callee?.type === 'MemberExpression' && !callee.computed) return { name: callee.property.name, object: callee.object };
  return { name: callee?.type === 'Identifier' ? callee.name : '', object: null };
}

function objectName(node) {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed) return node.property.name;
  if (node.type === 'ChainExpression') return objectName(node.expression);
  return '';
}

function onObject(node, sends) {
  const typeProp = node.properties.find((prop) => prop.type === 'Property' && !prop.computed && propName(prop) === 'type');
  const value = typeProp && text(typeProp.value);
  if (!value || !WIRE_TYPE.test(value) || NOT_WIRE.has(value)) return;
  const keys = sends.get(value) ?? new Set();
  node.properties.forEach((prop) => keys.add(propName(prop)));
  sends.set(value, keys);
}

function onCall(node, found) {
  const { name, object } = calleeName(node);
  const first = text(node.arguments[0]);
  if (name === 'encode' && first !== null) found.constants.add(first);
  if (STORAGE_CALLS.has(name) && first !== null && /storage$/i.test(objectName(object))) found.storage.add(first);
  if (name === 'open' && first !== null && objectName(object) === 'indexedDB') found.storage.add(`indexedDB:${first}`);
  if (name === 'includes' && object?.type === 'ArrayExpression' && isTypeRef(node.arguments[0])) {
    object.elements.map(text).filter(Boolean).forEach((value) => found.handles.add(value));
  }
}

export function inventoryOf(source) {
  const found = { sends: new Map(), handles: new Set(), constants: new Set(), storage: new Set() };
  const ast = parseSource(source);
  constants = new Map();
  constants = stringConstants(ast);
  walk(ast, (node) => {
    if (node.type === 'ObjectExpression') onObject(node, found.sends);
    else if (node.type === 'CallExpression') onCall(node, found);
    else if (node.type === 'BinaryExpression' && ['===', '==', '!==', '!='].includes(node.operator)) {
      const value = isTypeRef(node.left) ? text(node.right) : isTypeRef(node.right) ? text(node.left) : null;
      if (value) found.handles.add(value);
    } else if (node.type === 'SwitchStatement' && isTypeRef(node.discriminant)) {
      node.cases.map((one) => text(one.test)).filter(Boolean).forEach((value) => found.handles.add(value));
    }
  });
  const sorted = (set) => [...set].sort();
  return {
    sends: Object.fromEntries([...found.sends.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([type, keys]) => [type, sorted(keys)])),
    handles: sorted(found.handles),
    constants: sorted(found.constants),
    storage: sorted(found.storage),
  };
}

export function inventory(root) {
  return Object.fromEntries(ENGINE_FILES.map((file) => [file, inventoryOf(readFileSync(path.join(root, file), 'utf8'))]));
}

/** What *recorded* has that *current* lost: missing frames, keys, handled types, constants, storage names. */
export function lost(recorded, current) {
  const gone = [];
  for (const [file, before] of Object.entries(recorded)) {
    const now = current[file];
    if (!now) {
      gone.push(`${file}: file is gone`);
      continue;
    }
    for (const [type, keys] of Object.entries(before.sends)) {
      if (!now.sends[type]) gone.push(`${file}: no longer sends ${type}`);
      else keys.filter((key) => !now.sends[type].includes(key)).forEach((key) => gone.push(`${file}: ${type} lost "${key}"`));
    }
    for (const field of ['handles', 'constants', 'storage']) {
      before[field].filter((value) => !now[field].includes(value)).forEach((value) => gone.push(`${file}: ${field} lost "${value}"`));
    }
  }
  return gone;
}
