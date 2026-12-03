# Cancellable Reads

Ignoring an obsolete promise result does not cancel the underlying request. This search box aborts the previous read as you type and aborts again on unmount. It assumes `/api/search` returns plain text.

```js
import { html, onMount, render } from "hydro-js";

const searchBox = html`
  <div>
    <label>Search <input type="search" /></label>
    <output></output>
  </div>
`;

onMount((element) => {
  const input = element.querySelector("input");
  const output = element.querySelector("output");
  let request;

  async function search() {
    request?.abort();
    const query = input.value.trim();
    output.textContent = query ? "Searching..." : "";
    if (!query) return;

    request = new AbortController();
    const { signal } = request;
    let message;
    try {
      const url = `/api/search?q=${encodeURIComponent(query)}`;
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      message = await response.text();
    } catch {
      message = "Search failed.";
    }
    if (!signal.aborted) output.textContent = message;
  }

  input.addEventListener("input", search);
  return () => {
    input.removeEventListener("input", search);
    request?.abort();
  };
}, searchBox);

const unmount = render(searchBox);
```

Passing `signal` to `fetch()` cancels the read on abort. Checking `signal.aborted` before writing also keeps late results or errors off the screen if a loader ignores abort.

To try it, type a second query before the first finishes. Only the latest result should appear. Then call `unmount()` during another request to abort it and remove the input listener.

Use this pattern for reads, not writes: aborting a request does not undo a change already applied by the server.
