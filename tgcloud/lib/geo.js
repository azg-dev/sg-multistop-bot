// Pure geo + stop-ordering helpers. No platform imports, so these also run
// under plain Node for the offline tests.
//
// Ordering approach: nearest neighbor for a first tour, then local search.
// 2-opt is used for symmetric costs (straight-line distance); relocate
// (node-reinsertion) is used for asymmetric costs (directed travel-time
// matrices), where reversing a segment the way 2-opt does would be wrong.

export function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function coordMatrix(points) {
  const n = points.length;
  const m = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = haversineM(points[i].lat, points[i].lon, points[j].lat, points[j].lon);
      m[i][j] = d;
      m[j][i] = d;
    }
  }
  return m;
}

export function pathCost(order, matrix, { roundtrip = false } = {}) {
  let c = 0;
  for (let k = 0; k + 1 < order.length; k++) c += matrix[order[k]][order[k + 1]];
  if (roundtrip && order.length > 1) c += matrix[order[order.length - 1]][order[0]];
  return c;
}

// Greedy nearest neighbor. Stop 0 stays the start.
export function nearestNeighbor(matrix) {
  const n = matrix.length;
  if (n <= 2) return Array.from({ length: n }, (_, i) => i);
  const used = new Array(n).fill(false);
  const order = [0];
  used[0] = true;
  for (let k = 1; k < n; k++) {
    const last = order[order.length - 1];
    let best = -1;
    let bestD = Infinity;
    for (let j = 0; j < n; j++) {
      if (!used[j] && matrix[last][j] < bestD) {
        bestD = matrix[last][j];
        best = j;
      }
    }
    order.push(best);
    used[best] = true;
  }
  return order;
}

// 2-opt local search. Exact deltas only hold for symmetric costs, so use this
// with geographic distances, not directed travel times. Stop 0 stays first.
export function twoOpt(order, matrix, { roundtrip = false, maxPasses = 50 } = {}) {
  const n = order.length;
  if (n < 4) return order.slice();
  const o = order.slice();
  let improved = true;
  let passes = 0;
  while (improved && passes < maxPasses) {
    improved = false;
    passes++;
    for (let i = 1; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = o[i - 1];
        const b = o[i];
        const c = o[j];
        const d = j + 1 < n ? o[j + 1] : null;
        const removed = matrix[a][b] + (d !== null ? matrix[c][d] : roundtrip ? matrix[c][o[0]] : 0);
        const added = matrix[a][c] + (d !== null ? matrix[b][d] : roundtrip ? matrix[b][o[0]] : 0);
        if (added < removed - 1e-9) {
          let lo = i;
          let hi = j;
          while (lo < hi) {
            const t = o[lo];
            o[lo] = o[hi];
            o[hi] = t;
            lo++;
            hi--;
          }
          improved = true;
        }
      }
    }
  }
  return o;
}

// Relocate local search: move each stop to its cheapest position. Valid for
// asymmetric (directed) costs. Stop 0 stays first.
export function relocate(order, matrix, { roundtrip = false, maxPasses = 30 } = {}) {
  const o = order.slice();
  if (o.length < 3) return o;
  let improved = true;
  let passes = 0;
  while (improved && passes < maxPasses) {
    improved = false;
    passes++;
    for (let p = 1; p < o.length; p++) {
      const node = o[p];
      const rest = o.slice(0, p).concat(o.slice(p + 1));
      const baseCost = pathCost(o, matrix, { roundtrip });
      let bestQ = -1;
      let bestCost = baseCost;
      for (let q = 1; q <= rest.length; q++) {
        const cand = rest.slice(0, q).concat([node], rest.slice(q));
        const c = pathCost(cand, matrix, { roundtrip });
        if (c < bestCost - 1e-9) {
          bestCost = c;
          bestQ = q;
        }
      }
      if (bestQ >= 0) {
        const cand = rest.slice(0, bestQ).concat([node], rest.slice(bestQ));
        o.length = 0;
        o.push(...cand);
        improved = true;
      }
    }
  }
  return o;
}

// Geographic ordering: haversine matrix + NN + 2-opt.
export function orderByCoords(points, opts = {}) {
  const matrix = coordMatrix(points);
  const order = twoOpt(nearestNeighbor(matrix), matrix, opts);
  return { order, matrix };
}

// Travel-time ordering: directed matrix + NN + relocate.
export function orderByCost(matrix, opts = {}) {
  return relocate(nearestNeighbor(matrix), matrix, opts);
}
