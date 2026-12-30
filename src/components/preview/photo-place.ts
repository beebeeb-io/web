// Where a zoomed-in photo stands: its middle point moves only as far as the picture still covers the room.

export interface Point {
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

export function placeWithin(
  at: Point,
  photo: Size,
  room: Size,
  zoom: number,
  rotation: number,
): Point {
  if (zoom <= 1) return { x: 0, y: 0 }
  const quarterTurn = rotation % 180 !== 0
  const width = quarterTurn ? photo.height : photo.width
  const height = quarterTurn ? photo.width : photo.height
  const maxX = Math.max(0, (width * zoom - room.width) / 2)
  const maxY = Math.max(0, (height * zoom - room.height) / 2)
  return {
    x: Math.min(maxX, Math.max(-maxX, at.x)),
    y: Math.min(maxY, Math.max(-maxY, at.y)),
  }
}
