import {
  readPropertySchema,
  resolveArchiMateView,
  serializeArchiMate,
  validateArchiMate,
  validateArchiMateModel,
  type ArchiMateModelDiagnostic,
  type ArchiMatePropertySchema,
  type ArchiMateSemanticModel,
  type ArchiMateSharedModelSources,
} from 'archimaid/language';
import { looksLikeDiagram, maxFileBytes } from './diagram-file.ts';

export const DEFAULT_REPOSITORY_URL = 'https://github.com/Archimaid/archimaid-demo';

export interface RepositoryEntry {
  readonly path: string;
  readonly kind: 'file' | 'directory';
}

export type RepositoryFile =
  | { readonly kind: 'diagram'; readonly path: string; readonly source: string; readonly title: string }
  | { readonly kind: 'text'; readonly path: string; readonly source: string };

export interface PublicRepository {
  readonly name: string;
  readonly url: string;
  readonly revision: string;
  /** The root manifest and what it selects as model and view sources; model/ and views/ without a manifest. */
  readonly files: readonly RepositoryEntry[];
  /** Set when archimaid.json cannot be read. The tree falls back to model/ and views/, whose sources then fail. */
  readonly manifestProblem?: string;
  readonly openFile: (path: string, signal?: AbortSignal) => Promise<RepositoryFile>;
}

interface Manifest {
  readonly model: readonly string[];
  readonly views: readonly string[];
  readonly properties?: ArchiMatePropertySchema;
}

interface SharedModel {
  readonly model: ArchiMateSemanticModel;
  readonly sources: ArchiMateSharedModelSources;
  readonly roles: ReadonlyMap<string, 'model' | 'view'>;
}

interface GitEntry extends RepositoryEntry {
  readonly size?: number;
}

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const manifestPath = 'archimaid.json';
const defaultSelection: readonly string[] = ['model', 'views'];
const supportedSource = /\.(?:mmd|mermaid)$/iu;
const binaryExtension =
  /\.(?:png|jpe?g|gif|webp|avif|ico|pdf|zip|gz|tgz|bz2|7z|woff2?|ttf|otf|mp[34]|mov|ogg|wav|exe|dll|wasm)$/iu;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function repositoryAddress(input: string): { owner: string; repo: string; url: string; ref?: string } {
  const invalid = (): never => {
    throw new Error(
      'Enter a public GitHub repository URL, such as ' +
        DEFAULT_REPOSITORY_URL +
        ', optionally followed by /tree/<branch>.',
    );
  };
  // URL parsing normalizes dot segments and backslashes; refuse them rather than changing the requested ref.
  if (input.includes('\\') || /\/(?:(?:\.|%2e){1,2})(?:\/|[?#]|$)/iu.test(input)) return invalid();
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    return invalid();
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'github.com' ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.href.includes('?') ||
    parsed.href.includes('#')
  )
    return invalid();
  const match = /^\/([a-z\d][a-z\d._-]*)\/([a-z\d._-]+)(?:\/tree\/(.+?))?\/?$/iu.exec(parsed.pathname);
  const owner = match?.[1];
  const repo = match?.[2]?.replace(/\.git$/u, '');
  if (!owner || !repo || repo === '.' || repo === '..') return invalid();
  const root = `https://github.com/${owner}/${repo}`;
  if (match?.[3] === undefined) return { owner, repo, url: root };
  let ref: string;
  try {
    ref = decodeURIComponent(match[3]);
  } catch {
    return invalid();
  }
  // The full suffix names one branch/ref. It never implicitly selects a repository subdirectory.
  if (
    ref === '@' ||
    ref.startsWith('-') ||
    ref.endsWith('.') ||
    ref.includes('..') ||
    ref.includes('@{') ||
    /[\u0000-\u0020\u007F~^:?*\[\\]/u.test(ref) ||
    ref.split('/').some((part) => part === '' || part.startsWith('.') || part.endsWith('.lock'))
  )
    return invalid();
  const encodedRef = ref.split('/').map(encodeURIComponent).join('/');
  return { owner, repo, ref, url: `${root}/tree/${encodedRef}` };
}

// Match locally before starting a network request while the repository URL is being typed. Two inputs that name
// the same repository and branch give the same URL, which is also the loaded repository's url.
export function publicRepositoryUrl(input: string): string | undefined {
  try {
    return repositoryAddress(input).url;
  } catch {
    return undefined;
  }
}

// A selected directory takes every file below it except hidden ones and node_modules, as the Node adapter does.
function selects(selection: string, path: string): boolean {
  if (path === selection) return true;
  if (selection && !path.startsWith(selection + '/')) return false;
  const relative = selection ? path.slice(selection.length + 1) : path;
  return !relative.split('/').some((part) => part.startsWith('.') || part === 'node_modules');
}

function listedEntries(entries: ReadonlyMap<string, GitEntry>, selection: readonly string[]): RepositoryEntry[] {
  const listed = new Map<string, RepositoryEntry>();
  for (const { path, kind } of entries.values()) {
    if (kind !== 'file' || (path !== manifestPath && !selection.some((selected) => selects(selected, path)))) continue;
    listed.set(path, { path, kind });
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      const directory = path.slice(0, end);
      listed.set(directory, { path: directory, kind: 'directory' });
    }
  }
  return [...listed.values()].sort((left, right) => compare(left.path, right.path));
}

function validPath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

function parseManifest(source: string): Manifest {
  const fail = (message: string): never => {
    throw new Error('archimaid.json: ' + message);
  };
  let value: unknown;
  try {
    value = JSON.parse(source.replace(/^\uFEFF/u, ''));
  } catch {
    return fail('Cannot parse manifest JSON.');
  }
  if (!isRecord(value)) return fail('The manifest must be a JSON object.');
  if (value.version !== 1) return fail('Manifest version must be 1.');
  for (const key of Object.keys(value)) {
    if (!['version', 'model', 'views', 'properties'].includes(key)) return fail(`Unknown manifest field "${key}".`);
  }
  const paths = (kind: 'model' | 'views'): readonly string[] => {
    const entries = value[kind];
    if (entries === undefined) return [kind];
    if (!Array.isArray(entries)) return fail(`"${kind}" must be an array of relative file or directory paths.`);
    const result: string[] = [];
    for (const entry of entries) {
      if (
        typeof entry !== 'string' ||
        entry.trim() === '' ||
        /^[a-zA-Z]:|^[/\\]/u.test(entry) ||
        entry.includes('\\') ||
        entry.split('/').includes('..') ||
        entry.includes('\0') ||
        /[*?]/u.test(entry)
      ) {
        return fail(`"${kind}" entries must be relative paths without .. or glob patterns.`);
      }
      // Match the Node adapter's treatment of ./, trailing slashes and repeated separators.
      result.push(
        entry
          .split('/')
          .filter((part) => part !== '' && part !== '.')
          .join('/'),
      );
    }
    return [...new Set(result)].sort(compare);
  };
  let properties: ArchiMatePropertySchema | undefined;
  if (value.properties !== undefined) {
    const schema = readPropertySchema(value.properties);
    if (schema.errors.length) return fail(schema.errors.join(' '));
    properties = schema.schema;
  }
  return { model: paths('model'), views: paths('views'), ...(properties && { properties }) };
}

function sourceRoles(
  manifest: Manifest,
  entries: ReadonlyMap<string, GitEntry>,
): ReadonlyMap<string, 'model' | 'view'> {
  const roles = new Map<string, 'model' | 'view'>();
  for (const [kind, paths] of [
    ['model', manifest.model],
    ['view', manifest.views],
  ] as const) {
    for (const selected of paths) {
      const entry = entries.get(selected);
      if (selected !== '' && !entry) throw new Error(`archimaid.json: Source path "${selected}" was not found.`);
      if (entry?.kind === 'file' && !supportedSource.test(selected)) {
        throw new Error(`archimaid.json: "${selected}" must be a directory or a .mmd/.mermaid file.`);
      }
      const files =
        entry?.kind === 'file'
          ? [entry]
          : [...entries.values()].filter((item) => item.kind === 'file' && selects(selected, item.path));
      for (const file of files) {
        if (!supportedSource.test(file.path)) continue;
        const existing = roles.get(file.path);
        if (existing && existing !== kind) throw new Error(`${file.path}: Source is listed as both model and view.`);
        roles.set(file.path, kind);
      }
    }
  }
  if (![...roles.values()].includes('model')) throw new Error('archimaid.json: The manifest selects no model sources.');
  return new Map([...roles].sort(([left], [right]) => compare(left, right)));
}

function modelErrors(diagnostics: readonly ArchiMateModelDiagnostic[]): string {
  return diagnostics
    .filter(({ severity }) => severity === 'error')
    .map(({ file, line, column, message }) => `${file}:${line}:${column}: ${message}`)
    .join('\n');
}

async function readText(response: Response, path: string, signal?: AbortSignal): Promise<string> {
  const tooLarge = (): never => {
    throw new Error(`${path}: Files larger than 1 MB cannot be previewed.`);
  };
  const declaredSize = Number(response.headers.get('content-length'));
  if (declaredSize > maxFileBytes) return tooLarge();
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      while (true) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxFileBytes) {
          await reader.cancel();
          return tooLarge();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  signal?.throwIfAborted();
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${path}: This binary file cannot be previewed. Select a text or Archimaid file.`);
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(source)) {
    throw new Error(`${path}: This binary file cannot be previewed. Select a text or Archimaid file.`);
  }
  return source;
}

/** Read a public repository at one immutable commit. Downloaded files are data, never executed. */
export async function loadPublicRepository(
  input: string,
  options: { readonly signal?: AbortSignal; readonly fetch?: typeof globalThis.fetch } = {},
): Promise<PublicRepository> {
  const address = repositoryAddress(input);
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  const base = `https://api.github.com/repos/${address.owner}/${address.repo}`;
  const get = async (
    url: string,
    signal?: AbortSignal,
    notFoundMessage = 'Repository or file not found. Check the URL and that the repository is public.',
  ): Promise<Response> => {
    signal?.throwIfAborted();
    const response = await request(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      ...(signal && { signal }),
    });
    if (response.ok) return response;
    if (response.status === 404) throw new Error(notFoundMessage);
    if (response.status === 403 || response.status === 429) {
      throw new Error(
        'GitHub could not serve this request. Its public request limit may have been reached; try again later.',
      );
    }
    throw new Error(`GitHub returned HTTP ${response.status}. Try loading the repository again.`);
  };
  const json = async (url: string, notFoundMessage?: string): Promise<unknown> => {
    const response = await get(url, options.signal, notFoundMessage);
    try {
      return await response.json();
    } catch {
      throw new Error('GitHub returned an unreadable response. Try loading the repository again.');
    }
  };
  let ref = address.ref;
  if (ref === undefined) {
    const metadata = await json(base);
    if (!isRecord(metadata) || typeof metadata.default_branch !== 'string' || metadata.default_branch.length === 0) {
      throw new Error('GitHub did not return a default branch. The repository may be empty.');
    }
    ref = metadata.default_branch;
  }
  const commit = await json(
    `${base}/commits/${encodeURIComponent(ref)}`,
    `GitHub branch or revision "${ref}" was not found. Check the branch URL and that the repository is public.`,
  );
  if (
    !isRecord(commit) ||
    typeof commit.sha !== 'string' ||
    !/^[a-f\d]{40}$/iu.test(commit.sha) ||
    !isRecord(commit.commit) ||
    !isRecord(commit.commit.tree) ||
    typeof commit.commit.tree.sha !== 'string' ||
    !/^[a-f\d]{40}$/iu.test(commit.commit.tree.sha)
  ) {
    throw new Error('GitHub did not return a valid repository revision.');
  }
  const revision = commit.sha;
  const tree = await json(`${base}/git/trees/${commit.commit.tree.sha}?recursive=1`);
  if (!isRecord(tree) || !Array.isArray(tree.tree) || typeof tree.truncated !== 'boolean') {
    throw new Error('GitHub returned an invalid file tree. Try loading the repository again.');
  }
  if (tree.truncated)
    throw new Error('This repository is too large for the inspector: GitHub returned an incomplete file tree.');
  const entries = new Map<string, GitEntry>();
  for (const item of tree.tree) {
    if (!isRecord(item) || typeof item.path !== 'string' || !validPath(item.path)) {
      throw new Error('GitHub returned an invalid file path.');
    }
    if (item.type === 'tree') entries.set(item.path, { path: item.path, kind: 'directory' });
    else if (item.type === 'blob' && (item.mode === '100644' || item.mode === '100755')) {
      if (typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0) {
        throw new Error('GitHub returned an invalid file size.');
      }
      entries.set(item.path, { path: item.path, kind: 'file', size: item.size });
    }
    // Symbolic links and submodules are deliberately not followed.
  }
  const texts = new Map<string, string>();
  const fileText = async (path: string, signal?: AbortSignal): Promise<string> => {
    signal?.throwIfAborted();
    const entry = entries.get(path);
    if (entry?.kind !== 'file') throw new Error(`${path}: Select a file from the repository tree.`);
    if ((entry.size ?? 0) > maxFileBytes) throw new Error(`${path}: Files larger than 1 MB cannot be previewed.`);
    if (binaryExtension.test(path))
      throw new Error(`${path}: This binary file cannot be previewed. Select a text or Archimaid file.`);
    const cached = texts.get(path);
    if (cached !== undefined) return cached;
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const response = await get(
      `https://raw.githubusercontent.com/${address.owner}/${address.repo}/${revision}/${encoded}`,
      signal,
    );
    const source = await readText(response, path, signal);
    texts.set(path, source);
    return source;
  };
  let shared: SharedModel | undefined;
  const sharedModel = async (signal?: AbortSignal): Promise<SharedModel> => {
    signal?.throwIfAborted();
    if (shared) return shared;
    if (!entries.has(manifestPath))
      throw new Error('This model or view needs an archimaid.json manifest at the repository root.');
    const manifest = parseManifest(await fileText(manifestPath, signal));
    const roles = sourceRoles(manifest, entries);
    const sources = [];
    for (const [file, kind] of roles) {
      if (kind === 'model') sources.push({ file, source: await fileText(file, signal) });
    }
    const validated = validateArchiMateModel(sources, {
      ...(manifest.properties && { properties: manifest.properties }),
    });
    const errors = modelErrors(validated.diagnostics);
    if (errors || !validated.model || !validated.sources)
      throw new Error(errors || 'The repository model could not be validated.');
    shared = { model: validated.model, sources: validated.sources, roles };
    return shared;
  };
  // The tree lists what the manifest selects. A manifest that cannot be read is reported rather than failing the
  // load, because its text and any standalone diagrams are still worth inspecting.
  let selection = defaultSelection;
  let manifestProblem: string | undefined;
  if (entries.has(manifestPath)) {
    try {
      const manifest = parseManifest(await fileText(manifestPath, options.signal));
      selection = [...manifest.model, ...manifest.views];
    } catch (error: unknown) {
      options.signal?.throwIfAborted();
      manifestProblem = error instanceof Error ? error.message : 'archimaid.json: The manifest could not be read.';
    }
  }
  return {
    name: `${address.owner}/${address.repo}`,
    url: address.url,
    revision,
    files: listedEntries(entries, selection),
    ...(manifestProblem !== undefined && { manifestProblem }),
    async openFile(path, signal) {
      const source = await fileText(path, signal);
      if (!supportedSource.test(path)) return { kind: 'text', path, source };
      if (looksLikeDiagram(source)) {
        const validated = validateArchiMate(source);
        const errors = modelErrors(validated.diagnostics.map((diagnostic) => ({ ...diagnostic, file: path })));
        if (errors || !validated.model) throw new Error(errors || `${path}: The diagram could not be validated.`);
        return { kind: 'diagram', path, source, title: validated.model.title ?? path };
      }
      if (!/^[ \t]*archimate-(?:model|view)-beta\b/mu.test(source)) return { kind: 'text', path, source };
      const canonical = await sharedModel(signal);
      const role = canonical.roles.get(path);
      if (!role) throw new Error(`${path}: This source is not included in archimaid.json.`);
      if (role === 'view') {
        const resolved = resolveArchiMateView(canonical.model, { file: path, source });
        const errors = modelErrors(resolved.diagnostics);
        if (errors || !resolved.model) throw new Error(errors || `${path}: The view could not be resolved.`);
        return {
          kind: 'diagram',
          path,
          source: serializeArchiMate(resolved.model),
          title: resolved.model.title ?? path,
        };
      }
      // A model file previews what it defines: its elements, its relationships and the endpoints they connect.
      const ownRelationships = canonical.model.relationships.filter(
        ({ id }) => canonical.sources.relationships.get(id)?.file === path,
      );
      const ids = new Set(
        [...canonical.sources.elements].filter(([, origin]) => origin.file === path).map(([id]) => id),
      );
      for (const { source: from, target: to } of ownRelationships) ids.add(from).add(to);
      const elements = canonical.model.elements.filter(({ id }) => ids.has(id));
      const shown = new Set(elements.map(({ id }) => id));
      // A relationship whose end is another relationship has no element to attach to in this preview.
      const relationships = ownRelationships.filter(({ source: from, target: to }) => shown.has(from) && shown.has(to));
      const model = { title: path, elements, relationships };
      return { kind: 'diagram', path, source: serializeArchiMate(model), title: path };
    },
  };
}
