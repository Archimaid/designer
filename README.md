# Archimaid Designer

Draw ArchiMate® 3.2 diagrams by dragging elements onto a canvas, and watch [Archimaid](https://archimaid.org) write the plain text, or open a `.mmd` file and look at it. Runs at [try.archimaid.org](https://try.archimaid.org), which replaces the playground; design.archimaid.org redirects there.

The text is the only document state. Every gesture is a small edit to the `archimate-beta` source, so the text panel, undo, share links and the renderer always agree, and the result works anywhere Archimaid does.

## What you can do

The bottom bar switches between three modes. View only looks: the canvas pans and zooms, nothing on it can change, and clicking an element or relationship shows its details read-only. Design builds on the canvas. Code shows the text beside the canvas. A share link opens in View; `?mode=view`, `?mode=design` or `?mode=code` in the address picks a mode.

- Open a diagram from New, open or example (the arrow beside the name), drop a `.mmd` file anywhere on the page, or paste its text with ⌘V outside the text fields. An empty diagram in View mode offers the same choices.
- Drag an element type from the palette onto the canvas and type its name. The ID follows the name until you change it yourself.
- Drag elements to move them. In custom layout this writes `id at x y` in the `positions` block; in auto layout the first move pins every element where it is and switches to custom layout.
- Drag the edges or corners of a selected element to resize it, which writes `size WxH`; the round handles in the middle of each edge start a relationship instead. An element never shrinks below the size its name needs.
- Move elements anywhere: placing one above or left of the others shifts every position to make room.
- Select an element to edit its name and description. Leaving a field or the element saves to the text.
- Drag from a selection handle to another element and pick the relationship type, with one key per type.
- Click a relationship to select it. Drag either end onto another element to reconnect it, or onto a side of its own element to pin that side (`from` and `to` in the `positions` block). Change its type, add a label, or delete it.
- Delete with the Delete key, rename with Enter or a double-click, undo with ⌘Z.
- Open the text panel to read or edit the source. Lines the canvas just wrote are highlighted.
- Elements without a position wait in the Unplaced tray until you drag them in.
- Export SVG, PNG or `.mmd`, or share a link.

On a phone the canvas fills the screen with a Canvas | Text switch at the top. View mode swaps both for an Edit diagram button. Tap Add element and then a type to place it in the middle of the view. Tap an element to select it, which opens a short action bar; Details opens its name and description in a full-width sheet. One finger pans, two fingers zoom, and a selected element can be dragged, resized or connected from its larger handles.

Nesting new elements inside containers and moving elements between containers are not built yet; edit the text for those. Long-form relationships keep their type; change it in the text.

## Repository Inspector

Open **Repository Inspector** from the arrow beside the diagram name. Paste a public GitHub repository URL, or use the prefilled [demo repository](https://github.com/Archimaid/archimaid-demo), then select a file from the tree. The tree shows the root `archimaid.json` and the model and view paths it selects, or `model/` and `views/` when it selects none or there is no manifest; a manifest that cannot be read is reported above the tree. Matching URLs load automatically after a short pause; a checkmark confirms that the public repository loaded and contains files. Closing and reopening the inspector shows the same repository again without asking GitHub, which allows 60 requests an hour without a login.

View files render against their shared repository model. Model files preview the elements and relationships they define, with the elements their relationships connect. Standalone diagrams render directly, and other supported text files open as read-only source. Select an element on the canvas to read its custom properties in the existing details panel.

Repository-root URLs load the default branch; GitHub `/tree/<branch>` URLs load that branch instead. The full suffix after `/tree/` names the branch, including any slashes; subfolder URLs are not supported. All files are pinned to the same commit. It is read-only: closing it restores your local diagram and undo history, and a diagram pasted or dropped while it is open is refused rather than replacing yours. GitHub login is not required. Private repositories and repository editing are outside this first version. GitHub API limits, oversized files and invalid sources are reported in the panel.

## Development

The designer needs `layout custom`, which archimaid has since 0.2.0, and installs `archimaid` from npm.

```sh
npm install
npm run dev
npm test
npm run build
npm run og
```

Browser regression checks run with `node --test test/browser/*.test.mjs` and require Playwright’s Chromium (`npx playwright install chromium`). They start their own local server and use fixed GitHub responses.

`npm run og` renders `public/og.png`, the social preview, from the built designer with Playwright; run it after changing the starter diagram or the look, and commit the image. It needs Playwright's Chromium (`npx playwright install chromium`).

## Deploy to Cloudflare

The designer deploys as a Cloudflare Worker that serves static files, like the playground. `wrangler.jsonc` points Wrangler at `dist`. Connect the repository to a Worker named `designer` with these build settings:

| Setting               | Value                      |
| --------------------- | -------------------------- |
| Path (root directory) | empty, the repository root |
| Build command         | `npm ci && npm run build`  |
| Deploy command        | `npx wrangler deploy`      |
| Environment variable  | `NODE_VERSION=24`          |

Then add `try.archimaid.org` as a custom domain, and redirect `design.archimaid.org` to it with a redirect rule that keeps the path and query; browsers carry the `#code=` hash of share links across the redirect.

## Licence

MIT. ArchiMate® is a registered trademark of The Open Group. Archimaid is not affiliated with or endorsed by The Open Group.
