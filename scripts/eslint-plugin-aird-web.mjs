// Local ESLint rule for the new web app (web/src): who may import whom.
//
//   apps/<id>    its own folder, kit, contracts, lib, '@engine', '@actions',
//                '@query', '@shell' and the shell's parts ('@shell/parts/<name>',
//                imported on their own like kit parts), and its own guest
//                page's modules (public/<id>/**, not the page's main). Never
//                another section, engine or shell internals, or the kept
//                engines in aird/static/js.
//   apps/<id>/source.ts and apps/<id>/source/**  (data sources, run in the
//                engine worker) only '@engine/source', contracts, lib (not
//                lib/legacy) and the section's own source files; no Preact.
//   apps/<id>/workers/**  (section workers and the jobs they run, which the
//                page may also run) only contracts, lib (not lib/legacy) and
//                the section's own workers/ files; no Preact.
//   public/<id>  its own folder, kit, contracts, lib, '@engine/guest' (not
//                '@engine': guest pages start no engine). Never its section:
//                that would pull the section into the guest bundle.
//   kit          kit, contracts, lib.
//   engine       engine, contracts, lib; only the generated source registry
//                imports apps/<id>/source.
//   '@engine/testing'  tests only.
//   lib          lib, contracts; only lib/legacy may import '@legacy/*'.
//   contracts    contracts only.
//   actions, query  themselves, kit, contracts, lib, '@engine'.
//   shell        anything except section internals; only the generated
//                registry imports apps/<id>/manifest.
//
// See web/README.md for the reasons.
import path from 'node:path';

const ALIASES = [
  [/^@contracts\/(.*)$/, 'contracts/$1'],
  [/^@kit\/(.*)$/, 'kit/$1'],
  [/^@engine$/, 'engine/index'],
  [/^@engine\/(.*)$/, 'engine/$1'],
  [/^@actions$/, 'actions/index'],
  [/^@query$/, 'query/index'],
  [/^@shell$/, 'shell/api'],
  [/^@shell\/(.*)$/, 'shell/$1'],
  [/^@lib\/(.*)$/, 'lib/$1'],
  [/^@apps\/(.*)$/, 'apps/$1'],
  [/^@legacy\/(.*)$/, '@legacy/$1'],
];

/** Path of a file relative to web/src, in posix form, or null. */
function srcRelative(filename) {
  const posix = filename.split(path.sep).join('/');
  const at = posix.lastIndexOf('/web/src/');
  return at < 0 ? null : posix.slice(at + '/web/src/'.length);
}

/** Where an import points, relative to web/src ('@legacy/...' for kept engines, null for npm). */
function resolveTarget(fromRel, spec) {
  if (spec.startsWith('.')) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
    return joined.startsWith('../') ? '@outside/' + joined : joined;
  }
  for (const [re, to] of ALIASES) {
    if (re.test(spec)) return spec.replace(re, to);
  }
  return null;
}

const PUBLIC_ENTRY = new Set(['engine/index', 'actions/index', 'query/index', 'shell/api']);
/** Shell parts sections import on their own, so only those that use one load it. */
const SHELL_PART = /^shell\/parts\/[^/]+$/;

function stripExt(p) {
  return p.replace(/\.(tsx?|jsx?|json|css)$/, '');
}

/** A section's data source module (path without extension). */
const isSourceModule = (p) => /^apps\/[^/]+\/source(\/|$)/.test(p);
/** A section worker or a module it runs (path without extension). */
const isWorkerModule = (p) => /^apps\/[^/]+\/workers\//.test(p);
const isTest = (p) => /\.test\.tsx?$/.test(p);

function checkSource(fromRel, t) {
  const [, sub] = fromRel.split('/');
  const [tArea, tSub] = t.split('/');
  if (tArea === 'apps' && tSub === sub && isSourceModule(t)) return null;
  if (t === 'engine/source' || tArea === 'contracts') return null;
  if (tArea === 'lib' && !t.startsWith('lib/legacy/')) return null;
  return "Data sources run in the engine worker: import only '@engine/source', contracts, lib and the section's own source files.";
}

function checkWorker(fromRel, t) {
  const [, sub] = fromRel.split('/');
  const [tArea, tSub] = t.split('/');
  if (tArea === 'apps' && tSub === sub && isWorkerModule(t)) return null;
  if (tArea === 'contracts') return null;
  if (tArea === 'lib' && !t.startsWith('lib/legacy/')) return null;
  return "Section workers run off the page: import only contracts, lib and the section's own workers/ files.";
}

/** Guest pages (public/<id>) start no engine, shell or actions. */
function checkGuest(t, tArea) {
  if (t === 'engine/guest') return null;
  if (t === 'engine/index') return "Guest pages import '@engine/guest' (createHttp, readXsrfCookie, EngineError): '@engine' brings the whole engine.";
  return `Guest pages may import only their own folder, kit, contracts, lib and '@engine/guest', not ${tArea}.`;
}

function check(fromRel, target) {
  const [area, sub] = fromRel.split('/');
  const t = stripExt(target);
  const [tArea, tSub] = t.split('/');
  const same = tArea === area;
  if (t.startsWith('@outside/')) return 'Imports must stay inside web/src (use the @legacy alias from lib/legacy for kept engines).';
  if (tArea === '@legacy' && !fromRel.startsWith('lib/legacy/')) {
    return 'Kept engines in aird/static/js are used only through typed wrappers in lib/legacy.';
  }
  if (/^engine\/testing(\/|$)/.test(t) && !fromRel.startsWith('engine/testing/')) {
    if (!isTest(fromRel)) return "Only tests import '@engine/testing'.";
    // Any test may use the testing entry (FakeJmap, startTestEngine); its insides stay private.
    if (t === 'engine/testing' || t === 'engine/testing/index') return null;
    return "Import '@engine/testing', not its files.";
  }
  if (isSourceModule(stripExt(fromRel))) return checkSource(fromRel, t);
  if (isWorkerModule(stripExt(fromRel))) return checkWorker(fromRel, t);
  switch (area) {
    case 'apps':
    case 'public': {
      if (same && tSub === sub) return null;
      // A section may run its own guest page's code (P2P runs on both): guest
      // modules import only kit, contracts, lib and '@engine/guest', so they
      // are safe in a section. Not the page's entry, which mounts the page.
      if (area === 'apps' && tArea === 'public' && tSub === sub) {
        return t === `public/${sub}/main` ? `public/${sub}/main mounts the guest page; import the module it uses instead.` : null;
      }
      if (area === 'public' && tArea === 'apps' && tSub === sub) {
        return 'Guest pages do not import their section: it would come into the guest bundle. Put what both use in the guest folder.';
      }
      if (tArea === 'apps' || tArea === 'public') return 'Sections do not import each other. Share through contracts, actions or search providers.';
      if (['kit', 'contracts', 'lib'].includes(tArea)) return null;
      if (area === 'public') return checkGuest(t, tArea);
      if (PUBLIC_ENTRY.has(t) || SHELL_PART.test(t)) return null;
      return `Use the public entry ('@engine', '@actions', '@query', '@shell', '@shell/parts/*') instead of ${tArea} internals.`;
    }
    case 'kit':
      return ['kit', 'contracts', 'lib'].includes(tArea) ? null : 'The kit may import only kit, contracts and lib.';
    case 'engine':
      if (fromRel === 'engine/sources.generated.ts' && /^apps\/[^/]+\/source$/.test(t)) return null;
      return ['engine', 'contracts', 'lib'].includes(tArea) ? null : 'The engine may import only engine, contracts and lib.';
    case 'lib':
      return ['lib', 'contracts', '@legacy'].includes(tArea) ? null : 'lib may import only lib and contracts.';
    case 'contracts':
      return tArea === 'contracts' ? null : 'Contracts may import only contracts.';
    case 'actions':
    case 'query':
      if (same || ['kit', 'contracts', 'lib'].includes(tArea) || t === 'engine/index') return null;
      return `${area} may import only itself, kit, contracts, lib and '@engine'.`;
    case 'shell':
      if (tArea === 'apps' || tArea === 'public') {
        return fromRel === 'shell/sections.generated.ts' && /^apps\/[^/]+\/manifest$/.test(t)
          ? null
          : 'Only the generated section registry imports sections.';
      }
      return null;
    default:
      return null;
  }
}

const boundaries = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep web/src areas and sections behind their public entries.' },
    schema: [],
  },
  create(context) {
    const fromRel = srcRelative(context.filename ?? context.getFilename());
    if (!fromRel) return {};
    const inSource = isSourceModule(stripExt(fromRel));
    const inWorker = isWorkerModule(stripExt(fromRel));
    const visit = (node, source) => {
      if (!source || source.type !== 'Literal' || typeof source.value !== 'string') return;
      if ((inSource || inWorker) && /^(preact|@preact\/)/.test(source.value)) {
        const where = inSource ? 'Data sources run in the engine worker' : 'Section workers run off the page';
        context.report({ node: source, message: `${where}: no Preact or signals.` });
        return;
      }
      const target = resolveTarget(fromRel, source.value);
      if (!target) return;
      const problem = check(fromRel, target);
      if (problem) context.report({ node: source, message: problem });
    };
    return {
      ImportDeclaration: (node) => visit(node, node.source),
      ExportAllDeclaration: (node) => visit(node, node.source),
      ExportNamedDeclaration: (node) => visit(node, node.source),
      ImportExpression: (node) => visit(node, node.source),
    };
  },
};

export default { meta: { name: 'aird-web' }, rules: { boundaries } };
