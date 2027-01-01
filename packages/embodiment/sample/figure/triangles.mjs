/** Delaunay triangles between points of a plane, each running counterclockwise. Points are [x, y]. */
export function triangulate(points) {
  const far = 1000;
  const all = [...points, [-far, -far], [far, -far], [0, far]];
  const round = (a, b, c) => {
    const [[ax, ay], [bx, by], [cx, cy]] = [all[a], all[b], all[c]];
    const twice = 2 * ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
    const [b2, c2] = [(bx - ax) ** 2 + (by - ay) ** 2, (cx - ax) ** 2 + (cy - ay) ** 2];
    const [x, y] = [((cy - ay) * b2 - (by - ay) * c2) / twice, ((bx - ax) * c2 - (cx - ax) * b2) / twice];
    return { a, b, c, x: ax + x, y: ay + y, r2: x * x + y * y };
  };
  let triangles = [round(points.length, points.length + 1, points.length + 2)];
  points.forEach(([x, y], at) => {
    const edges = new Map();
    triangles = triangles.filter(({ a, b, c, x: mx, y: my, r2 }) => {
      if ((x - mx) ** 2 + (y - my) ** 2 >= r2) return true;
      for (const [from, to] of [[a, b], [b, c], [c, a]]) {
        // An edge between two triangles that both go is gone as well.
        const back = to * all.length + from;
        if (edges.has(back)) edges.delete(back); else edges.set(from * all.length + to, [from, to]);
      }
      return false;
    });
    for (const [from, to] of edges.values()) triangles.push(round(from, to, at));
  });
  return triangles.filter(({ a, b, c }) => Math.max(a, b, c) < points.length).map(({ a, b, c }) => [a, b, c]);
}
