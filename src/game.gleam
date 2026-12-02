//// DEAD ZONE, a zombie-survival game played on the open drawing (game_ffi.mjs).
//// The drawing's paths are the walls. The game draws on the page's
//// `<canvas id="game-canvas">` element, outside Lustre's virtual DOM.

import render.{type RenderPath}

/// Start a run, or restart the one in progress. on_quit is called when the
/// player quits from inside the game.
@external(javascript, "./game_ffi.mjs", "startGame")
pub fn start(on_quit: fn() -> Nil) -> Nil

/// Stop the game loop and forget the run.
@external(javascript, "./game_ffi.mjs", "stopGame")
pub fn stop() -> Nil

/// Use these paths as the game's walls. If they differ from the current walls
/// while a run is in progress, the run ends ("the map changed").
@external(javascript, "./game_ffi.mjs", "setWalls")
pub fn set_walls(paths: List(RenderPath)) -> Nil
