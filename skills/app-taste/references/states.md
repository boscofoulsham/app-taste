# States checklist

Every region that loads data and every form has more than one state. Build each one, make it reachable by URL, and list it in a states file so `npx app-taste check` can load and check it.

## Which states a screen needs

The checker finds data regions (tables, grids, lists of records) and forms on the page, and asks for:

| Region | Required states |
| --- | --- |
| Table, grid or list of records | `empty`, `loading`, `error`, `one`, `many` |
| Form | `invalid` |

Long text is tested automatically: the checker makes names, labels and cell values much longer and reports anything that clips, spills or makes the page scroll sideways.

## What each state should show

**empty** - Two kinds, and they read differently:

- First use: say what will appear here and offer the one action that fills it. "No invoices yet. Invoices appear here after your first payment." Plus a button if there is something to do.
- No results from a search or filter: say so, repeat the filter, offer to clear it. "No customers match 'acme'. Clear search."
- Keep the table header or the page structure in place so the screen doesn't jump when data arrives.

**loading** - A skeleton in the shape of what is coming: the same number of columns, rows at the real row height, grey bars where text will be. Keep headers, filters and the page title visible. Mark the region `aria-busy="true"`. A full-page spinner hides everything the person already knew.

**error** - What failed, in plain language, what it means for the person, and what to do: "We couldn't load your invoices. Your data is safe. Try again, or check the status page." A retry button. Keep the rest of the page usable. Use `role="alert"` for errors that appear after an action.

**one** - A single record. Check that nothing stretches (a lone card spanning the full width, a chart with one point) and that labels still make sense ("1 invoice", not "1 invoices").

**many** - The realistic upper end: hundreds or thousands of rows. Pagination or virtualisation, a total count, the header still visible, totals still correct, no layout shift when the scrollbar appears.

**invalid** - The form after submitting with mistakes: each bad field marked with `aria-invalid="true"`, a message under it linked with `aria-describedby`, entered values kept, and focus moved to the first error (or to a summary at the top for long forms).

## Making states reachable

Use whatever the project already has (Storybook stories, fixtures, mock service worker). If there is nothing, a query parameter is enough for a prototype or a static page:

```html
<script>
  const state = new URLSearchParams(location.search).get('state') || 'default';
  document.documentElement.dataset.state = state;
  render(state === 'empty' ? [] : state === 'one' ? rows.slice(0, 1) : state === 'many' ? manyRows(1200) : rows);
</script>
```

In a real app, prefer a dev-only fixture switch (for example `?fixture=empty` read by your mock API layer) so production code paths render each state.

## The states file

Put it next to the page with the same base name (`billing.html` and `billing.states.json`) and the checker finds it on its own, or pass `--states path/to/file.json`. Values are URLs resolved against the page's URL.

```json
{
  "states": {
    "empty": "?state=empty",
    "loading": "?state=loading",
    "error": "?state=error",
    "one": "?state=one",
    "many": "?state=many",
    "invalid": { "skip": "this screen has no form that submits" }
  }
}
```

- A value can be a query string, a hash (`#empty`), a different file (`billing-empty.html`) or a full URL.
- `{ "skip": "reason" }` says a state does not apply. The reason is printed in the report, so make it a real one.
- Extra states with any name (`"past-due": "?state=past-due"`) are loaded and checked too.

The checker fails a state that is required and missing, a skip with no reason, and a state that renders exactly the same content as the default (the switch isn't working).
