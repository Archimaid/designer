import { byId } from './dom.ts';
import { DEFAULT_REPOSITORY_URL } from './repository.ts';

export interface RepositoryPanelCallbacks {
  readonly onOpen: () => void;
  readonly onLoad: (url: string) => void;
  readonly onSelect: (path: string) => void;
  readonly onClose: () => void;
}

interface RepositoryListing {
  readonly url?: string;
  readonly name: string;
  readonly revision: string;
  readonly files: readonly { readonly path: string; readonly kind: 'file' | 'directory' }[];
}

export interface RepositoryPanel {
  readonly show: () => void;
  readonly hide: () => void;
  readonly setEmpty: (visible: boolean) => void;
  readonly setLoading: (loading: boolean) => void;
  readonly setRepository: (repository: RepositoryListing) => void;
  readonly select: (path: string) => void;
  readonly setMessage: (message: string, error?: boolean) => void;
  readonly showSource: (path: string, source: string) => void;
  readonly hideSource: () => void;
}

interface Directory {
  readonly path: string;
  readonly directories: Map<string, Directory>;
  readonly files: Map<string, string>;
}

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const directory = (path: string): Directory => ({ path, directories: new Map(), files: new Map() });

// The repository owns the data and the canvas owns the drawing. This panel only presents file names and
// text and reports choices, so no repository content is ever interpreted as markup or executable code.
export function createRepositoryPanel(callbacks: RepositoryPanelCallbacks): RepositoryPanel {
  const openButton = byId<HTMLButtonElement>('repository-open');
  const panel = byId('repository-panel');
  const closeButton = byId<HTMLButtonElement>('repository-close');
  const form = byId<HTMLFormElement>('repository-form');
  const url = byId<HTMLInputElement>('repository-url');
  url.value = DEFAULT_REPOSITORY_URL;
  const verified = byId('repository-verified');
  const message = byId('repository-message');
  const emptyTitle = byId('empty-title');
  const emptyDescription = byId('empty-description');
  const originalEmptyTitle = emptyTitle.textContent;
  const originalEmptyDescription = [...emptyDescription.childNodes];
  const location = byId('repository-location');
  const name = byId('repository-name');
  const revision = byId('repository-revision');
  const tree = byId('repository-tree');
  const toggle = byId<HTMLButtonElement>('repository-files-toggle');
  const source = byId('repository-source');
  const sourceName = byId('repository-source-name');
  const sourceText = byId('repository-source-text');
  const phone = matchMedia('(max-width: 760px)');
  const files = new Map<string, HTMLButtonElement>();
  let selected: HTMLButtonElement | undefined;

  const collapseFiles = (collapsed: boolean): void => {
    document.body.classList.toggle('repository-files-collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
  };

  openButton.addEventListener('click', callbacks.onOpen);
  closeButton.addEventListener('click', callbacks.onClose);
  toggle.addEventListener('click', () => {
    collapseFiles(toggle.getAttribute('aria-expanded') === 'true');
  });
  url.addEventListener('input', () => {
    verified.hidden = true;
    callbacks.onLoad(url.value.trim());
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (form.reportValidity()) callbacks.onLoad(url.value.trim());
  });

  const select = (path: string): void => {
    selected?.removeAttribute('aria-current');
    selected = files.get(path);
    selected?.setAttribute('aria-current', 'page');
    // A linked selection can be inside a closed folder; reveal its ancestry without changing other folders.
    let ancestor = selected?.parentElement;
    while (ancestor && ancestor !== tree) {
      if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
      ancestor = ancestor.parentElement;
    }
    if (phone.matches) {
      collapseFiles(true);
      toggle.focus({ preventScroll: true });
    }
  };

  const renderDirectory = (branch: Directory, target: HTMLElement): void => {
    for (const [label, child] of [...branch.directories].sort(([left], [right]) => compare(left, right))) {
      const folder = document.createElement('details');
      folder.className = 'repository-folder';
      // The first level opens by default so the model and views are one click away.
      folder.open = branch.path === '';
      const heading = document.createElement('summary');
      heading.title = child.path;
      const text = document.createElement('span');
      text.textContent = label;
      heading.append(fileIcon('folder'), text);
      const children = document.createElement('div');
      children.className = 'repository-folder-children';
      renderDirectory(child, children);
      folder.append(heading, children);
      target.append(folder);
    }
    for (const [label, path] of [...branch.files].sort(([left], [right]) => compare(left, right))) {
      const file = document.createElement('button');
      file.type = 'button';
      file.className = 'repository-file';
      file.title = path;
      file.dataset.path = path;
      const text = document.createElement('span');
      text.textContent = label;
      file.append(fileIcon('file'), text);
      file.addEventListener('click', () => {
        select(path);
        callbacks.onSelect(path);
      });
      files.set(path, file);
      target.append(file);
    }
  };

  return {
    show() {
      document.body.classList.add('repository-mode');
      emptyTitle.textContent = 'Select a file';
      emptyDescription.textContent = 'Select a file from the model or views folder.';
      panel.hidden = false;
      toggle.hidden = false;
      collapseFiles(false);
      url.focus({ preventScroll: true });
    },
    hide() {
      document.body.classList.remove('repository-mode', 'repository-files-collapsed', 'repository-empty');
      emptyTitle.textContent = originalEmptyTitle;
      emptyDescription.replaceChildren(...originalEmptyDescription);
      panel.hidden = true;
      toggle.hidden = true;
      source.hidden = true;
      byId<HTMLButtonElement>('examples-toggle').focus({ preventScroll: true });
    },
    setEmpty(visible) {
      document.body.classList.toggle('repository-empty', visible);
    },
    setLoading(loading) {
      panel.setAttribute('aria-busy', String(loading));
    },
    setRepository(repository) {
      if (repository.name && repository.url) url.value = repository.url;
      verified.hidden = !repository.name || !repository.files.some((file) => file.kind === 'file');
      name.textContent = repository.name;
      revision.textContent = repository.revision.slice(0, 7);
      revision.title = repository.revision;
      location.hidden = repository.name === '';
      files.clear();
      selected = undefined;
      const root = directory('');
      for (const entry of repository.files) {
        const visible =
          (entry.kind === 'file' && entry.path === 'archimaid.json') ||
          (entry.kind === 'directory' && (entry.path === 'model' || entry.path === 'views')) ||
          entry.path.startsWith('model/') ||
          entry.path.startsWith('views/');
        if (!visible) continue;
        const parts = entry.path.split('/');
        const label = parts.pop();
        if (!label) continue;
        let parent = root;
        for (const part of parts) {
          let child = parent.directories.get(part);
          if (!child) {
            child = directory(parent.path ? `${parent.path}/${part}` : part);
            parent.directories.set(part, child);
          }
          parent = child;
        }
        if (entry.kind === 'directory') {
          if (!parent.directories.has(label)) parent.directories.set(label, directory(entry.path));
        } else {
          parent.files.set(label, entry.path);
        }
      }
      const listing = document.createDocumentFragment();
      const container = document.createElement('div');
      renderDirectory(root, container);
      listing.append(...container.childNodes);
      tree.replaceChildren(listing);
    },
    select,
    setMessage(text, error = false) {
      message.hidden = text.trim() === '';
      message.textContent = text;
      message.classList.toggle('is-error', error);
      message.setAttribute('role', error ? 'alert' : 'status');
    },
    showSource(path, text) {
      sourceName.textContent = path;
      sourceText.textContent = text;
      sourceText.scrollTo({ top: 0, left: 0 });
      source.hidden = false;
    },
    hideSource() {
      source.hidden = true;
    },
  };
}

function fileIcon(kind: 'file' | 'folder'): SVGSVGElement {
  const namespace = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(namespace, 'svg');
  icon.setAttribute('class', 'icon');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute(
    'd',
    kind === 'folder' ? 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3z' : 'M14 3H5v18h14V8z M14 3v5h5',
  );
  icon.append(path);
  return icon;
}
