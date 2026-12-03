//// Animator -- an application for program-generated drawings.

import builtins
import data.{type Library}
import drawing
import editor
import errors
import game
import gleam/dynamic/decode
import gleam/float
import gleam/int
import gleam/list
import gleam/option.{type Option, None, Some}
import gleam/result
import gleam/string
import lustre
import lustre/attribute as attr
import lustre/effect.{type Effect}
import lustre/element.{type Element}
import lustre/element/html
import lustre/event
import parser
import render
import shape.{type Path}

/// Your app's public address, once you've deployed it in Problem 13, such as
/// "https://your-username.github.io/animator/".
pub const public_url = "https://asameer4rxa.github.io/animator/"

/// Set to True if you would like your app's URL included in the course gallery.
pub const include_app_in_gallery = False

/// A link to your video from Problem 14, which anyone with the link can watch.
pub const video_url =
  "https://drive.google.com/file/d/1tk-7Kfo055vi8MOpZLjku6l1Kl54X0D5/view"

/// Set to True if you would like your video included in the course gallery.
pub const include_video_in_gallery = False

// ── Model ──────────────────────────────────────────────────────────────────────

pub type Model {
  Model(
    // Every saved drawing, and which one is open. Saved to localStorage after
    // every change.
    library: Library,
    // The code in the editor: the open drawing's source.
    source: String,
    // Whether the code editor is shown.
    code_open: Bool,
    // Why the current code can't be drawn, if it can't. While this is Some, the
    // canvas keeps showing the last drawing that worked.
    error: Option(String),
    // The value passed to draw, in [0, 100].
    shape_slider: Int,
    // The animation's speed as a multiple of normal: negative plays backward.
    speed: Float,
    // Whether the zombie game is being played on the drawing.
    playing: Bool,
  )
}

// The stroke colour for every path.
const path_color = "#7fd1ff"

const initial_shape_slider = 50

// The speed slider's range, as multiples of normal speed.
const min_speed = -3.0

const max_speed = 3.0

pub type Msg {
  SetCode(String)

  // The drawing drop-down: a choice from the menu, and the name typed for a new
  // drawing ("" if the prompt was cancelled).
  ChooseDrawing(String)
  CreateDrawing(String)

  // Animation controls
  SetShapeSlider(Int)
  SetSpeed(Float)

  // The zombie game: start a run, or stop playing (from the button or from
  // quitting inside the game).
  StartGame
  StopGame

  // Layout controls
  ToggleCode
}

// ── Init ───────────────────────────────────────────────────────────────────────

pub fn init(_flags: Nil) -> #(Model, Effect(Msg)) {
  // Restore the library saved by a previous visit (or start with the examples),
  // with the same drawing open.
  let model =
    Model(
      library: data.load(),
      source: "",
      code_open: True,
      error: None,
      shape_slider: initial_shape_slider,
      speed: 1.0,
      playing: False,
    )
  let #(model, show) = show_open_drawing(model)
  #(
    model,
    effect.batch([
      // The animation starts at normal speed.
      effect.from(fn(_) { render.set_speed(1.0) }),
      show,
    ]),
  )
}

// Parse and evaluate a draw function at the given shape-slider value, returning
// the rendered paths on success, or a human-readable message on failure.
fn run_source(shape_slider: Int, source: String) -> Result(List(Path), String) {
  case parser.parse_program(source, builtins.global_frame()) {
    Error(msg) -> Error(msg)
    Ok(program) ->
      drawing.try_draw(shape_slider, program)
      // Convert Error(EvalError) to Error(String) with a useful error message.
      |> result.map_error(errors.error_message)
  }
}

// ── Update ─────────────────────────────────────────────────────────────────────

pub fn update(model: Model, msg: Msg) -> #(Model, Effect(Msg)) {
  case msg {
    ToggleCode -> #(Model(..model, code_open: !model.code_open), effect.none())

    // After each keystroke in the editor, save the code, evaluate it, and report
    // errors. Changed code animates again from its start.
    SetCode(text) -> {
      let library = data.set_source(model.library, text)
      let #(model, draw) =
        redraw(
          Model(..model, library: library, source: text),
          restart: text != model.source,
        )
      #(model, effect.batch([save(library), draw]))
    }

    // The last option in the menu makes a new drawing, after asking its name.
    ChooseDrawing(value) ->
      case value {
        "new" -> #(
          model,
          effect.from(fn(dispatch) {
            dispatch(CreateDrawing(data.prompt_drawing_name()))
          }),
        )
        _ -> {
          let name = string.drop_start(value, string.length(drawing_prefix))
          switch_to(model, data.open(model.library, name))
        }
      }

    // A cancelled prompt ("") leaves the library as it was.
    CreateDrawing(name) -> switch_to(model, data.create(model.library, name))

    // A new shape_slider value redraws without restarting the clock, so a
    // finished drawing reshapes in place while the slider is dragged.
    SetShapeSlider(value) ->
      redraw(Model(..model, shape_slider: value), restart: False)

    SetSpeed(rate) -> #(
      Model(..model, speed: rate),
      effect.from(fn(_) { render.set_speed(rate) }),
    )

    // The game reads its walls from the drawing (see show_paths), so changing
    // the drawing while playing ends the run.
    StartGame -> #(
      Model(..model, playing: True),
      effect.from(fn(dispatch) { game.start(fn() { dispatch(StopGame) }) }),
    )

    StopGame -> #(
      Model(..model, playing: False),
      effect.from(fn(_) { game.stop() }),
    )
  }
}

// Show paths on the animation canvas, and use them as the game's walls.
fn show_paths(paths: List(render.RenderPath)) -> Nil {
  render.set_drawing(paths)
  game.set_walls(paths)
}

fn save(library: Library) -> Effect(Msg) {
  effect.from(fn(_) { data.save(library) })
}

// Open library's open drawing (after a choice in the drop-down) and save it.
fn switch_to(model: Model, library: Library) -> #(Model, Effect(Msg)) {
  let #(model, show) = show_open_drawing(Model(..model, library: library))
  #(model, effect.batch([save(library), show]))
}

// Put the open drawing's code in the editor and animate it from its start. A
// drawing that doesn't parse or evaluate shows its error and draws nothing,
// rather than leaving the previous drawing on the canvas.
fn show_open_drawing(model: Model) -> #(Model, Effect(Msg)) {
  let source = data.open_drawing(model.library).source
  let model = Model(..model, source: source)
  let #(model, draw) = case run_source(model.shape_slider, source) {
    Ok(paths) -> #(Model(..model, error: None), animate(paths, restart: True))
    Error(msg) -> #(
      Model(..model, error: Some(msg)),
      effect.from(fn(_) {
        render.reset_clock()
        show_paths([])
      }),
    )
  }
  #(model, effect.batch([editor.mount(source, SetCode), draw]))
}

// Run the model's code at its shape_slider value. On success, send the paths to
// the canvas; on failure (parse or evaluation), show the error and leave the
// last working drawing on the canvas.
fn redraw(model: Model, restart restart: Bool) -> #(Model, Effect(Msg)) {
  case run_source(model.shape_slider, model.source) {
    Ok(paths) -> #(Model(..model, error: None), animate(paths, restart:))
    Error(msg) -> #(Model(..model, error: Some(msg)), effect.none())
  }
}

// Send paths to the canvas. set_drawing keeps the animation's current time, so
// a drawing that replaces a finished one would appear complete at once;
// resetting the clock first makes changed code play again from an empty
// canvas. The canvas stops by itself once the last path finishes.
fn animate(paths: List(Path), restart restart: Bool) -> Effect(Msg) {
  effect.from(fn(_) {
    case restart {
      True -> render.reset_clock()
      False -> Nil
    }
    paths
    |> list.map(render.render_path(_, path_color))
    |> show_paths
  })
}

// ── View ──────────────────────────────────────────────────────────────────
//
// Two side-by-side panes: the code editor on the left and its rendered output on
// the right. The code column can be hidden to expand the right pane.

pub fn view(model: Model) -> Element(Msg) {
  let app_class = case model.code_open {
    True -> "app"
    False -> "app code-hidden"
  }
  // The code column still exists even when hidden (CSS collapses it) so the
  // mounted CodeMirror editor keeps its state across show/hide.
  html.div([attr.class(app_class)], [
    html.div([attr.class("code-col")], [
      editor.view_panel(ToggleCode),
    ]),
    view_anim(model),
  ])
}

fn view_anim(model: Model) -> Element(Msg) {
  html.div([attr.class("canvas-area")], [
    view_reveal_code(model),
    // canvas.mjs draws here directly, outside Lustre's virtual DOM.
    html.canvas([attr.id("animation-canvas"), attr.class("canvas")]),
    // While playing, game.mjs draws the game here, over the animation.
    case model.playing {
      True -> html.canvas([attr.id("game-canvas"), attr.class("game-canvas")])
      False -> element.none()
    },
    view_controls(model),
    view_error(model.error),
  ])
}

// The drawing menu and the shape and speed sliders, overlaid on the top-right of
// the animation area.
fn view_controls(model: Model) -> Element(Msg) {
  html.div([attr.class("controls")], [
    view_drawing_select(model.library),
    view_slider(
      label: "shape_slider",
      readout: int.to_string(model.shape_slider),
      test_id: "shape-slider",
      min: "0",
      max: "100",
      step: "1",
      value: int.to_string(model.shape_slider),
      on_change: fn(text) { result.map(int.parse(text), SetShapeSlider) },
    ),
    view_slider(
      label: "speed",
      readout: float.to_string(model.speed) <> "×",
      test_id: "speed-slider",
      min: float.to_string(min_speed),
      max: float.to_string(max_speed),
      step: "0.1",
      value: float.to_string(model.speed),
      on_change: fn(text) { result.map(parse_number(text), SetSpeed) },
    ),
    view_game_button(model.playing),
  ])
}

fn view_game_button(playing: Bool) -> Element(Msg) {
  let #(label, msg, class) = case playing {
    False -> #("▶ PLAY DEAD ZONE", StartGame, "game-btn")
    True -> #("■ STOP GAME", StopGame, "game-btn playing")
  }
  html.button(
    [
      attr.class(class),
      attr.attribute(
        "title",
        "A zombie-survival game played on this drawing: its paths are walls",
      ),
      event.on_click(msg),
    ],
    [html.text(label)],
  )
}

// Each drawing's option value is drawing_prefix followed by its name, so that no
// name (even "new") can be mistaken for the "New drawing…" option.
const drawing_prefix = "drawing:"

// A drop-down of every saved drawing, with the open one selected, and a last
// option that creates a new drawing.
fn view_drawing_select(library: Library) -> Element(Msg) {
  let drawing_options =
    list.map(library.drawings, fn(d) {
      html.option(
        [
          attr.value(drawing_prefix <> d.name),
          attr.selected(d.name == library.open),
        ],
        d.name,
      )
    })
  html.label([attr.class("control")], [
    html.span([attr.class("control-label")], [html.text("drawing")]),
    html.select(
      [
        attr.class("control-select"),
        attr.attribute("data-test-id", "drawing-select"),
        attr.value(drawing_prefix <> library.open),
        event.on_change(ChooseDrawing),
      ],
      list.append(drawing_options, [
        html.option([attr.value("new")], "New drawing…"),
      ]),
    ),
  ])
}

fn view_slider(
  label label: String,
  readout readout: String,
  test_id test_id: String,
  min min: String,
  max max: String,
  step step: String,
  value value: String,
  on_change on_change: fn(String) -> Result(Msg, Nil),
) -> Element(Msg) {
  html.label([attr.class("control")], [
    html.span([attr.class("control-label")], [html.text(label)]),
    html.input([
      attr.type_("range"),
      attr.class("control-slider"),
      attr.attribute("data-test-id", test_id),
      attr.min(min),
      attr.max(max),
      attr.step(step),
      attr.value(value),
      // Ignore input that isn't a number (a range input always gives one).
      event.on("input", {
        use text <- decode.subfield(["target", "value"], decode.string)
        case on_change(text) {
          Ok(msg) -> decode.success(msg)
          Error(Nil) -> decode.failure(ToggleCode, "a number")
        }
      }),
    ]),
    html.span([attr.class("control-value")], [html.text(readout)]),
  ])
}

// A range input reports whole numbers without a decimal point ("1", not
// "1.0"), which float.parse rejects, so accept either form.
fn parse_number(text: String) -> Result(Float, Nil) {
  case float.parse(text) {
    Ok(x) -> Ok(x)
    Error(Nil) -> result.map(int.parse(text), int.to_float)
  }
}

// A banner over the bottom of the canvas explaining why the code can't be drawn.
fn view_error(error: Option(String)) -> Element(Msg) {
  case error {
    None -> element.none()
    Some(msg) ->
      html.div([attr.class("error-banner"), attr.role("alert")], [
        html.div([attr.class("error-title")], [
          html.text("Your code can't be drawn"),
        ]),
        html.pre([attr.class("error-message")], [html.text(msg)]),
      ])
  }
}

// The button that brings the code column back, overlaid on the top-left of the
// right pane. Nothing is rendered while the column is already showing (its own
// header holds the button that hides it).
fn view_reveal_code(model: Model) -> Element(Msg) {
  case model.code_open {
    True -> element.none()
    False ->
      html.button(
        [
          attr.class("icon-btn reveal-code"),
          attr.attribute("title", "Show code"),
          event.on_click(ToggleCode),
        ],
        [html.text("⟩")],
      )
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────

pub fn main() -> Nil {
  let app = lustre.application(init, update, view)
  let assert Ok(_) = lustre.start(app, "#app", Nil)
  Nil
}
