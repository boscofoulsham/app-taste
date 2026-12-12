# app-taste

An agent skill that makes coding agents build app screens (dashboards, settings pages, tables, forms, empty, loading and error states) that look designed rather than generated, plus a checker that screenshots the result in a real browser and tells the agent what to fix.

Works in Claude Code, Codex, Cursor and opencode through the open [Agent Skills](https://agentskills.io/specification) format.

**Want to try it?** Follow the [Quick start](#quick-start-about-5-minutes).

## The problem

Ask an agent for a settings page and you get the same screen as everyone else: a purple gradient header, three identical cards with emoji icons, centred text, pale grey copy you can barely read, and only the happy state. People notice. See [Scoring Show HN submissions for AI design patterns](https://news.ycombinator.com/item?id=47864393) and [The AI Aesthetic](https://news.ycombinator.com/item?id=49117099).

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
FAIL focus: no visible focus style when reached with Tab (nothing near it changed on screen) [default @1280]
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

## Quick start (about 5 minutes)

You need: [Node.js 22 or newer](https://nodejs.org/) and [git](https://git-scm.com/downloads). No API key and no account. app-taste runs on your machine and makes no network calls of its own.

### 1. Get the code

```sh
git clone https://github.com/boscofoulsham/app-taste.git
cd app-taste
```

### 2. Install

```sh
npm install
```

This installs one package, `playwright-core`. It does not download a browser.

### 3. Get a browser for it to use

If you have Google Chrome or Microsoft Edge, skip this step: app-taste finds it. Otherwise:

```sh
npx playwright-core install chromium
```

This is a one-off download of about 125 MB.

### 4. Try it on a bad page

```sh
node cli/app-taste.js check examples/admin-table/before.html
```

This opens the page in a headless browser at three widths, takes screenshots and prints what it measured. It takes a few seconds. You should see something like this (shortened):

```
app-taste check examples/admin-table/before.html
checked: 1 state (default) at 375, 768, 1280px
screenshots: .app-taste/examples-admin-table-before/
result: 23 fail, 32 warn

FAIL contrast: "Manage your amazing team members all in one beautiful place " is #ddd6fe on #2563eb = 3.72:1, needs 4.5:1 [default @375,768,1280]
     at div.hero > p
```

The exit code is 1 because there are fails. That is expected.

### 5. Try it on the fixed page

```sh
node cli/app-taste.js check examples/admin-table/after.html
```

You should see:

```
checked: 6 states (default, empty, loading, error, one, many) at 375, 768, 1280px
result: 0 fail, 0 warn

No problems found by the measurable checks.
```

Open `.app-taste/examples-admin-table-before/default-1280.png` and `.app-taste/examples-admin-table-after/default-1280.png` side by side. The folder also holds `report.md` and `report.json`.

### 6. Use it with your agent

Add the skill to Claude Code:

```
/plugin marketplace add boscofoulsham/app-taste
/plugin install app-taste@app-taste
```

Then ask for a screen, for example "build a billing settings page". The skill triggers on app screens. If it doesn't, say "use app-taste". The agent builds the page, runs the check and fixes what it finds. Other agents and manual install: see [Install and options](#install-and-options).

To check your own page by hand:

```sh
node cli/app-taste.js check path/to/screen.html
node cli/app-taste.js check http://localhost:3000/settings/billing
```

### If something goes wrong

| What you see | Fix |
| --- | --- |
| `No Chromium found.` | Run `npx playwright-core install chromium`, or install Google Chrome, or set `APP_TASTE_CHROMIUM=/path/to/chrome`. |
| `command not found: node`, or `node -v` shows less than 22 | Install [Node.js 22 or newer](https://nodejs.org/). |
| `app-taste: not found: ...` | The path is wrong. Run the command from the `app-taste` folder, or give the full path to your HTML file. |
| `Cannot find package 'playwright-core'` | Run `npm install` inside the `app-taste` folder. |
| The page looks unstyled in the screenshot | It loads CSS or fonts from another host. Allow it, for example `--allow-host cdn.tailwindcss.com`. The `blocked` warning names the hosts. |
| Exit code 1 and lots of FAIL lines | The checker is working. Fix the FAIL lines and run it again. |
| Exit code 2 | app-taste could not run or could not check everything. The report says what was missed. |

Nothing here is written outside `.app-taste/`. Delete that folder to clean up.

## Examples

Three screens, each as a "before" with the usual tells and an "after" built with the skill. Every number below is the checker's own output (`bash scripts/examples.sh` regenerates them).

| Screen | Before | After |
| --- | --- | --- |
| [Admin users table](examples/admin-table) | ![before](examples/admin-table/screenshots/before-1280.png) 23 fail, 32 warn | ![after](examples/admin-table/screenshots/after-1280.png) 0 fail, 0 warn across 6 states |
| [Billing settings](examples/billing-settings) | ![before](examples/billing-settings/screenshots/before-1280.png) 16 fail, 22 warn | ![after](examples/billing-settings/screenshots/after-1280.png) 0 fail, 0 warn across 7 states |
| [Onboarding step](examples/onboarding-step) | ![before](examples/onboarding-step/screenshots/before-1280.png) 13 fail, 14 warn | ![after](examples/onboarding-step/screenshots/after-1280.png) 0 fail, 0 warn across 2 states |

Phone width and states, from the same runs:

| Users table at 375px | Users table, loading | Billing form, invalid |
| --- | --- | --- |
| ![](examples/admin-table/screenshots/after-375.png) | ![](examples/admin-table/screenshots/after-loading-1280.png) | ![](examples/billing-settings/screenshots/after-invalid-1280.png) |

The checker found real problems in the "after" pages while they were being written: invoice IDs squeezed into a 61px column on a phone, a visually hidden table header that escaped its scroll box and made the page scroll sideways, a submit button that broke when its label got longer, and error-summary links too close together. All four were fixed before the numbers above were taken.

## Install and options

Ways to add the skill to an agent (any one of these):

```sh
npx skills add boscofoulsham/app-taste            # Claude Code, Codex, Cursor, opencode and others
```

```
/plugin marketplace add boscofoulsham/app-taste   # Claude Code plugin
/plugin install app-taste@app-taste
```

Or copy `skills/app-taste` into `~/.claude/skills/` (Claude Code) or `~/.agents/skills/` (Codex). `node cli/app-taste.js skill-path` prints where the bundled copy is.

The checker is also on npm, so `npx app-taste check path/to/screen.html` works without a clone.

Check a running app, with states:

```sh
node cli/app-taste.js check http://localhost:3000/settings/billing --states billing.states.json
```

Screenshots and `report.md` / `report.json` go to `.app-taste/<path>/`, named after the file's path from where you run it. When app-taste creates `.app-taste/` it puts a `.gitignore` inside, so the output stays out of git.

**Options you may need:**

| Option | What it does |
| --- | --- |
| `--states <file.json>` | states to load as well; `page.states.json` next to `page.html` is used automatically |
| `--widths 375,1280` | viewport widths (default 375, 768, 1280) |
| `--out <dir>` | output folder. app-taste never deletes or overwrites a file it didn't write; it refuses a non-empty folder it didn't create unless you pass `--force`, and even then only adds files next to yours |
| `--allow-host <hosts>` | comma-separated hosts the page may also load from, such as `cdn.tailwindcss.com,fonts.googleapis.com`. By default every request outside the page's folder (or, for a URL, its origin) is blocked, and the report lists what was blocked. `host:port` opens one port; a bare host name opens every port on that host. A local host (`localhost`, or an IP on your machine or network) must name its port, and IPs must be written the way a browser writes them (`127.0.0.1`, not `127.1`) |
| `--root <dir>` | for a file: the folder it may load files from, if it uses `../` paths (default: the page's own folder) |
| `--any-state-url` | let a states file point outside the page's origin (for a local file, outside its folder). The state's own folder or origin is opened to that state only. A state at a local address is still refused unless that host and port are in the target URL or `--allow-host`: with `http://localhost:3000/` as the target, a state at `localhost:5432` is refused |
| `--no-sample` | measure all rows of long tables and lists, still up to 20,000 elements. By default lists over 100 rows are sampled (first 40, 10 spread through, last 10) and the report says so |
| `--strict` | anything not measured (sampled rows, text on images) becomes a FAIL instead of a WARN |
| `--json` | print the full result as JSON |

`npx app-taste --help` lists the rest.

## How it works

**The skill** ([`skills/app-taste/SKILL.md`](skills/app-taste/SKILL.md)) is a short procedure, not a theme catalogue: name the job and the main object, pick a density and a type scale, set tokens, render from realistic data, use standard table, form and navigation patterns ([`references/patterns.md`](skills/app-taste/references/patterns.md)), build every state ([`references/states.md`](skills/app-taste/references/states.md)), cover keyboard and accessibility basics, avoid a named list of AI tells, then run the check and fix what it finds.

**The checker** (`checks/`) opens the page with Playwright at 375, 768 and 1280px, plus every state listed in a states file (`page.states.json` next to `page.html` is picked up automatically). It waits for fonts, then finishes entrance animations and transitions and stops endless ones, so it measures the page at rest. For each it takes a full-page screenshot and measures:

**What the page can load.** A local file isn't opened as `file://`, because a `file://` page can frame or redirect to any other file on your disk. Its folder is served to the browser at a made-up address (`http://app-taste.localhost`) straight from disk. Every request outside that folder, or outside a URL target's origin, is blocked and reported: frames, fetches, scripts, styles and WebSockets. Redirects are followed one hop at a time, up to 10, and each hop is checked again. A page or frame that redirects is shown at the URL it ended up at.

The browser itself has no network. app-taste fetches the page and anything it's allowed to load in Node, then hands the response to the browser. Chromium is started with a proxy that can't be reached (localhost included) and a resolver that finds no host names. So requests that skip the request filter have nowhere to go: a SharedWorker's, a prerender's, a WebSocket opened inside a worker, WebRTC. SharedWorker and service workers are also switched off, Chromium doesn't prerender pages under DevTools control, and WebRTC may only use that unreachable proxy. Before each run, app-taste opens a listener on `127.0.0.1` for a moment and checks the browser can't reach it; if it can, it stops.

When app-taste fetches an allowed host, it looks the name up once, checks every address that comes back, and connects only to those addresses, so a name that changes its answer halfway through (DNS rebinding) can't send it anywhere else. If any address is on your machine or network, the request is refused and reported: loopback, private ranges, link-local (including cloud metadata at `169.254.169.254`), carrier-grade NAT, unique-local IPv6, and IPv4 addresses written inside IPv6 ones. The exception is a local host and port you typed yourself, with the host as an IP or `localhost`, in the target URL (`http://localhost:3000`) or in `--allow-host` (`127.0.0.1:8000`). Other ports on that host stay refused. A host name that resolves to a local address, like `myapp.test` in `/etc/hosts`, doesn't count; check `http://127.0.0.1:<port>` instead. A target at `http://0.0.0.0:<port>/`, the address `python3 -m http.server` prints, is refused with a pointer to `127.0.0.1` or `localhost`.

So a page or states file in a repo you cloned can't put `~/.ssh`, or a local web service, into a screenshot, and nor can a page whose host name later resolves to your machine. `--allow-host`, `--root` and `--any-state-url` widen this when you need them. `--allow-host` lets through only the hosts you name, a name you allow still can't lead to a local address, and the report never suggests allowing a local one. `--any-state-url` lets a states file open other folders and origins, one state at a time, but not a local host and port you didn't type.

| Check | Level | What it measures |
| --- | --- | --- |
| contrast | fail | text against its real background, including translucent layers, gradient stops, `opacity` on any ancestor and the dark canvas of `color-scheme: dark`, against WCAG 2.2 AA (4.5:1, or 3:1 for large text), unrounded. Also placeholders, typed values and `<input type="submit">` labels. Reads `oklch()`, `oklab()`, `lab()`, `lch()` and `color()` as Chrome paints them. Invisible text (`color: transparent`, skeleton placeholders) is exempt; gradient-filled text is a warning to check by eye |
| tap-target | fail | controls under 24x24px with neighbours too close (WCAG 2.2 SC 2.5.8), with its exceptions: inline links, equivalent links, unstyled native controls and focusable scroll regions aren't targets. A warning for controls under 44px on a phone |
| text-clipped, text-spill | fail | text cut off by `overflow: hidden` without an ellipsis, including text nested inside the clipping box (a link in a table cell, a name next to an avatar in a flex row, a label in a button), or spilling out of its box. Text hidden entirely past the edge, like the next slide of a carousel, isn't counted. Text that moves forever inside its box (a marquee or ticker) is a warning to check by eye |
| horizontal-scroll, cut-off | fail | the page scrolling sideways, or content hidden past the right edge |
| label, name, alt | fail | fields without a label (placeholder-only included), buttons without a name, images without alt |
| focus | fail | presses Tab through the page, into open shadow roots and same-origin frames, and compares screenshots of each control, its label, parent and neighbours with focus, without it and with it again. Flags anything where nothing changes and comes back (a transparent outline, a ring on an invisible input or a message a blur handler shows doesn't count) |
| states | fail / warn | finds tables, lists and forms and requires empty, loading, error, one and many (and invalid for forms); fails a state that renders the same as the default |
| long-text | warn | makes names, labels and cell values about three times longer and reports what newly breaks |
| squeezed-text, truncated-no-title | warn | text that wraps every few letters, or is truncated with no way to read the rest |
| spacing-scale, font-sizes, colour-count, accent-count | warn | spacing off a 4px grid, more than 6 font sizes, more than 2 typefaces, too many colours or hue families |
| gradient, emoji-icon, shadow, centred, identical-cards, placeholder-data | warn | the common AI tells, measured from computed styles |
| coverage | warn (fail with `--strict`) | what wasn't measured: sampled rows, elements past the first 20,000, Tab stops inside a frame from another origin or a closed shadow root |
| blocked | warn | requests the page made outside its folder or origin, or to a local address, which were blocked, with the flag that would allow them (never for a local address) |
| fetch-failed | warn | requests app-taste was allowed to fetch but couldn't (nothing listening, a name that doesn't resolve, a TLS error, more than 10 redirects), with the reason. A page that doesn't load is a `load` FAIL with the reason, such as `connection refused (nothing is listening there: is the server running?)` |

Exit code is 0 with no fails, 1 with any fail, 2 if it couldn't run or couldn't check every state and width (an error in app-taste or the browser, not the page). With 2 the report is still written, with what was checked and an `ERROR` line for what wasn't. All thresholds are in [`checks/rules.js`](checks/rules.js).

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
- **What the page can load.** Requests to other hosts are blocked unless you pass `--allow-host`, so a page that pulls CSS, fonts or scripts from a CDN looks unstyled until you allow those hosts; the `blocked` warning names them. Because allowed requests go through app-taste rather than the browser's own network:
  - WebSockets never connect, even to allowed hosts. One to an allowed host stays open but silent, so a live dashboard shows no live data; any other is closed and reported. A WebSocket opened inside a worker just fails, without a line in the report.
  - An event stream (`EventSource`) gets 2 seconds; one that never ends gets nothing. That cut isn't reported as a failed fetch, unless the server hadn't answered at all by then: a stream that never connects, or accepts and never sends its headers, is reported as `timed out after 2s`. Each width waits for such a stream before it ends, so that can add up to 2 seconds per width.
  - A redirected request that isn't a page load keeps its first URL, so a stylesheet's relative `url()`s resolve from there. A chain of more than 10 redirects fails, and the report says so.
  - Proxy settings are ignored: `HTTP_PROXY`, `HTTPS_PROXY`, `NODE_USE_ENV_PROXY` and the system proxy don't apply to these fetches, because a proxy would connect to addresses app-taste hasn't checked. On a network where traffic must go through a proxy, allowed hosts fail to load, and the `fetch-failed` warning names them.
  - HTTPS certificates are checked by Node, which doesn't use your system's trust store. A dev server on `https://localhost` with a self-signed or mkcert certificate (Vite's basic-ssl plugin, `next dev --experimental-https`) fails to load with `TLS error (DEPTH_ZERO_SELF_SIGNED_CERT)` or a similar code. Give Node the certificate, or mkcert's root CA, with `NODE_EXTRA_CA_CERTS`, for example `NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" npx -y app-taste check https://localhost:5173/`. This was tested with a self-signed certificate, not with mkcert itself.
  - Local addresses are reached only on the host and port you type, with the host as an IP or `localhost`. A dev host name mapped to `127.0.0.1` (`myapp.test`) is refused, so a server that picks the site by host name can't be checked that way. `--allow-host` with a bare public host name opens every port on it; name the port to open just one.

  The browser has no network, but it is still a browser running the page's scripts, not a sandbox. app-taste stops a page from reading your files and local services; it doesn't protect against a malicious page using Chromium bugs. Playwright's default headless Chromium doesn't read managed browser policies. A full Chrome whose proxy is set by policy ignores the proxy switch, but the resolver switch still refuses every host, IP addresses included, so it still has no network; the tests check that each of the two switches holds on its own. Whatever the reason, if the browser can reach the listener before a run, app-taste refuses to use it.
- **Animations and late content.** Finite CSS and Web Animations are jumped to their end and endless ones are stopped before measuring. A fade driven from JavaScript (`requestAnimationFrame`) is waited for, up to 2 seconds, and the report says if something was still changing. Something that only *starts* after the page's load event and a short wait (150ms by default, `--wait`), like a table that fades in when a fetch returns, is measured before it starts, and nothing says so. For an app that loads its data after the page, pass `--wait-for <selector>` (for example `--wait-for "table tbody tr"`) or a longer `--wait`.
- **Contrast** is skipped for text over images (`url()` backgrounds); the report says how many were skipped. The selected option in a `<select>` isn't measured. Text positioned over a sibling's background, rather than an ancestor's, is measured against the ancestor. Gradient-filled text (`background-clip: text`) gets a warning instead of a ratio. Wide-gamut colours are clipped to sRGB the way Chrome paints them on an sRGB screen, and checked against Chromium's own canvas in the tests.
- **States must be reachable by URL.** The checker can't log in or click through your app to reach a state. Expose states with a query parameter or dev fixtures and list them in a states file. State URLs must stay on the page's origin (or, for a file, in its folder) unless you pass `--any-state-url`. Data regions are found by element type (tables, lists of records, ARIA grids), so a grid of `<div>`s won't be detected as one.
- **Very long pages.** Lists over 100 rows are sampled unless you pass `--no-sample`, at most 20,000 elements are measured, and screenshots are cut at 10,000px tall. The report says when any of these happened. Timing depends on the machine: on a 2-core cloud VM busy with other jobs (load average 31 to 35), a 5,000-row table took 38 seconds at three widths, and 257 seconds with `--no-sample`.
- **Focus** is checked at the widest width only, for up to 40 Tab stops; the report says when it stopped there. Inside a frame from another origin (a Stripe card field, for example) or a closed shadow root it can't see which control has focus, so those stops are reported as not checked. Click handlers added with `addEventListener` on a `<div>` aren't visible to it; only `cursor: pointer` on non-interactive elements is flagged.
- **Opinionated thresholds:** a 4px spacing grid (2px steps up to 12px), at most 6 font sizes, 2 typefaces, 20 colours and 4 hue families. They suit most app screens but not every brand. The skill says "fix it or say why it stays" for warnings.
- **The examples** were written by the builder (Claude). The "before" pages copy the common tells by hand, and lay them on thick (emoji in every heading, lorem ipsum, a gradient hero), rather than coming from a separate model run. So the before/after gap is bigger than you'd see against a typical model's output. They show what the checker catches, not how often models produce it.
- **Formats.** The skill follows the [Agent Skills spec](https://agentskills.io/specification) and passes the reference validator (`skills-ref`). The plugin manifests pass `claude plugin validate`, with one warning: there is no plugin icon yet. The CLI lives in `cli/`, not `bin/`, because [claude.ai and Cowork don't install a plugin with a top-level `bin/` folder](https://code.claude.com/docs/en/plugins-reference#standard-layout); installing the plugin through claude.ai or Cowork hasn't been tried. Cursor's skills page (cursor.com/docs/context/skills) couldn't be fetched while building this, so the Cursor install path comes from the [`npx skills` agent table](https://github.com/vercel-labs/skills/blob/main/docs/agents.md) and is untested.
- **Node 22+.** CI runs Node 22 and 24 on Linux and macOS; Windows is untested.
- **No network calls** apart from loading the page you point it at, and any hosts you allow for it, which app-taste fetches itself (never at a local address you didn't type). No telemetry.

## Licence

MIT. See [LICENSE](LICENSE).
