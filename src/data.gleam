//// The library of saved drawings. A drawing is a name and the source of its draw
//// function.

import examples
import extra_drawings
import gleam/dynamic/decode
import gleam/json
import gleam/list
import gleam/result
import gleam/string

// ── The library ───────────────────────────────────────────────────────────────

pub type Drawing {
  Drawing(name: String, source: String)
}

/// Every saved drawing, in the order they appear in the drop-down menu, and the
/// name of the one that is open. The open drawing is always one of drawings.
pub type Library {
  Library(drawings: List(Drawing), open: String)
}

/// The code a newly created drawing starts with.
pub const new_drawing_source =
  "fn draw(shape_slider: Int) -> List(Path) {
  [Path(Line(Point(0, 0), Point(100, 100)), 0, 10, 2)]
}
"

/// The drawings every library starts with: the course's examples.all, then
/// extra_drawings.all.
pub fn starting_drawings() -> List(Drawing) {
  list.append(examples.all, extra_drawings.all)
  |> list.map(fn(entry) { Drawing(entry.0, entry.1) })
}

/// The library a browser with nothing saved starts with: the starting drawings,
/// with the first example open.
pub fn examples_library() -> Library {
  let drawings = starting_drawings()
  case drawings {
    [first, ..] -> Library(drawings, first.name)
    // examples.all is never empty, but keep the library valid if it were.
    [] -> Library([Drawing("untitled", new_drawing_source)], "untitled")
  }
}

/// The drawing that is open.
pub fn open_drawing(library: Library) -> Drawing {
  case list.find(library.drawings, fn(d) { d.name == library.open }) {
    Ok(drawing) -> drawing
    // Unreachable for a valid library; fall back to the first drawing.
    Error(Nil) -> result.unwrap(list.first(library.drawings), Drawing("", ""))
  }
}

/// Open the drawing called name. A name not in the library changes nothing.
pub fn open(library: Library, name: String) -> Library {
  case list.any(library.drawings, fn(d) { d.name == name }) {
    True -> Library(..library, open: name)
    False -> library
  }
}

/// Replace the open drawing's source.
pub fn set_source(library: Library, source: String) -> Library {
  let drawings =
    list.map(library.drawings, fn(d) {
      case d.name == library.open {
        True -> Drawing(..d, source: source)
        False -> d
      }
    })
  Library(..library, drawings: drawings)
}

/// Add a drawing called name (ignoring surrounding spaces) starting with
/// new_drawing_source, and open it. A blank name changes nothing, and a name
/// already in the library opens that drawing rather than replacing it.
pub fn create(library: Library, name: String) -> Library {
  let name = string.trim(name)
  case name, list.any(library.drawings, fn(d) { d.name == name }) {
    "", _ -> library
    _, True -> open(library, name)
    _, False ->
      Library(
        drawings: list.append(library.drawings, [
          Drawing(name, new_drawing_source),
        ]),
        open: name,
      )
  }
}

// ── Saving and loading ────────────────────────────────────────────────────────

/// The one localStorage key that holds the whole library.
pub const storage_key = "animator-library"

/// The library saved in localStorage, or examples_library() if nothing usable is
/// saved there. A saved library gets any starting drawing it doesn't have yet,
/// so drawings added to the app later reach browsers that visited before.
pub fn load() -> Library {
  case storage_get(storage_key) |> result.try(from_json) {
    Ok(library) -> add_missing_starting_drawings(library)
    Error(Nil) -> examples_library()
  }
}

/// Append each starting drawing whose name isn't in the library. A drawing the
/// user already has under that name is left as it is.
pub fn add_missing_starting_drawings(library: Library) -> Library {
  let missing =
    list.filter(starting_drawings(), fn(start) {
      !list.any(library.drawings, fn(d) { d.name == start.name })
    })
  Library(..library, drawings: list.append(library.drawings, missing))
}

/// Save the library to localStorage, replacing what was there.
pub fn save(library: Library) -> Nil {
  storage_set(storage_key, to_json(library))
}

/// The library as JSON text. Each drawing's source is stored as a JSON string,
/// so what the user typed appears in it (with quotes, backslashes and line
/// breaks escaped).
pub fn to_json(library: Library) -> String {
  json.object([
    #("open", json.string(library.open)),
    #(
      "drawings",
      json.array(library.drawings, fn(d) {
        json.object([
          #("name", json.string(d.name)),
          #("source", json.string(d.source)),
        ])
      }),
    ),
  ])
  |> json.to_string
}

/// Read a library written by to_json. Saved text that isn't a library, or a
/// library with no drawings, is an Error. If the open drawing is missing, the
/// first one opens instead.
pub fn from_json(text: String) -> Result(Library, Nil) {
  let drawing_decoder = {
    use name <- decode.field("name", decode.string)
    use source <- decode.field("source", decode.string)
    decode.success(Drawing(name, source))
  }
  let library_decoder = {
    use open <- decode.field("open", decode.string)
    use drawings <- decode.field("drawings", decode.list(drawing_decoder))
    decode.success(Library(drawings, open))
  }
  use library <- result.try(
    json.parse(text, library_decoder) |> result.replace_error(Nil),
  )
  case library.drawings {
    [] -> Error(Nil)
    [first, ..] ->
      case list.any(library.drawings, fn(d) { d.name == library.open }) {
        True -> Ok(library)
        False -> Ok(Library(..library, open: first.name))
      }
  }
}

// ── localStorage (data_ffi.mjs) ───────────────────────────────────────────────

/// The string stored in localStorage under key, or an Error if there isn't one.
@external(javascript, "./data_ffi.mjs", "storageGet")
pub fn storage_get(key: String) -> Result(String, Nil)

/// Store value in localStorage under key, replacing anything already there. If that
/// isn't possible, this logs the reason to the browser console.
@external(javascript, "./data_ffi.mjs", "storageSet")
pub fn storage_set(key: String, value: String) -> Nil

// ── The new-drawing prompt (data_ffi.mjs) ─────────────────────────────────────

/// Prompt the user to name a new drawing; "" (empty string) means they
/// cancelled or left it blank.
@external(javascript, "./data_ffi.mjs", "promptDrawingName")
pub fn prompt_drawing_name() -> String
