# The website's UI

Dark, quiet, one accent colour. Five screens, driven by one state machine.

## Screens

`src/lib/screen.ts` works out which screen to show from the two server
streams, so the page can never disagree with the server:

upload → analyzing → results → deploying → live

| Screen | File | Fed by |
|---|---|---|
| Upload | `src/screens/UploadScreen.tsx` | the file picker, drag and drop, sample chips |
| Analyzing | `src/screens/AnalyzingScreen.tsx` | `step`, `explanation_delta` events |
| Results | `src/screens/ResultsScreen.tsx` | the `plan` event (two looks, picked by `readiness.verdict`) |
| Deploying | `src/screens/DeployingScreen.tsx` | `deploy_event`, `stage`, `log`, `diagnosis`, `summary` |
| Live | `src/screens/LiveScreen.tsx` | the finished deployment |

The stream hooks are unchanged in purpose: `src/lib/analysis.ts` and
`src/lib/deployment.ts`.

## Tokens

Every colour, font, radius and animation is in the `@theme` block of
`src/index.css`. Components only use the names, for example `bg-surface-1`,
`text-muted`, `border-line`, `rounded-card`. There is no hex in any component.

| Token | Used for |
|---|---|
| `bg`, `surface-1`, `surface-2` | page, cards, rows inside cards |
| `line`, `line-strong` | every 1px border |
| `text`, `muted`, `dim` | three levels of text |
| `accent` | the one action, OK, live |
| `warn-*` | warnings (amber) |
| `bad-*` | blockers and errors (coral) |
| `ink`, `ink-muted`, `ink-line` | text and lines on the off-white verdict card |

**To change the accent colour**, edit one line in `src/index.css`:

```css
--color-accent: #c9f26b;
```

Fonts: Geist (UI), Geist Mono (labels, files, commands, numbers), Instrument
Serif italic only for the accent word "live".

## Components (`src/components/ui/`)

| Component | What it is |
|---|---|
| `Button`, `ButtonLink` | `primary` (lime), `ghost` (bordered), `inverse` (ink on off-white) |
| `Chip`, `LiveDot` | `ok`, `warn`, `bad`, `neutral`, `ink` |
| `Card`, `CardTitle`, `Eyebrow` | dark card, or `inverse` off-white card |
| `Stepper` | Upload / Check / Deploy / Live |
| `ScoreRing` | the readiness score, fills on appear |
| `StepRow`, `StepMark`, `Spinner` | done, active, pending, failed |
| `DiffBlock`, `CodeBlock` | red "−" and lime "+" lines; commands |
| `Tabs` | arrow keys, Home and End move between tabs |
| `Collapsible` | a row that opens; a real button with `aria-expanded` |
| `OrbitLoader` | the analyzing animation |
| `TypingText` | streamed text with a blinking caret |
| `CopyButton` | says "Copied" for a moment |

## Rules

- No gradients (except the shimmer on "Reading your code…"), blur, glow,
  shadows or emoji.
- Hover changes border colour only.
- Every animation stops under `prefers-reduced-motion`.
- Focus ring: 2px lime, 3px offset.
- All server text (logs, AI text, file names) is rendered as plain text.
- Screens fit the window with no page scroll at 1024×760 and up; smaller
  windows scroll instead of cutting content off (`fit:` variant).

## Development

- `?kit=1` shows every component; `?kit=upload`, `analyzing`, `ready`,
  `broken`, `running`, `failed`, `live` show each screen with real analyzer
  output from `src/dev/fixtures/`. Development only: none of it is in a build.
- `VITE_MOCK_UI=true` shows the "Apply fixes" buttons, which have no server
  endpoint yet. Without it they are replaced by "Copy the fix".
- The "Try one" samples are zipped in the browser from `test-projects/`.
