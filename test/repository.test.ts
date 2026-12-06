import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateArchiMate } from 'archimaid/language';
import { DEFAULT_REPOSITORY_URL, loadPublicRepository, publicRepositoryUrl } from '../src/repository.ts';

const revision = 'a'.repeat(40);
const treeRevision = 'b'.repeat(40);
const api = 'https://api.github.com/repos/example/architecture';
const raw = `https://raw.githubusercontent.com/example/architecture/${revision}/`;
const repositoryUrl = 'https://github.com/example/architecture';

interface TreeItem {
  path: string;
  type: string;
  mode: string;
  size?: number;
}

function fixture(
  files: Readonly<Record<string, string>>,
  options: { tree?: readonly TreeItem[]; truncated?: boolean } = {},
) {
  const calls: string[] = [];
  const routes = new Map<string, () => Response>();
  const addJson = (url: string, value: unknown): void => {
    routes.set(url, () => Response.json(value));
  };
  addJson(api, { default_branch: 'feature/main' });
  addJson(`${api}/commits/feature%2Fmain`, { sha: revision, commit: { tree: { sha: treeRevision } } });
  const tree: TreeItem[] = [];
  const directories = new Set<string>();
  for (const [path, source] of Object.entries(files)) {
    const parts = path.split('/');
    parts.pop();
    while (parts.length) {
      directories.add(parts.join('/'));
      parts.pop();
    }
    tree.push({ path, type: 'blob', mode: '100644', size: new TextEncoder().encode(source).length });
    routes.set(raw + path.split('/').map(encodeURIComponent).join('/'), () => new Response(source));
  }
  tree.push(...[...directories].map((path) => ({ path, type: 'tree', mode: '040000' })));
  addJson(`${api}/git/trees/${treeRevision}?recursive=1`, {
    tree: options.tree ?? tree,
    truncated: options.truncated ?? false,
  });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    init?.signal?.throwIfAborted();
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    const route = routes.get(url);
    if (!route) throw new Error('Unexpected request: ' + url);
    assert.equal(init?.credentials, 'omit');
    return route();
  };
  return { calls, routes, fetch };
}

const modelFiles = {
  'archimaid.json': JSON.stringify({
    version: 1,
    properties: {
      active: { type: 'boolean', appliesTo: ['applicationComponent'] },
      cost: { type: 'number', appliesTo: ['applicationComponent'] },
    },
  }),
  'model/applications.mmd':
    'archimate-model-beta\n element applicationComponent crm "CRM"\n description crm "Customer records"\n property crm active false\n property crm cost 0\n',
  'model/people.mmd': 'archimate-model-beta\n element businessActor team "Sales"\n',
  'model/relationships.mmd': 'archimate-model-beta\n relationship serving crm_serves_team crm -> team\n',
  'views/customer.mmd': 'archimate-view-beta\n title: Customer landscape\n include crm, team\n',
  'views/dynamic.mmd':
    'archimate-view-beta\n include query "type = applicationComponent and property.active = false"\n',
  'README.md': '# Architecture\n\nRead-only source.',
};

test('loads the default branch once and pins file requests to its immutable commit', async () => {
  const transport = fixture(modelFiles);
  const repository = await loadPublicRepository(repositoryUrl + '.git/', { fetch: transport.fetch });
  assert.equal(repository.name, 'example/architecture');
  assert.equal(repository.url, repositoryUrl);
  assert.equal(repository.revision, revision);
  assert.equal(DEFAULT_REPOSITORY_URL, 'https://github.com/Archimaid/archimaid-demo');
  assert.equal(publicRepositoryUrl(repositoryUrl + '.git/'), repositoryUrl);
  assert.equal(transport.calls.length, 4, 'only the manifest is read before a file is selected');
  assert.equal(transport.calls.at(-1), raw + 'archimaid.json');
  assert.deepEqual(
    repository.files.map(({ path }) => path),
    [
      'archimaid.json',
      'model',
      'model/applications.mmd',
      'model/people.mmd',
      'model/relationships.mmd',
      'views',
      'views/customer.mmd',
      'views/dynamic.mmd',
    ],
  );
  const readme = await repository.openFile('README.md');
  assert.deepEqual(readme, { kind: 'text', path: 'README.md', source: modelFiles['README.md'] });
  assert.equal(transport.calls.at(-1), raw + 'README.md');
  await repository.openFile('README.md');
  assert.equal(transport.calls.filter((url) => url === raw + 'README.md').length, 1);
});

test('rejects invalid public GitHub repository and branch URLs before making a request', async () => {
  const transport = fixture({});
  for (const url of [
    'http://github.com/example/architecture',
    'https://gitlab.com/example/architecture',
    'https://github.com/example/architecture/blob/main/file.mmd',
    'https://github.com/example/architecture/tree',
    'https://github.com/example/architecture/tree/',
    'https://github.com/example/architecture/tree//main',
    'https://github.com/example/architecture/tree/main//feature',
    'https://github.com/example/architecture/tree/%ZZ',
    'https://github.com/example/architecture/tree/bad%20ref',
    'https://github.com/example/architecture/tree/bad%00ref',
    'https://github.com/example/architecture/tree/feature%2F..%2Fmain',
    'https://github.com/example/architecture/tree/%2e%2e',
    'https://github.com/example/architecture/tree/main.lock',
    'https://github.com/example/architecture/tree/.hidden',
    'https://github.com/example/architecture/tree/main?',
    'https://github.com/example/architecture/tree/main#',
    'https://github.com/example/architecture?ref=main',
    'https://github.com/example/architecture#readme',
    'https://token@github.com/example/architecture',
    'https://github.com:444/example/architecture',
    'file:///tmp/model',
    'not a url',
  ]) {
    assert.equal(publicRepositoryUrl(url), undefined);
    await assert.rejects(loadPublicRepository(url, { fetch: transport.fetch }), /public GitHub repository URL/u);
  }
  assert.equal(transport.calls.length, 0);
});

test('resolves cross-file views and retains typed custom properties', async () => {
  const transport = fixture(modelFiles);
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  const file = await repository.openFile('views/customer.mmd');
  assert.equal(file.kind, 'diagram');
  if (file.kind !== 'diagram') return;
  assert.equal(file.title, 'Customer landscape');
  const compiled = validateArchiMate(file.source);
  assert.ok(compiled.model, JSON.stringify(compiled.diagnostics));
  assert.deepEqual(
    compiled.model.elements.map(({ id }) => id),
    ['crm', 'team'],
  );
  assert.equal(compiled.model.relationships[0]?.id, 'crm_serves_team');
  assert.deepEqual(compiled.model.elements[0]?.properties, { active: false, cost: 0 });
  assert.equal(compiled.model.elements[0]?.description, 'Customer records');
  const dynamic = await repository.openFile('views/dynamic.mmd');
  assert.equal(dynamic.kind, 'diagram');
  if (dynamic.kind !== 'diagram') return;
  assert.deepEqual(
    validateArchiMate(dynamic.source).model?.elements.map(({ id }) => id),
    ['crm'],
  );
  for (const path of ['archimaid.json', 'model/applications.mmd', 'model/people.mmd', 'model/relationships.mmd']) {
    assert.equal(transport.calls.filter((url) => url === raw + path).length, 1, 'shared sources should be cached');
  }
});

test('model-file previews draw the relationships they define between their elements and the endpoints', async () => {
  const transport = fixture(modelFiles);
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  const application = await repository.openFile('model/applications.mmd');
  assert.equal(application.kind, 'diagram');
  if (application.kind !== 'diagram') return;
  const model = validateArchiMate(application.source).model;
  assert.deepEqual(
    model?.elements.map(({ id }) => id),
    ['crm'],
  );
  assert.equal(model?.relationships.length, 0);
  assert.deepEqual(model?.elements[0]?.properties, { active: false, cost: 0 });
  const relationships = await repository.openFile('model/relationships.mmd');
  assert.equal(relationships.kind, 'diagram');
  if (relationships.kind !== 'diagram') return;
  const relationshipModel = validateArchiMate(relationships.source).model;
  assert.deepEqual(
    relationshipModel?.elements.map(({ id }) => id),
    ['crm', 'team'],
  );
  assert.deepEqual(
    relationshipModel?.relationships.map(({ id, source, target }) => [id, source, target]),
    [['crm_serves_team', 'crm', 'team']],
  );
});

test('standalone diagrams render without a manifest and report source errors by file and line', async () => {
  const transport = fixture({
    'diagrams/simple.mmd': 'archimate-beta\n title: Standalone\n element businessActor person "Person"\n',
    'diagrams/broken.mmd': 'archimate-beta\n element nonexistent x "Invalid"\n',
  });
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  const file = await repository.openFile('diagrams/simple.mmd');
  assert.equal(file.kind, 'diagram');
  if (file.kind === 'diagram') assert.equal(file.title, 'Standalone');
  assert.equal(
    transport.calls.some((url) => url.endsWith('/archimaid.json')),
    false,
  );
  await assert.rejects(repository.openFile('diagrams/broken.mmd'), /diagrams\/broken.mmd:2:/u);
});

test('manifest validation rejects unsafe paths, unknown fields, missing sources, overlaps and empty models', async () => {
  const cases: readonly [unknown, RegExp][] = [
    [{ version: 2 }, /Manifest version must be 1/u],
    [{ version: 1, model: ['../model'] }, /relative paths/u],
    [{ version: 1, model: ['model/**'] }, /glob patterns/u],
    [{ version: 1, model: 'model' }, /must be an array/u],
    [{ version: 1, ignored: true }, /Unknown manifest field/u],
    [{ version: 1, model: ['missing'], views: [] }, /Source path "missing" was not found/u],
    [{ version: 1, model: ['README.md'], views: [] }, /must be a directory or/u],
    [{ version: 1, model: ['model'], views: ['model'] }, /both model and view/u],
    [{ version: 1, model: [], views: [] }, /no model sources/u],
    [{ version: 1, properties: { owner: { type: 'object' } } }, /type must be string, number or boolean/u],
  ];
  for (const [manifest, message] of cases) {
    const transport = fixture({ ...modelFiles, 'archimaid.json': JSON.stringify(manifest) });
    const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
    await assert.rejects(repository.openFile('views/customer.mmd'), message);
  }
  const brokenJson = fixture({ ...modelFiles, 'archimaid.json': '{ not JSON' });
  const repository = await loadPublicRepository(repositoryUrl, { fetch: brokenJson.fetch });
  await assert.rejects(repository.openFile('model/applications.mmd'), /Cannot parse manifest JSON/u);
});

test('the tree lists the sources a manifest selects, wherever they are', async () => {
  const transport = fixture({
    'archimaid.json': JSON.stringify({ version: 1, model: ['architecture/model'], views: ['architecture/views'] }),
    'architecture/model/people.mmd': 'archimate-model-beta\n element businessActor team "Sales"\n',
    'architecture/model/.draft.mmd': 'archimate-model-beta\n',
    'architecture/views/team.mmd': 'archimate-view-beta\n include team\n',
    'architecture/README.md': '# Not selected',
    'model/stale.mmd': 'archimate-model-beta\n',
  });
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  assert.equal(repository.manifestProblem, undefined);
  assert.deepEqual(
    repository.files.map(({ path }) => path),
    [
      'archimaid.json',
      'architecture',
      'architecture/model',
      'architecture/model/people.mmd',
      'architecture/views',
      'architecture/views/team.mmd',
    ],
  );
  assert.equal((await repository.openFile('architecture/views/team.mmd')).kind, 'diagram');
});

test('an unreadable manifest is reported while the tree falls back to model/ and views/', async () => {
  const transport = fixture({ ...modelFiles, 'archimaid.json': '{ not JSON' });
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  assert.match(repository.manifestProblem ?? '', /^archimaid.json: Cannot parse manifest JSON/u);
  assert.ok(repository.files.some(({ path }) => path === 'views/customer.mmd'));
  await assert.rejects(repository.openFile('views/customer.mmd'), /Cannot parse manifest JSON/u);
  assert.equal((await repository.openFile('archimaid.json')).kind, 'text');
  const aborted = fixture(modelFiles);
  const controller = new AbortController();
  aborted.routes.set(raw + 'archimaid.json', () => {
    controller.abort();
    return new Response('{}');
  });
  await assert.rejects(loadPublicRepository(repositoryUrl, { fetch: aborted.fetch, signal: controller.signal }), {
    name: 'AbortError',
  });
});

test('model and view errors retain their original file locations', async () => {
  const invalidModel = fixture({
    ...modelFiles,
    'model/relationships.mmd': 'archimate-model-beta\n relationship serving broken missing -> team\n',
  });
  const repository = await loadPublicRepository(repositoryUrl, { fetch: invalidModel.fetch });
  await assert.rejects(repository.openFile('views/customer.mmd'), /model\/relationships.mmd:2:/u);
  const invalidView = fixture({ ...modelFiles, 'views/customer.mmd': 'archimate-view-beta\n include missing\n' });
  const other = await loadPublicRepository(repositoryUrl, { fetch: invalidView.fetch });
  await assert.rejects(other.openFile('views/customer.mmd'), /views\/customer.mmd:2:/u);
});

test('source discovery normalizes paths, deduplicates entries and ignores hidden children', async () => {
  const transport = fixture({
    ...modelFiles,
    'archimaid.json': JSON.stringify({ version: 1, model: ['./model/', 'model/applications.mmd'], views: ['views'] }),
    'model/.hidden.mmd': 'invalid',
    'model/node_modules/unwanted.mmd': 'invalid',
  });
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  assert.equal((await repository.openFile('views/customer.mmd')).kind, 'diagram');
  assert.equal(
    transport.calls.some((url) => /hidden|node_modules/u.test(url)),
    false,
  );
});

test('truncated or malformed trees fail instead of silently omitting repository files', async () => {
  const truncated = fixture({}, { truncated: true });
  await assert.rejects(loadPublicRepository(repositoryUrl, { fetch: truncated.fetch }), /incomplete file tree/u);
  const malformed = fixture({}, { tree: [{ path: '../escape', type: 'blob', mode: '100644', size: 2 }] });
  await assert.rejects(loadPublicRepository(repositoryUrl, { fetch: malformed.fetch }), /invalid file path/u);
});

test('symlinks and submodules cannot be opened or followed', async () => {
  const transport = fixture(
    {},
    {
      tree: [
        { path: 'link.mmd', type: 'blob', mode: '120000', size: 10 },
        { path: 'nested', type: 'commit', mode: '160000' },
      ],
    },
  );
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  assert.deepEqual(repository.files, []);
  await assert.rejects(repository.openFile('link.mmd'), /Select a file/u);
  assert.equal(transport.calls.length, 3);
});

test('known binary files, invalid UTF-8 and oversized files are refused', async () => {
  const transport = fixture({
    'image.png': 'fake image',
    'binary.dat': '\0binary',
    'invalid.dat': 'placeholder',
    'large.txt': 'x'.repeat(1_000_001),
    'misreported.txt': 'small',
  });
  transport.routes.set(raw + 'invalid.dat', () => new Response(new Uint8Array([255, 254])));
  transport.routes.set(raw + 'misreported.txt', () => new Response('x'.repeat(1_000_001)));
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  for (const path of ['image.png', 'binary.dat', 'invalid.dat']) {
    await assert.rejects(repository.openFile(path), /binary file cannot be previewed/u);
  }
  await assert.rejects(repository.openFile('large.txt'), /larger than 1 MB/u);
  await assert.rejects(repository.openFile('misreported.txt'), /larger than 1 MB/u);
  assert.equal(transport.calls.includes(raw + 'large.txt'), false);
});

test('HTTP failures are actionable and failed file requests can be retried', async () => {
  for (const [status, message] of [
    [404, /not found/u],
    [403, /public request limit/u],
    [429, /public request limit/u],
    [500, /HTTP 500/u],
  ] as const) {
    const transport = fixture({});
    transport.routes.set(api, () => new Response('', { status }));
    await assert.rejects(loadPublicRepository(repositoryUrl, { fetch: transport.fetch }), message);
  }
  const transport = fixture({ 'README.md': 'Available again' });
  transport.routes.set(raw + 'README.md', () => new Response('', { status: 503 }));
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  await assert.rejects(repository.openFile('README.md'), /HTTP 503/u);
  transport.routes.set(raw + 'README.md', () => new Response('Available again'));
  assert.equal((await repository.openFile('README.md')).source, 'Available again');
});

test('aborted loads and file selections cannot return a cached or newly fetched result', async () => {
  const transport = fixture({ 'README.md': 'Read me' });
  const aborted = AbortSignal.abort();
  await assert.rejects(loadPublicRepository(repositoryUrl, { fetch: transport.fetch, signal: aborted }), {
    name: 'AbortError',
  });
  assert.equal(transport.calls.length, 0);
  const repository = await loadPublicRepository(repositoryUrl, { fetch: transport.fetch });
  await repository.openFile('README.md');
  await assert.rejects(repository.openFile('README.md', aborted), { name: 'AbortError' });
});

test('model sources require a root manifest and selected manifest membership', async () => {
  const missing = fixture({ 'model/a.mmd': 'archimate-model-beta\n element businessActor a "A"\n' });
  const repository = await loadPublicRepository(repositoryUrl, { fetch: missing.fetch });
  await assert.rejects(repository.openFile('model/a.mmd'), /manifest at the repository root/u);
  const excluded = fixture({
    ...modelFiles,
    'extra.mmd': 'archimate-model-beta\n element businessActor extra "Extra"\n',
  });
  const other = await loadPublicRepository(repositoryUrl, { fetch: excluded.fetch });
  await assert.rejects(other.openFile('extra.mmd'), /not included in archimaid.json/u);
});

test('malformed GitHub responses report usable errors', async () => {
  const noBranch = fixture({});
  noBranch.routes.set(api, () => Response.json({ default_branch: null }));
  await assert.rejects(loadPublicRepository(repositoryUrl, { fetch: noBranch.fetch }), /default branch/u);
  const noCommit = fixture({});
  noCommit.routes.set(`${api}/commits/feature%2Fmain`, () => Response.json({ sha: 'not-a-revision' }));
  await assert.rejects(loadPublicRepository(repositoryUrl, { fetch: noCommit.fetch }), /valid repository revision/u);
  const noTree = fixture({});
  noTree.routes.set(`${api}/git/trees/${treeRevision}?recursive=1`, () =>
    Response.json({ tree: null, truncated: false }),
  );
  await assert.rejects(loadPublicRepository(repositoryUrl, { fetch: noTree.fetch }), /invalid file tree/u);
});

test('explicit branch URLs resolve the selected branch and retain the branch in the repository URL', async () => {
  const transport = fixture({ 'README.md': 'Branch content' });
  transport.routes.set(`${api}/commits/selected`, () =>
    Response.json({ sha: revision, commit: { tree: { sha: treeRevision } } }),
  );
  const url = repositoryUrl + '/tree/selected';
  const repository = await loadPublicRepository(url, { fetch: transport.fetch });
  assert.equal(repository.url, url);
  assert.equal(repository.revision, revision);
  assert.equal(transport.calls.includes(api), false, 'explicit branches do not need default-branch discovery');
  assert.equal(transport.calls[0], `${api}/commits/selected`);
  assert.equal((await repository.openFile('README.md')).source, 'Branch content');
  assert.equal(transport.calls.at(-1), raw + 'README.md');
});

test('the entire branch URL suffix is a ref, including slash-separated and encoded branch names', async () => {
  for (const suffix of ['feature/main', 'feature%2Fmain', 'feature%2fmain/']) {
    const transport = fixture(modelFiles);
    const repository = await loadPublicRepository(repositoryUrl + '/tree/' + suffix, { fetch: transport.fetch });
    assert.equal(repository.url, repositoryUrl + '/tree/feature/main');
    assert.equal(transport.calls[0], `${api}/commits/feature%2Fmain`);
    assert.equal((await repository.openFile('views/customer.mmd')).kind, 'diagram');
  }
  const transport = fixture({});
  transport.routes.set(`${api}/commits/main%2Fmodel`, () =>
    Response.json({ sha: revision, commit: { tree: { sha: treeRevision } } }),
  );
  const repository = await loadPublicRepository(repositoryUrl + '/tree/main/model', { fetch: transport.fetch });
  assert.equal(repository.url, repositoryUrl + '/tree/main/model');
  assert.equal(transport.calls[0], `${api}/commits/main%2Fmodel`, 'no subtree should be inferred');
});

test('an unavailable explicit branch reports which branch or revision was requested', async () => {
  const transport = fixture({});
  transport.routes.set(`${api}/commits/unavailable`, () => new Response('', { status: 404 }));
  await assert.rejects(
    loadPublicRepository(repositoryUrl + '/tree/unavailable', { fetch: transport.fetch }),
    /branch or revision "unavailable" was not found/u,
  );
});
