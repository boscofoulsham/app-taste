# Patterns for app screens

Load the section you need. Numbers assume regular density; scale them with the table in SKILL.md step 2.

## Tables

The table is usually the main object. Treat it as the design, not as a container for data.

- **Alignment.** Text and dates left. Numbers, money and percentages right, with `font-variant-numeric: tabular-nums` so digits line up. Header cells align with their column's content.
- **Header.** `<th scope="col">`, sentence case, same size as body text in a medium weight or a muted colour. Keep it visible on scroll: `position: sticky; top: 0` with a background. Inside an `overflow-x: auto` wrapper the header sticks to the wrapper, not the page, so it scrolls away with the rows. Either give the wrapper a `max-height` and `overflow: auto` so it scrolls both ways, or only make the header sticky at widths where the table doesn't need the wrapper.
- **Rows.** Height from the density table. A 1px divider between rows; no zebra stripes and no card per row. Hover tints the row slightly.
- **Columns.** The identifying column (name, title, number) comes first and is the link to the detail page. Put the status column near it. Fix widths for short known values (status, dates, amounts) and let the name column take the rest.
- **Long values.** Truncate in the middle of the layout with `text-overflow: ellipsis` plus a `title` with the full value, or let it wrap to two lines. Never let it push the table wider than its container.
- **Empty cells.** An em dash in a muted colour, never a blank.
- **Row actions.** The most common action as a text button at the end of the row; the rest in a "More" menu (`<button aria-haspopup="menu" aria-label="More actions for INV-0412">`). If actions only appear on hover, they must also appear on focus.
- **Sorting.** Sortable headers are `<button>`s inside the `<th>`, with `aria-sort` on the `<th>` and an arrow that shows the direction.
- **Selection.** A checkbox column first; when rows are selected, a bar replaces the filters with "3 selected" and the bulk actions.
- **Filtering.** Search and filters sit directly above the table they filter, with the result count ("128 invoices"). Filters and page number live in the URL.
- **Lots of rows.** Paginate with a page size selector and "1-50 of 2,184", or virtualise. Keep the header and the totals row visible.
- **Phone width.** Either wrap the table in `<div style="overflow-x:auto">` so only the table scrolls, or turn each row into a stacked block (identifier, status, the two most useful values). Choose by how many columns matter on a phone. The page itself never scrolls sideways.

## Forms

- **One column.** Two fields share a row only when they belong together (first and last name, expiry and CVC).
- **Labels above fields**, always visible. Hints go between the label and the field, in muted text that still passes contrast.
- **Field width** suggests the answer's length: a postcode field is short, an address field is wide. Cap text inputs at about 480px on desktop.
- **Required and optional.** Mark whichever is rarer. If most fields are required, mark the optional ones "(optional)".
- **Errors.** Under the field, in the danger colour with an icon or the word "Error", linked with `aria-describedby`, and the field gets `aria-invalid="true"`. For forms longer than one screen, also a summary at the top that links to each field. Validate on blur or submit, not on every keystroke.
- **Buttons.** Primary action at the end of the form, left-aligned with the fields (or right-aligned in a dialog footer, consistently). Label it with the verb: "Save billing details", not "Submit". Secondary action as a plain button next to it.
- **Submitting.** Disable the button and show progress in it ("Saving..."); keep the entered values on failure.
- **Destructive actions** live in their own section at the bottom ("Delete workspace"), in the danger colour, behind a confirmation that names the thing being deleted.

## Navigation

- **Top bar** until there are more than about seven destinations; then a left sidebar 220-260px wide, collapsible on a phone into a menu button.
- **Current location** is always marked: `aria-current="page"` plus a visible change (weight, background or an accent bar), not colour alone.
- **Tabs** switch between sibling views of one object (Overview, Members, Billing). They are links or `role="tab"` buttons, and the selected tab is in the URL.
- **Breadcrumbs** for anything two or more levels deep.
- **Account and workspace switcher** top right or bottom of the sidebar, with the person's name or avatar.

## Page header

- Title (20-24px) on the left. Under it, one line of context only if it helps ("Billed monthly. Next invoice on 1 Jan 2027").
- One primary action on the right. Other actions go in a menu or next to the object they act on.
- No hero, no illustration, no welcome message.

## Summary numbers

- Only show a number if someone will act on it. Each figure has a label, a value in tabular numerals and, if there is a comparison, its period: "Revenue £48,210, +12% vs last 30 days".
- Lay them out as a row of label and value pairs separated by dividers, or as a single bordered strip. Four tiles with icons and drop shadows is the generated look.
- Never invent a trend arrow or percentage. If the data doesn't have it, don't show it.

## Settings pages

- Group settings into sections with a heading and a one-sentence description. On wide screens, put the heading and description in a left column (about 280px) and the controls on the right; on a phone they stack.
- Save per section, with the button inside the section, or save instantly for toggles and show "Saved".
- Show the current value plainly: "Pro plan, $49 per month, renews 1 Jan 2027" beats a large plan card.

## Onboarding steps

- One decision per step. Show progress as text ("Step 2 of 4") and optionally a thin bar.
- Say why you're asking: "We use your team size to suggest a plan."
- Pre-fill what you can, make defaults sensible, and offer "Skip for now" when the step is optional.
- Back is always possible and keeps what was entered.
- The primary button names the next thing: "Continue to invite teammates".

## Dialogs and menus

- Dialogs for short, focused tasks or confirmations only; anything with more than a few fields gets its own page.
- Focus moves into the dialog, Tab stays inside it, Escape closes it, and focus returns to the button that opened it. Use `<dialog>` with `showModal()` where possible.
- Confirmation dialogs name the action and the object: "Delete 3 invoices?" with buttons "Delete invoices" and "Cancel".
