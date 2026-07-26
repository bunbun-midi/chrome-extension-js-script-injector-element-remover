# Script Injector — Chrome Extension

Inject your own JavaScript into any page, on a keyboard shortcut or
automatically on page load. Scripts are saved, organized by the domains
they've been run on, and can be renamed, edited, and deleted.

## Install (unpacked / dev mode)

1. Unzip this folder somewhere permanent (don't delete it after installing —
   Chrome loads the extension directly from these files).
2. Go to `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select this folder.
5. Pin the extension (puzzle-piece icon in the toolbar → pin "Script Injector").

## How to use it

- Click the toolbar icon to open the popup. It has three tabs:
  - **This Site** — scripts that have been run on, or are set to auto-run on,
    the domain of the current tab.
  - **All Scripts** — every saved script, searchable.
  - **Quick Run** — paste JS and run it once without saving anything.
- Click **+ New script** to open the editor. There you can:
  - Write/paste code.
  - Choose the execution **world**:
    - `ISOLATED` — the same world Chrome content scripts use. Safer,
      can't be seen/tampered with by the page's own JS, and gets an
      `extFetch()` helper (see CORS section below).
    - `MAIN` — runs as if the page itself wrote the `<script>` tag. Full
      access to the page's own JS variables/frameworks (e.g. React
      internals, a site's global objects). Also gets `extFetch()`, wired
      up via `window.extFetch`.
  - Add **auto-run domains** (e.g. `example.com` or `*.example.com` for
    all subdomains) so the script runs automatically every time you load
    a matching page.
  - Record a **keyboard shortcut** for that specific script (e.g.
    `Ctrl+Shift+1`). Optionally restrict it to one domain. These shortcuts
    are handled in-page by the extension's content script, so you can bind
    as many different scripts to different keys as you like — this isn't
    limited by Chrome's normal 4-shortcut `commands` cap.
  - Mark it **Pinned** to run it via the fixed, OS-level shortcut
    `Ctrl+Shift+U` / `Cmd+Shift+U` (this one works even before any content
    script has loaded, and is set in `chrome://extensions/shortcuts`).
- **Run Now** executes immediately in the active tab. **Save** persists it.
- Every run (manual, auto-run, or shortcut-triggered) is logged to that
  domain's history, which is what populates the "This Site" tab.

### Two kinds of shortcuts

Chrome only allows a small, fixed number of global keyboard shortcuts per
extension (`chrome://extensions/shortcuts`). This extension uses that
budget for two things: opening the popup, and running whichever script you
mark "Pinned". For everything else, custom per-script shortcuts are
captured by a content script listening for `keydown` on the page itself —
this gives you effectively unlimited shortcut bindings, at the cost of
only working once the page's DOM is available (i.e. not on Chrome's
internal pages, and not in the ~first instant before the content script
attaches).

## Element Remover

A separate tab from script injection: a per-domain list of CSS selectors
that get deleted from the page in one shot, on a hotkey or a button press.

- Open the **Remover** tab in the popup. It shows/edits the list for
  whatever domain the active tab is on — one selector per line.
- Bare words (`ad-banner`) are treated as class names automatically
  (`.ad-banner`); anything else (`#id`, `[data-x]`, `div.foo > span`,
  multi-part selectors) is used exactly as typed.
- **Save list** persists it for that domain. **Run Now** deletes matches
  immediately (using whatever is currently in the textarea, saved or not).
  **Delete this domain's list** removes it entirely.
- **Other domains with saved lists** shows every other domain you've set
  one up for, with quick Edit/Delete.
- **Global hotkey**: one recordable combo (same recorder UI as script
  shortcuts) that runs the *saved* list for whichever domain currently has
  focus. It's global in the sense that one hotkey works across every
  domain — each domain's own saved list is what determines what actually
  gets removed.

### How the deletion works

On trigger, the content script runs `querySelectorAll` against your
combined selector list, removes every match, then recurses into any open
shadow roots still present in the page and repeats — so elements nested
inside web components get caught too. This is a one-time sweep (not a
persistent MutationObserver), so if a site re-adds the element afterward
(common with ad networks that re-inject on an interval), you'd hit the
hotkey again rather than it being auto-suppressed going forward.

Two scope limits worth knowing:
- It only sees **open** shadow roots — a `mode: 'closed'` shadow root is
  intentionally unreachable from any outside JS, including this
  extension's; there's no way around that from content-script code.
- The hotkey acts on whichever frame currently has keyboard focus (usually
  the top page, unless you've clicked into an iframe first) and that
  frame's own hostname's list — it doesn't cross into sibling iframes.
  If you want the same selectors removed from an embedded iframe too, add
  a list for that iframe's own domain as well.

## Running a script inside a specific iframe

Every script's editor (and Quick Run) has an optional **`IFRAMESEL`** field.
If you fill it in with a CSS selector (e.g. `.watch-iframe`, `#player`),
the extension will:

1. Find that `<iframe>` element on the top-level page.
2. Read its resolved `src` URL.
3. Look up which of the tab's actual frames that URL belongs to
   (via `chrome.webNavigation.getAllFrames`).
4. Run your script inside *that frame's* JS context — same-origin or
   cross-origin, it doesn't matter, since `host_permissions: <all_urls>`
   already covers injection into any frame.

Leave it blank and the script runs in the top-level page, as before.

Two caveats:
- The selector is matched against the top-level document only (not
  recursively into nested iframes-within-iframes).
- If the iframe hasn't finished loading yet, or its `src` doesn't match
  any frame chrome.webNavigation currently knows about, you'll get an
  error explaining that instead of a silent no-op — just try again once
  the page/iframe has fully loaded.

This is separate from **auto-run domains**: since a cross-origin iframe is
itself just another page as far as the extension's content script is
concerned, auto-run scripts already get injected directly into it — just
add the iframe's own domain (not the parent page's) to that script's
auto-run list rather than using `IFRAMESEL`. `IFRAMESEL` is for the
manual/shortcut/pinned "run this script against whatever iframe currently
matches this selector" case.

## About cross-origin (CORS) requests

Scripts you inject run inside the target page (either in `MAIN` or
`ISOLATED` world). If such a script calls the browser's normal `fetch()` or
`XMLHttpRequest` against a *different* origin, it is still bound by that
page's CORS policy — injecting the call doesn't change whose security
context it executes in, so a site that doesn't send the right
`Access-Control-Allow-Origin` headers will still block it. That's a
browser-enforced restriction that no extension can turn off for a page's
own network stack.

To get around this, the extension ships a **`extFetch(url, options)`**
helper that's automatically available inside every injected script
(both worlds). Instead of hitting the network from the page's own context,
it relays the request to the extension's background service worker, which
performs the `fetch()` there instead. Requests made from a background
service worker are **not subject to the page's CORS policy** — they're
governed by the extension's own `host_permissions`, which this extension
sets to `<all_urls>`. That's the standard technique extensions use to make
cross-origin calls on your behalf, and it's why the manifest requests
broad host permissions.

Usage inside an injected script:

```js
const res = await extFetch('https://api.example.com/data', { method: 'GET' });
const data = await res.json();
```

`extFetch` returns an object with `.ok`, `.status`, `.statusText`,
`.headers`, and async `.json()` / `.text()` methods — a small subset of the
real `Response` API, deliberately kept minimal since JSON gets serialized
across the extension's message-passing boundary. Regular `fetch()` still
works fine for same-origin calls or origins that already allow CORS; use
`extFetch` when you specifically need to bypass CORS.

Note this only affects **network requests**, not the DOM/JS restrictions
between iframes of different origins (cross-origin iframes remain isolated
by the browser regardless — no extension can reach into a cross-origin
iframe's JS context from the parent frame's injected script).

## Files

- `manifest.json` — MV3 manifest, permissions, and the two fixed keyboard commands.
- `background.js` — service worker: storage CRUD, script execution, the CORS-bypass fetch proxy, pinned-script command handler.
- `content-script.js` — runs on every page: auto-run on load, per-script custom shortcuts, and the MAIN-world fetch bridge relay.
- `popup.html` / `popup.css` / `popup.js` — the toolbar popup UI.
- `icons/` — extension icons.

## Permissions this extension requests, and why

- `storage` — save your scripts and run history locally (`chrome.storage.local`, never leaves your machine).
- `scripting` — inject your scripts into pages.
- `activeTab`, `tabs` — know which tab/domain you're on, run scripts in it.
- `commands` — the two fixed keyboard shortcuts described above.
- `host_permissions: <all_urls>` — required both to inject scripts on any site you choose, and to power `extFetch`'s CORS bypass.
