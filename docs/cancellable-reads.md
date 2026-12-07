# Cancellable Reads

## Optional resource helper

For applications that need shared loading/error/retry state, use the optional
resource entry. This example assumes `/api/search` returns plain text:

```js
import { html, onMount, render, reactive, getValue, unset } from "hydro-js";
import { effect } from "hydro-js/composition";
import { createResource } from "hydro-js/async";

const query = reactive("");
const searchBox = html`
  <div>
    <label>Search <input type="search" two-way=${query} /></label>
    <output role="status" aria-live="polite"></output>
    <button type="button">Retry</button>
  </div>
`;

onMount((element) => {
  const output = element.querySelector("output");
  const retry = element.querySelector("button");
  const resource = createResource(
    () => getValue(query).trim() || undefined,
    async (query, { signal }) => {
      const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    },
  );
  const stop = effect(() => {
    const state = getValue(resource.state);
    retry.hidden = state.status !== "error";
    output.textContent = state.status === "idle" ? ""
      : state.status === "pending" ? "Searching..."
      : state.status === "error" ? "Search failed."
      : state.value === "" ? "No results." : state.value;
  });
  const reload = () => resource.reload();
  retry.addEventListener("click", reload);
  return () => {
    retry.removeEventListener("click", reload);
    stop();
    resource.dispose();
    unset(query);
  };
}, searchBox);

const unmount = render(searchBox);
```

Superseded requests are aborted and cannot publish late results. A refresh
retains the last success as `state.previous` during pending/error states, so an
application can explicitly choose to show stale content. Empty success is not
an error. The helper does not cache, retry automatically, or change direct
promise-assignment semantics.

## Manual alternative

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
