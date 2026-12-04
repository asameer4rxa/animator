# Animator

**Live app: https://asameer4rxa.github.io/animator/**

Animator is a web app for program-generated drawings. You write a `draw`
function in a small Gleam-like language, and the app runs it and animates the
lines it returns, path by path. It is my project for CS 61A (Fall 2026), built
with [Gleam](https://gleam.run/) and [Lustre](https://lustre.build/), and
compiled to JavaScript so that it runs entirely in the browser.

It also includes **DEAD ZONE**, a top-down zombie-survival game played on your
drawing: every path you draw becomes a wall.

## Using the animator

- **Write code** in the editor on the left. Your `draw(shape_slider: Int)`
  function returns a `List(Path)`. Every keystroke re-runs it, and the drawing
  animates again from the start. Open **Built-ins** under the editor for the
  available functions (`Point`, `Line`, `Path`, `random`, `abs`, and `list.map`,
  `list.filter`, `list.append`, `list.length`, `list.flatten`).
- **Errors** are shown in a red banner over the canvas. The last drawing that
  worked stays on screen until your code works again.
- **shape_slider** (0 to 100) is the value passed to `draw`, so a drawing can
  change shape as you drag it.
- **speed** sets the animation speed from −3× to 3×. Negative speeds play the
  drawing backward, and 0 pauses it.
- **drawing** switches between saved drawings. It starts with the course's four
  examples (`fan`, `square_spiral`, `string_art` and `tree`) plus my `arena`,
  and **New drawing…** asks for a name and creates one. Drawings are saved in your browser's
  localStorage, so reloading the page keeps your code and the open drawing.

A drawing that draws one line from the centre:

```gleam
fn draw(shape_slider: Int) -> List(Path) {
  [Path(Line(Point(0, 0), Point(100, 100)), 0, 10, 2)]
}
```

The canvas runs from −500 to 500 in both directions, with (0, 0) in the centre
and y growing downward. `Path(shape, start, end, thickness)` draws its shape
between times `start` and `end`, in tenths of a second.

For a bigger example, choose **arena** in the drawing menu (its code is also in
[drawings/arena.gleam](drawings/arena.gleam)). It draws square rings with a
doorway in each. `shape_slider` adds rings and turns the doorways, and it makes
a good DEAD ZONE map.

## DEAD ZONE

Click **▶ PLAY DEAD ZONE** under the sliders to play on the open drawing.
Changing the drawing while you play (its code, the shape slider, or another
drawing) ends the run, because the map changed.

| Key | Action |
| --- | --- |
| WASD / arrow keys | Move |
| Shift | Sprint (uses stamina) |
| M | Mute or unmute sound |
| C | Turn the CRT scanlines on or off |
| R | Restart (on the Game Over screen) |
| Q / Esc | Quit back to the animator |
| type `faster` | Cheat: 3× fire rate and unlimited ammo until you stop the game |

- Your gun fires by itself at the nearest zombie you can see. Walls block both
  bullets and line of sight, and there is no reload: ammo only runs out.
- **Walkers** come in slow clusters, **sprinters** rush you when they're close,
  and **brutes** are tough, hit hard, drop extra XP and burst when they die.
  Zombies find their way around your walls.
- Zombies drop XP gems that are pulled toward you. Filling the XP bar levels
  you up with a random perk. **Reach level 10 to win.**
- Kills drop ammo, medkits, armor and speed boosts. Crates around the map hold
  gears, supplies, and timed special weapons: spray fire and 360 fire.
- The longer you survive, and the more gears you collect, the faster zombies
  spawn and the tougher they get.

All of the game's graphics are drawn with the Canvas API and all of its sounds
are synthesized with the Web Audio API, so it uses no image or audio files.
See [extension.txt](extension.txt) for the full design.

## Running it locally

You need [Gleam](https://gleam.run/getting-started/installing/) 1.14 or later.

```sh
gleam dev     # build and serve the app at http://localhost:8000
gleam build   # compile to build/dev/javascript
```

`index.html` loads the compiled app from `build/dev/javascript/animator/app.mjs`.

## Project layout

| Path | What it is |
| --- | --- |
| `src/app.gleam` | The app: model, update, and view |
| `src/parser.gleam`, `src/evaluator.gleam`, `src/builtins.gleam` | Parsing and running `draw` functions |
| `src/drawing.gleam`, `src/render.gleam`, `src/canvas.mjs` | Turning paths into the animation on the canvas |
| `src/editor.gleam`, `src/editor_ffi.mjs` | The CodeMirror code editor and the built-ins reference |
| `src/data.gleam`, `src/data_ffi.mjs` | The library of saved drawings, kept in localStorage |
| `src/examples.gleam` | The course's example drawings |
| `src/extra_drawings.gleam` | My added starting drawings (`arena`) |
| `drawings/arena.gleam` | The arena drawing's code, on its own |
| `src/game.gleam`, `src/game_ffi.mjs` | The DEAD ZONE game |
| `index.html`, `animator.css` | The page and its styles |
| `.github/workflows/pages.yml` | Builds the app and publishes it to GitHub Pages on every push to `main` |
