---
name: app-taste
description: Build app screens (dashboards, settings and billing pages, admin tables, forms, onboarding steps, empty, loading and error states) that look designed rather than AI-generated, then check them in a real browser with npx app-taste check. Use when building or changing a screen people work in, such as anything behind a login with tables, forms, filters, navigation or account settings. Not for landing pages or marketing sites.
license: MIT
compatibility: The check step needs Node 22+ and Chromium (npx playwright-core install chromium, or an installed Google Chrome). The design procedure works in any agent.
metadata:
  version: "0.1.1"
  repository: "https://github.com/boscofoulsham/app-taste"
---

# app-taste

For screens people use every day: a table they scan, a form they fill in, a settings page they come back to once a year and need to understand in ten seconds. These screens are judged on how fast someone finishes a task, not on how striking they look. Density, alignment, real data and complete states do most of the work.

Follow the steps in order. Steps 1 to 4 are decisions: write them down as a short comment at the top of the stylesheet so the next change follows them too.

## 0. Read what is already there

Before designing anything, look for an existing system: CSS variables or a theme file, a Tailwind config, a component library (shadcn, MUI, Radix, Chakra), a DESIGN.md. If one exists, use it. This skill fills the gaps (states, data, density, checks); it does not replace a system the project already has.

## 1. Name the job and the main object

One sentence each:

- **Job:** what the person came to do. "Find a customer and change their plan."
- **Main object:** the thing on screen they act on. "The customers table."

The main object gets the most space and sits highest. Everything else (summary numbers, filters, help text) supports it. If you cannot name the object, the screen is probably two screens.

## 2. Pick a density

| Density | Use for | Body text | Control height | Table row | Gap between groups |
| --- | --- | --- | --- | --- | --- |
| Compact | data-heavy tools, admin, logs, used all day by experts | 13px | 28-32px | 32px | 16px |
| Regular | most SaaS screens, settings, dashboards | 14px | 36px | 40px | 24px |
| Comfortable | onboarding, occasional-use forms, consumer accounts | 15-16px | 40-44px | 48px | 32px |

Pick one per screen and keep it. On a phone width, controls grow to at least 44px tall whatever the density.

## 3. Pick a type scale

Four to six sizes, one typeface (the project's, or the system UI stack), weights 400, 500 and 600 only. Regular density example: 12 / 14 / 16 / 20 / 24. Use `font-variant-numeric: tabular-nums` on every column or figure that people compare. Page titles in an app are 20-24px, not 48px: the title labels the screen, it doesn't sell it.

## 4. Set tokens before writing components

- **Neutrals:** one grey ramp of about eight steps for text, borders and surfaces. Body text at least 4.5:1 against its background; secondary text too (this is where most AI screens fail: pale grey on white).
- **One accent** for the primary action, links, selection and focus. Not for decoration.
- **Status colours:** success, warning, danger, info. Use them only for status.
- **Spacing:** a 4px grid: 4, 8, 12, 16, 24, 32, 48. Nothing else.
- **Radius:** one value for controls, at most one more for containers.
- **Separation:** borders and background shifts first. Shadows only on things that float (menus, popovers, dialogs, toasts).

A starting set for all three densities is in [assets/tokens.css](assets/tokens.css).

## 5. Use real data shapes

Write a small fixture with realistic values before building the layout, and render from it. Lorem ipsum hides every layout problem a real screen will have.

| Instead of | Use |
| --- | --- |
| "John Doe", "User 1" | a mix of real-looking names, including one long one ("Oluwaseun Adebayo-Fairweather") and one very short one ("Li Na") |
| "Item 1, Item 2" | the domain's real nouns: invoice numbers (INV-2026-0412), SKUs, ticket titles that are full sentences |
| "$100" | currency formatted for the locale, with cents where the domain has them: "$1,284.50", "€12,40" |
| "2 days ago" only | relative time with the absolute date in a `title` or tooltip |
| every field filled | some empty values, shown as an em dash or "Not set", never blank |
| three rows | the realistic count: if accounts have 2,000 customers, design for 2,000 |

## 6. Lay out with standard patterns

People already know how tables, forms, tabs and side navigation work. Use those patterns as they are and get the details right. The details for each are in [references/patterns.md](references/patterns.md): tables, forms, navigation, page headers, summary numbers, settings sections, onboarding steps and dialogs.

The short version:

- **Page header:** title on the left, at most one primary button on the right, secondary actions in a menu. No hero section, no illustration.
- **Tables:** text left-aligned, numbers right-aligned in tabular numerals, header row stays visible when scrolling, row actions at the end of the row. On a phone, the table scrolls inside its own container or turns into stacked rows; the page never scrolls sideways.
- **Forms:** one column, label above the field, field width that hints at the expected length, errors next to the field that caused them.
- **Navigation:** a top bar until there are more than about seven destinations, then a sidebar. The current page is always marked.

## 7. Build every state

A screen that only renders the full, happy state is unfinished. For each region that loads data, and for each form, build the states in [references/states.md](references/states.md):

| State | What it needs |
| --- | --- |
| empty | what goes here, and the one action that fills it |
| loading | a skeleton in the shape of the content (not a full-page spinner) |
| error | what failed, in plain words, and a retry or next step |
| one | a single record: no awkward stretched layout |
| many | hundreds or thousands: pagination or virtualisation, counts, sticky header |
| invalid (forms) | inline field errors and a summary at the top for long forms |
| long text | names, emails and titles three times longer than you expect |

Make each state reachable by URL (for example `?state=empty`) so it can be checked, and list them in a states file next to the page (`billing.html` gets `billing.states.json`). The checker reads it. Long text is tested automatically.

## 8. Keyboard and accessibility basics

- Every field has a visible `<label>`. A placeholder is not a label.
- Every button and link has a name; icon-only buttons get `aria-label`.
- Tab reaches everything clickable, in reading order, with a visible focus style (`:focus-visible` with a 2px outline in the accent colour is enough). Nothing that looks clickable is a `<div>`.
- Targets are at least 24x24px on desktop and 44px on a phone.
- Colour is never the only signal: status has a text label or icon too.
- Escape closes menus and dialogs; focus returns to what opened them.
- `<html lang>` is set; headings go in order; tables use `<th scope>`.

## 9. Restraint: what makes a screen look generated

Each of these is a default that models reach for. Do the second column instead.

| AI tell | Do instead |
| --- | --- |
| Gradient blob or gradient header behind the page title | A flat surface. The data is the visual. |
| Three identical cards with an icon, a bold heading and a blurb | A table, a list, or one real number with its context |
| Emoji as section icons ("🚀 Getting started") | A real icon set used consistently, or no icon |
| Big soft shadows on every card | One border colour; shadows only on floating layers |
| Everything centred | Left-aligned text and a single left edge to scan |
| Every number in a huge stat card | Figures in a row of label plus value, with the comparison period ("vs last 30 days") |
| Pale grey secondary text | Secondary text that still passes 4.5:1 |
| Pill badges in five colours | Status colours only, one badge style |
| Purple accent because nothing was chosen | The project's brand colour, or a deliberate single accent |
| "Welcome back, John! 👋" banner | The task the person came to do |

## 10. Check it in a browser

Run the checker on the page you built (a file or a running dev server URL):

```
npx -y app-taste check path/to/screen.html
npx -y app-taste check http://localhost:3000/settings/billing --states billing.states.json
```

It screenshots the page at 375, 768 and 1280px wide (and every state in the states file) and measures: text contrast (WCAG AA), tap target size, clipped or spilling text, sideways scrolling on a phone, off-scale spacing, too many font sizes and colours, missing labels and focus styles, the AI tells above, missing states, and what breaks when text gets longer.

Then:

1. Fix every `FAIL` and run it again. Repeat until there are none. A `load` FAIL that says `connection refused` means the dev server isn't running: start it, then check again.
2. For every `WARN`, fix it or write one line saying why it stays. A `blocked` warning means the page asked for something outside its folder or origin (a CDN stylesheet, a web font) and the checker refused it, so the screen may have been measured unstyled: re-run with `--allow-host <host>` for hosts the page really needs, or `--root <folder>` for its own files in a parent folder. Never allow a local address (`localhost`, `127.x`, `10.x`, `192.168.x`, `169.254.x`) the page asked for: the report lists those as local addresses and doesn't suggest a flag for them. A `fetch-failed` warning names requests that were allowed but couldn't be fetched, with the reason.
3. Open the screenshots it saved (at least the 375 and 1280 ones) and look at them. The checker cannot tell whether the hierarchy is right or the screen makes sense; you can.

## 11. Hand back

Tell the user, briefly: the density and type scale you chose, the states you built, the last line of the check result (`result: 0 fail, N warn`), and any warning you kept with its reason.
