# Rules for the window

These rules hold for every screen of `@kodel-ai/ui` (the web page of a node and the desktop app) and for every
session that changes one. They come from what a person ran into on a real node; extend them when a review finds a
new kind of problem. The visual reference (which product's look we follow) is still to be chosen.

## Doing the work

- A feature with a person-facing part is not done when only its node side is. If the window waits for later, say so
  in the commit and in the report, in those words, not as a line in a list.
- Before handing a screen over, open it in a browser against a node (a real one, or the fake one of the tests),
  walk the scenario as a person would, and look at the screenshot against these rules. The report shows the
  screenshot, not only the commits.
- Draw from the person's task, not from the API: start from what they want to get done on the screen, then see
  which calls it needs.

## Structure

- **One thing, one card.** Everything about one object (a plugin, a source, a connector, a secret) is in one card:
  what it is, whether it works, what it is allowed to do, its settings and its actions. Do not split an object over
  two sections, and do not lay objects out as a bulleted list.
- **The common first, the rare folded.** A setting that almost nobody changes (a GitHub Enterprise address) sits
  under "More settings", closed.
- **Making something is a few steps, not a bare form.** Each step asks one thing; the known choices come first
  (what kodel ships, what the project already has), the free-form one last.
- A list with nothing in it says what goes there and offers the action that adds the first one.

## Panels

What opens beside the centre (a task, a run, a file, a step, a workspace) opens in a panel right of it
(`panels.tsx`, `panels-model.ts`). The centre stays where it was.

- **A click in the centre or the left goes to the panel of its kind.** A task goes to the task panel, a run to the run
  panel, anything else to one view panel; another one of the same kind replaces what that panel shows. With ⇧ it opens
  in a new tab of that panel instead. A tab already open is shown, never opened twice.
- **A click inside a panel goes deeper in place.** The panel's head gets a ‹ back to what it showed before. With ⌘ (Ctrl)
  it opens in a new panel right after this one instead.
- **A new panel takes a column of its own when one fits, else it goes under the panel before it.** A column needs
  320 px, and the centre keeps 340. A new task panel is the first column, beside the centre. A column of three panels
  or more shows one at a time, with a switcher on top.
- **The layout is the person's.** A panel is dragged by its bar: to a side of another panel it becomes a column there,
  to the top or bottom half it goes above or below it, and where it lands is marked while dragging. The left edge of a
  column and the line between stacked panels are dragged to resize them. When the window gets narrower, the columns
  shrink, then the last ones stack; kodel never splits them back by itself.
- A tab is named by what it opened with. The head names what it shows now.
- Below 1000 px the panels lie over the centre.

## Phone

Below 760 px the workspace shows one screen at a time, after the Claude app; there are no tabs at the bottom.

- **The home is the board as a list, with the manager's input under it.** A row is two lines, the title and what it
  waits for, with no buttons: a decision is made where the task is read (its panel, the run's feed), not on the row.
- **☰ opens the left column as a menu over the whole screen:** the node first, then the projects, the places, the
  sessions. The bar on top names what the board shows and adds a task.
- **A panel covers the screen,** one at a time; the others are in its switcher. ‹ goes back, × closes it. Nothing is
  dragged or resized. Opening a run's feed from a panel closes the panels: the feed takes the screen.

## Forms

- Every field has a visible label in plain words. A placeholder is only an example of a value, never the label.
  Never show a raw key (`api_url`, `key_prefix`) as a field's name. A field's help (the manifest's description
  included) sits behind an (i) next to its name, shown on hover and on focus: it takes no room until asked for. What
  the person must read before acting (a warning, what happens next) stays visible.
- A control fills its column: no select or field of a fixed width with an empty stretch beside it.
- One Save per form, and it is enabled only when something changed. A disabled button says why it is disabled.
- Fill what can be known: a value from the project (its remote, its name), the usual default.
- An error appears next to the control that caused it, in words that say what to do.
- Use the shared controls (`ui.tsx`, the `.k-` classes of `app.css`): no unstyled native control, every select of a
  form the same width.

## Words

- The person's words, not the engine's: "Agent creates tasks", not "create policy: agent". A word the person uses
  themself (Autostart) is theirs, even when the engine uses it too.
- Ask only what the person decides. A value kodel can pick (a source's key prefix) is picked and shown, not asked.
- A right is a switch of what the agent may do, never a choice that can forbid the person their own work; the rare
  lock (a tracker kodel only reads) sits under "More settings".
- One line of description per section; the details behind a "?" or a link to the docs.
- A command of the terminal is never the only way: the window has a button for what it tells the person to do. A
  command may be shown as an alternative, in a fold.
- A state is a badge with a word and a color (Working, Off, Needs attention), not a version and a dot.

## State and errors

- A problem shows where the person looks: on the object it belongs to, and as a banner on the board with a button
  that leads to it. A long message wraps; it is never cut.
- What a person cannot see, they cannot fix: a sign-in that stopped working, a plugin that cannot read, a queue that
  is paused. Each has a visible state and the action that fixes it.

## Look

- Spacing, sizes and colors come from the variables of `app.css`. Important text is never small and grey.
- Long lines of a warning or a note wrap at the width of the card.
