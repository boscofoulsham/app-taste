# app-taste

An agent skill that makes coding agents build app screens (dashboards, settings pages, tables, forms, empty, loading and error states) that look designed rather than generated, plus a checker that screenshots the result in a real browser and tells the agent what to fix.

Works in Claude Code, Codex, Cursor and opencode through the open [Agent Skills](https://agentskills.io/specification) format.

## The problem

Ask an agent for a settings page and you get the same screen as everyone else: a purple gradient header, three identical cards with emoji icons, centred text, pale grey copy you can barely read, and only the happy state. People notice. See [Show HN submissions now mostly have the same vibe-coded look](https://news.ycombinator.com/item?id=47864393) and [The AI Aesthetic](https://news.ycombinator.com/item?id=49117099).

The agent also can't see what it built. That's why people wire browsers into their agents, as in the [Chrome DevTools MCP thread](https://news.ycombinator.com/item?id=47390817), where commenters use screenshots to check layout and responsive behaviour. Most design skills stop at instructions. app-taste includes the screenshot step and a list of measured problems.

## Demo

<!-- demo.gif: record with vhs demo.tape -->

The onboarding "before" page from [`examples/`](examples/onboarding-step), checked:

```
$ npx app-taste check onboarding.html
app-taste check onboarding.html
checked: 1 state (default) at 375, 768, 1280px
screenshots: .app-taste/onboarding/
result: 13 fail, 14 warn

FAIL contrast: "Let's get you set up in no time ✨" is #a5a1d6 on #ede9fe = 2.04:1, needs 4.5:1 [default @375,768,1280]
     at div.card > p.sub
FAIL contrast: "Lorem ipsum dolor sit amet elit." is #a5a1d6 on #ffffff = 2.42:1, needs 4.5:1 [default @375,768,1280]
     at div.card > div.perks > div.perk > p
FAIL contrast: "Continue 🚀" is #ffffff on #ec4899 = 3.53:1, needs 4.5:1 [default @375,768,1280]
     at div.card > button.go
...
FAIL focus: no visible focus style when reached with Tab [default @1280]
     at a.skip "Skip"

WARN spacing-scale: 8 spacing value(s) off the 4px scale: 18px x12, 14px x6, 15px x6, 17px x4, 46px x2, 7px x2, ... [default @375,768,1280]
     at div.card > div.perks > div.perk, div.card > div.perks
WARN spacing-count: 13 different spacing values (4, 7, 8, 10, 14, 15, 17, 18, 26, 30, 40, 46, 60); a screen usually needs 12 or fewer [default @375,768,1280]
...
WARN shadow: 5 in-page element(s) with 80px shadow blur; keep big shadows for things that float (menus, dialogs) [default @375,768,1280]
     at div.card, div.card > div.perks > div.perk
WARN identical-cards: 3 identical icon + heading + blurb cards; say it with a table, a list or one real number instead [default @375,768,1280]
     at div.card > div.perks
...

Next: fix every FAIL and re-run. For each WARN, fix it or say in one line why it stays.
Then open the screenshots: these checks cannot judge hierarchy, copy or whether the screen makes sense.
```

(Cut where you see `...`; the full run prints all 27 findings.) The "after" page, with its states file next to it:

```
$ npx app-taste check onboarding.html
app-taste check onboarding.html
checked: 2 states (default, invalid) at 375, 768, 1280px
screenshots: .app-taste/onboarding/
result: 0 fail, 0 warn

No problems found by the measurable checks.
Then open the screenshots: these checks cannot judge hierarchy, copy or whether the screen makes sense.
```

## Examples

Three screens, each as a "before" with the usual tells and an "after" built with the skill. Every number below is the checker's own output (`bash scripts/examples.sh` regenerates them).

| Screen | Before | After |
| --- | --- | --- |
| [Admin users table](examples/admin-table) | ![before](examples/admin-table/screenshots/before-1280.png) 23 fail, 32 warn | ![after](examples/admin-table/screenshots/after-1280.png) 0 fail, 0 warn across 6 states |
| [Billing settings](examples/billing-settings) | ![before](examples/billing-settings/screenshots/before-1280.png) 15 fail, 22 warn | ![after](examples/billing-settings/screenshots/after-1280.png) 0 fail, 0 warn across 7 states |
| [Onboarding step](examples/onboarding-step) | ![before](examples/onboarding-step/screenshots/before-1280.png) 13 fail, 14 warn | ![after](examples/onboarding-step/screenshots/after-1280.png) 0 fail, 0 warn across 2 states |

Phone width and states, from the same runs:

| Users table at 375px | Users table, loading | Billing form, invalid |
| --- | --- | --- |
| ![](examples/admin-table/screenshots/after-375.png) | ![](examples/admin-table/screenshots/after-loading-1280.png) | ![](examples/billing-settings/screenshots/after-invalid-1280.png) |

The checker found real problems in the "after" pages while they were being written: invoice IDs squeezed into a 61px column on a phone, a visually hidden table header that escaped its scroll box and made the page scroll sideways, a submit button that broke when its label got longer, and error-summary links too close together. All four were fixed before the numbers above were taken.

## Quickstart

**1. Add the skill to your agent** (any one of these):

```sh
npx skills add boscofoulsham/app-taste            # Claude Code, Codex, Cursor, opencode and others
```

```
/plugin marketplace add boscofoulsham/app-taste   # Claude Code plugin
/plugin install app-taste@app-taste
```

Or copy `skills/app-taste` into `~/.claude/skills/` (Claude Code) or `~/.agents/skills/` (Codex). `npx app-taste skill-path` prints where the bundled copy is.

**2. Ask for a screen as usual**, for example "build the billing settings page". The skill triggers on app screens; name it ("use app-taste") if it doesn't.

**3. The agent runs the check itself.** To run it by hand:

```sh
npx app-taste check path/to/screen.html
npx app-taste check http://localhost:3000/settings/billing --states billing.states.json
```

It needs Node 20+ and a Chromium. If you have Google Chrome installed it uses that; otherwise run `npx playwright-core install chromium` once.

**Try it from a clone:**

```sh
git clone https://github.com/boscofoulsham/app-taste && cd app-taste
npm install
node bin/app-taste.js check examples/admin-table/before.html
node bin/app-taste.js check examples/admin-table/after.html
```

Screenshots and `report.md` / `report.json` go to `.app-taste/<page-name>/`. Add `.app-taste/` to your `.gitignore`.

## How it works

**The skill** ([`skills/app-taste/SKILL.md`](skills/app-taste/SKILL.md)) is a short procedure, not a theme catalogue: name the job and the main object, pick a density and a type scale, set tokens, render from realistic data, use standard table, form and navigation patterns ([`references/patterns.md`](skills/app-taste/references/patterns.md)), build every state ([`references/states.md`](skills/app-taste/references/states.md)), cover keyboard and accessibility basics, avoid a named list of AI tells, then run the check and fix what it finds.

**The checker** (`checks/`) opens the page with Playwright at 375, 768 and 1280px, plus every state listed in a states file (`page.states.json` next to `page.html` is picked up automatically). For each it takes a full-page screenshot and measures:

| Check | Level | What it measures |
| --- | --- | --- |
| contrast | fail | text against its real background, including translucent layers and gradient stops, against WCAG 2.2 AA (4.5:1, or 3:1 for large text) |
| tap-target | fail | controls under 24x24px with neighbours too close (WCAG 2.2 SC 2.5.8); a warning for controls under 44px on a phone |
| text-clipped, text-spill | fail | text cut off by `overflow: hidden` without an ellipsis, or spilling out of its box |
| horizontal-scroll, cut-off | fail | the page scrolling sideways, or content hidden past the right edge |
| label, name, alt | fail | fields without a label (placeholder-only included), buttons without a name, images without alt |
| focus | fail | presses Tab through the page and flags anything with no visible change when focused |
| states | fail / warn | finds tables, lists and forms and requires empty, loading, error, one and many (and invalid for forms); fails a state that renders the same as the default |
| long-text | warn | makes names, labels and cell values about three times longer and reports what newly breaks |
| squeezed-text, truncated-no-title | warn | text that wraps every few letters, or is truncated with no way to read the rest |
| spacing-scale, font-sizes, colour-count, accent-count | warn | spacing off a 4px grid, more than 6 font sizes, more than 2 typefaces, too many colours or hue families |
| gradient, emoji-icon, shadow, centred, identical-cards, placeholder-data | warn | the common AI tells, measured from computed styles |

Exit code is 0 with no fails, 1 with any fail, 2 if it couldn't run. All thresholds are in [`checks/rules.js`](checks/rules.js).

## How it differs from other design skills

This project was inspired by [Hallmark](https://github.com/Nutlope/hallmark), [Impeccable](https://github.com/pbakaus/impeccable), [taste-skill](https://github.com/Leonxlnx/taste-skill), [UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) and [awesome-design-md](https://github.com/VoltAgent/awesome-design-md). They are much bigger and do more. Hallmark has fifty themes, a photo library and a browser linter. Impeccable has two dozen commands, a deterministic detector and a live mode. Both cover app screens: Hallmark has an "app screens" scope and Impeccable has an "Operate" mode. But most of what they carry is aimed at whole sites and marketing pages: themes, heroes, imagery, copy and art direction.

app-taste only does the screens people work in. What it adds for that case:

- density and a type scale picked up front, with numbers for compact, regular and comfortable
- realistic data shapes before layout (long names, real currency, missing values, 1 vs 1,000 rows)
- a states checklist the checker enforces: it finds tables, lists and forms and loads each declared state URL at three widths
- a long-text stress test that rewrites the live page's text to see what breaks
- a Tab walk for focus styles, and squeezed-column detection

No text, themes or lint rules were copied from these projects.

## Limits

- **Heuristics, not judgement.** The checks measure what can be measured. They can't tell whether the hierarchy is right, the copy is clear or the screen solves the task. That is why the skill tells the agent to open the screenshots.
- **Contrast** is skipped for text over images (`url()` backgrounds) and for colours Chrome reports in formats it doesn't parse (such as `oklch()`). The report says how many were skipped. Text positioned over a sibling's background, rather than an ancestor's, is measured against the ancestor.
- **States must be reachable by URL.** The checker can't log in or click through your app to reach a state. Expose states with a query parameter or dev fixtures and list them in a states file. Data regions are found by element type (tables, lists, ARIA grids), so a grid of `<div>`s won't be detected as one.
- **Focus** is checked at the widest width only, for up to 40 Tab stops. Click handlers added with `addEventListener` on a `<div>` aren't visible to it; only `cursor: pointer` on non-interactive elements is flagged.
- **Opinionated thresholds:** a 4px spacing grid (2px steps up to 12px), at most 6 font sizes, 2 typefaces, 20 colours and 4 hue families. They suit most app screens but not every brand. The skill says "fix it or say why it stays" for warnings.
- **The examples** were written by the builder (Claude). The "before" pages copy the common tells by hand rather than coming from a separate model run. They show what the checker catches, not how often models produce it.
- **Formats.** The skill follows the [Agent Skills spec](https://agentskills.io/specification) and passes the reference validator (`skills-ref`). The plugin manifests pass `claude plugin validate`. Cursor's skills page (cursor.com/docs/context/skills) couldn't be fetched while building this, so the Cursor install path comes from the [`npx skills` agent table](https://github.com/vercel-labs/skills/blob/main/docs/agents.md) and is untested.
- **Node 20+.** Playwright no longer supports Node 18. CI runs on Linux and macOS; Windows is untested.
- **No network calls** apart from loading the page you point it at (and whatever that page loads). No telemetry.

## Licence

MIT. See [LICENSE](LICENSE).
