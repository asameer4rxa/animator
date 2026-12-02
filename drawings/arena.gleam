// arena: square rings with a doorway in each, drawn ring by ring.
// shape_slider adds rings (2 to 4) and turns the doorways. In DEAD ZONE, the
// player starts in the centre and zombies have to come in through the doors.
// To use it, choose "New drawing…" in the app and paste this code.

fn draw(shape_slider: Int) -> List(Path) {
  let rings = 2 + shape_slider / 34
  let turn = shape_slider / 25
  arena(1, rings, turn)
}

fn arena(i: Int, n: Int, turn: Int) -> List(Path) {
  case i > n {
    True -> []
    False -> list.append(ring(90 * i + 40, i, turn), arena(i + 1, n, turn))
  }
}

fn ring(s: Int, i: Int, turn: Int) -> List(Path) {
  let k = i + turn
  let door = k - 4 * { k / 4 }
  let t = { i - 1 } * 14
  list.flatten([
    side(0 - s, 0 - s, s, 0 - s, door == 0, t),
    side(s, 0 - s, s, s, door == 1, t + 3),
    side(s, s, 0 - s, s, door == 2, t + 6),
    side(0 - s, s, 0 - s, 0 - s, door == 3, t + 9),
  ])
}

fn side(ax: Int, ay: Int, bx: Int, by: Int, open: Bool, t: Int) -> List(Path) {
  case open {
    False -> [Path(Line(Point(ax, ay), Point(bx, by)), t, t + 3, 6)]
    True -> {
      let len = abs(bx - ax) + abs(by - ay)
      let mx = { ax + bx } / 2
      let my = { ay + by } / 2
      let dx = { bx - ax } * 50 / len
      let dy = { by - ay } * 50 / len
      [
        Path(Line(Point(ax, ay), Point(mx - dx, my - dy)), t, t + 3, 6),
        Path(Line(Point(mx + dx, my + dy), Point(bx, by)), t, t + 3, 6),
      ]
    }
  }
}
