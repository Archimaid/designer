import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

let server;
let browser;
let address;
const revision = 'a'.repeat(40);
const treeRevision = 'b'.repeat(40);
const localSource = 'archimate-beta\n element businessActor draft "Local draft"\n';
const editedSource = localSource + ' element businessProcess work "Work in progress"\n';
const files = {
  'archimaid.json': JSON.stringify({ version: 1 }),
  'model/applications.mmd':
    'archimate-model-beta\n element applicationComponent crm "CRM"\n description crm "Owns customer records."\n property crm owner "Customer Platform"\n property crm critical false\n property crm annualCost 0\n property crm note ""\n',
  'model/processes.mmd': 'archimate-model-beta\n element businessProcess onboarding "Onboarding"\n',
  'model/relationships.mmd': 'archimate-model-beta\n relationship serving supports crm -> onboarding\n',
  'views/overview.mmd': 'archimate-view-beta\n title: Customer onboarding\n include crm, onboarding\n',
  'views/dynamic.mmd': 'archimate-view-beta\n include query "type = applicationComponent"\n',
  'README.md': '# Architecture\n<script>window.repositoryScriptRan = true</script>\n',
  'model/notes.txt': 'A slow response must not replace the next selected file.',
  'model/README.md': '# Model notes\n<script>window.repositoryScriptRan = true</script>\n',
  'docs/guide.md': '# Hidden documentation',
  'model-archive/old.mmd': 'archimate-beta\n',
  'views/diagram.png': 'binary',
};

before(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('../../', import.meta.url)),
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'error',
  });
  await server.listen();
  address = `http://127.0.0.1:${server.httpServer.address().port}/`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

async function openDesigner(options = {}) {
  const context = await browser.newContext(options);
  const errors = [];
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript((source) => {
    localStorage.setItem('archimaid.designer.source', source);
    localStorage.setItem('archimaid.designer.title', 'Local architecture draft');
    localStorage.setItem('archimaid.designer.mode', 'code');
  }, localSource);
  const directories = [
    ...new Set(
      Object.keys(files)
        .filter((path) => path.includes('/'))
        .map((path) => path.split('/')[0]),
    ),
  ];
  const tree = [
    ...directories.map((path) => ({ path, type: 'tree', mode: '040000' })),
    ...Object.entries(files).map(([path, text]) => ({
      path,
      type: 'blob',
      mode: '100644',
      size: Buffer.byteLength(text),
    })),
  ];
  const json = (route, data) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
  let apiRequests = 0;
  await page.route('https://api.github.com/**', (route) => {
    apiRequests++;
    const path = new URL(route.request().url()).pathname;
    if (path.includes('/commits/')) return json(route, { sha: revision, commit: { tree: { sha: treeRevision } } });
    if (path.endsWith(`/git/trees/${treeRevision}`)) return json(route, { tree, truncated: false });
    return json(route, { default_branch: 'main' });
  });
  let releaseSlow;
  let slowStarted;
  const slowRequest = new Promise((resolve) => {
    slowStarted = resolve;
  });
  const slowResponse = new Promise((resolve) => {
    releaseSlow = resolve;
  });
  await page.route('https://raw.githubusercontent.com/**', async (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname.split('/').slice(4).join('/'));
    if (path === 'model/notes.txt') {
      slowStarted();
      await slowResponse;
    }
    await route.fulfill({ contentType: 'text/plain; charset=utf-8', body: files[path] ?? '' });
  });
  await page.goto(address);
  await page.locator('#stage [data-archimate-element="draft"]').waitFor();
  return { context, page, errors, slowRequest, releaseSlow, apiRequests: () => apiRequests };
}

async function openInspector(page) {
  await page.locator('#examples-toggle').click();
  await page.locator('#repository-open').click();
  await page.locator('.repository-file[data-path="views/overview.mmd"]').waitFor();
}

async function selectFile(page, path) {
  await page.locator(`.repository-file[data-path="${path}"]`).click();
}

test('renders repository views, shows typed properties, stays read-only and restores the local draft and undo history', async () => {
  const { context, page, errors, slowRequest, releaseSlow, apiRequests } = await openDesigner({
    viewport: { width: 1440, height: 1000 },
  });
  try {
    const editor = page.locator('.cm-content');
    await editor.fill(editedSource);
    await page.locator('#stage [data-archimate-element="work"]').waitFor();
    await openInspector(page);
    assert.equal(await page.locator('#repository-load').count(), 0);
    assert.equal(await page.locator('#repository-verified').isVisible(), true);
    await page.locator('#empty-state').waitFor();
    assert.match(
      await page.locator('#empty-state').innerText(),
      /Select a model or view file from the repository tree\./u,
    );
    assert.equal(await page.locator('#repository-message').isVisible(), false);
    assert.equal(await page.locator('#empty-choose').isVisible(), false);
    assert.equal(await page.locator('#empty-paste').isVisible(), false);

    assert.deepEqual(await page.locator('#repository-tree > .repository-folder > summary').allTextContents(), [
      'model',
      'views',
    ]);
    assert.deepEqual(
      await page
        .locator('#repository-tree > .repository-file')
        .evaluateAll((buttons) => buttons.map((button) => button.dataset.path)),
      ['archimaid.json'],
    );
    assert.equal(await page.locator('.repository-file[data-path="README.md"]').count(), 0);
    assert.equal(await page.locator('.repository-file[data-path="docs/guide.md"]').count(), 0);
    assert.equal(await page.locator('.repository-file[data-path="model-archive/old.mmd"]').count(), 0);

    await selectFile(page, 'views/overview.mmd');
    const crm = page.locator('#stage [data-archimate-element="crm"]');
    await crm.waitFor();
    assert.equal(await page.locator('#empty-state').isVisible(), false);
    assert.equal(await page.locator('#stage [data-archimate-element]').count(), 2);
    assert.equal(await page.locator('#stage path[data-archimate-relationship]').count(), 1);
    await crm.click();
    await page.locator('#properties-section').waitFor();
    const properties = await page
      .locator('#properties-list > div')
      .evaluateAll((rows) =>
        Object.fromEntries(
          rows.map((row) => [row.querySelector('dt').textContent, row.querySelector('dd').textContent]),
        ),
      );
    assert.deepEqual(properties, { annualCost: '0', critical: 'false', note: '""', owner: 'Customer Platform' });
    assert.equal(await page.locator('#field-description').inputValue(), 'Owns customer records.');
    assert.equal(await page.locator('#field-name').getAttribute('readonly'), '');
    assert.equal(await editor.getAttribute('contenteditable'), 'false');
    await page.locator('#mode-design').evaluate((button) => button.click());
    assert.equal(await page.locator('body').evaluate((body) => body.classList.contains('view-mode')), true);
    await page.keyboard.press('Delete');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#stage [data-archimate-element]').count(), 2);
    assert.equal(await page.evaluate(() => localStorage.getItem('archimaid.designer.source')), editedSource);

    await selectFile(page, 'model/applications.mmd');
    await page.waitForFunction(() => document.querySelectorAll('#stage [data-archimate-element]').length === 1);
    await selectFile(page, 'model/relationships.mmd');
    await page.waitForFunction(() => document.querySelectorAll('#stage [data-archimate-element]').length === 2);
    assert.equal(await page.locator('#stage path[data-archimate-relationship]').count(), 1);
    await selectFile(page, 'views/dynamic.mmd');
    await page.waitForFunction(() => document.querySelectorAll('#stage [data-archimate-element]').length === 1);
    await selectFile(page, 'model/notes.txt');
    await slowRequest;
    await selectFile(page, 'model/README.md');
    await page.locator('#repository-source').waitFor();
    releaseSlow();
    assert.equal(await page.locator('#repository-source-name').innerText(), 'model/README.md');
    assert.equal(await page.locator('#repository-source-text').innerText(), files['model/README.md']);
    assert.equal(await page.evaluate(() => window.repositoryScriptRan), undefined);
    assert.equal(await page.locator('#stage svg.diagram').count(), 0);
    await selectFile(page, 'views/diagram.png');
    await page.waitForFunction(() => document.querySelector('#repository-message').textContent.includes('binary'));
    assert.equal(await page.locator('#repository-source').isVisible(), false);
    await page.locator('#repository-url').fill('https://example.com/architecture');
    await page.waitForFunction(() =>
      document.querySelector('#repository-message').textContent.includes('public GitHub repository or branch URL'),
    );
    assert.equal(await page.locator('#repository-verified').isVisible(), false);
    await page.route('https://api.github.com/repos/empty/architecture/git/trees/**', (route) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify({ tree: [], truncated: false }) }),
    );
    await page.locator('#repository-url').fill('https://github.com/empty/architecture');
    await page.waitForFunction(() =>
      document.querySelector('#repository-message').textContent.includes('no archimaid.json'),
    );
    assert.equal(await page.locator('#repository-verified').isVisible(), false);
    await page.locator('#repository-url').fill('https://github.com/example/architecture/tree/feature/preview');
    await page.locator('#repository-verified').waitFor();
    assert.equal(await page.locator('.repository-file[data-path="views/overview.mmd"]').isVisible(), true);
    assert.equal(
      await page.locator('#repository-url').inputValue(),
      'https://github.com/example/architecture/tree/feature/preview',
    );
    const loadedRequests = apiRequests();
    await page.locator('#repository-url').fill('https://github.com/example/architecture/tree/feature/preview/');
    await page.locator('#repository-form').evaluate((form) => form.requestSubmit());
    assert.equal(await page.locator('#repository-verified').isVisible(), true);
    assert.equal(await page.locator('.repository-file[data-path="views/overview.mmd"]').isVisible(), true);
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/plain', 'archimate-beta\n element businessActor pasted "Pasted"\n');
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
    });
    assert.match(await page.locator('#toast-message').innerText(), /Close the Repository Inspector/u);
    assert.equal(await page.locator('#stage [data-archimate-element="pasted"]').count(), 0);
    await page.locator('#repository-close').click();
    await page.locator('#stage [data-archimate-element="work"]').waitFor();
    assert.equal(await page.locator('#title').inputValue(), 'Local architecture draft');
    assert.equal(await page.locator('#empty-title').innerText(), 'Open a diagram');
    assert.equal(await page.locator('body').evaluate((body) => body.classList.contains('code-mode')), true);
    assert.equal(await editor.getAttribute('contenteditable'), 'true');
    await page.locator('#undo').click();
    await page.waitForFunction(() => document.querySelectorAll('#stage [data-archimate-element]').length === 1);
    assert.equal(await page.evaluate(() => localStorage.getItem('archimaid.designer.source')), localSource);
    await openInspector(page);
    assert.equal(await page.locator('#repository-verified').isVisible(), true);
    assert.equal(apiRequests(), loadedRequests, 'the repository loaded earlier is shown again without GitHub requests');
    await page.locator('#repository-close').click();
    await page.locator('#stage [data-archimate-element="draft"]').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    releaseSlow();
    await context.close();
  }
});

test('mobile file selection reveals the canvas and existing element details', async () => {
  const { context, page, errors, releaseSlow } = await openDesigner({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await openInspector(page);
    await page.locator('#repository-files-toggle').click();
    await page.locator('#empty-state').waitFor();
    assert.match(
      await page.locator('#empty-state').innerText(),
      /Select a model or view file from the repository tree\./u,
    );
    await page.locator('#repository-files-toggle').click();
    await selectFile(page, 'views/overview.mmd');
    const crm = page.locator('#stage [data-archimate-element="crm"]');
    await crm.waitFor();
    assert.equal(await page.locator('#repository-panel').isVisible(), false);
    await crm.tap();
    await page.locator('#bar-details').click();
    await page.locator('#properties-section').waitFor();
    assert.match(await page.locator('#properties-list').innerText(), /Customer Platform/u);
    await page.locator('#inspector-close').click();
    await page.locator('#repository-files-toggle').click();
    assert.equal(await page.locator('#repository-panel').isVisible(), true);
    await page.locator('#repository-close').click();
    await page.locator('#stage [data-archimate-element="draft"]').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    releaseSlow();
    await context.close();
  }
});
