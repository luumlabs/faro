/**
 * Hybrid retrieval & lightweight graph ranking over SQLite (zero external DB).
 *
 * - Reciprocal Rank Fusion (RRF, k=60) merges FTS5 BM25, cosine vector similarity,
 *   and recency rankings without brittle score normalization.
 * - Personalized PageRank (PPR, HippoRAG-inspired) expands high-scoring seed nodes
 *   across directed/undirected knowledge edges in < 2 ms in-memory for multi-hop recall.
 */

export interface WeightedEdge {
  from: string
  to: string
  weight: number
}

/** Merge multiple ordered ID lists (best-first) with Reciprocal Rank Fusion. */
export function reciprocalRankFusion(lists: readonly (readonly string[])[], k = 60): Map<string, number> {
  const scores = new Map<string, number>()
  for (const list of lists) {
    const seen = new Set<string>()
    for (let i = 0; i < list.length; i++) {
      const id = list[i]!
      if (seen.has(id)) continue
      seen.add(id)
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1))
    }
  }
  return scores
}

/**
 * Single-step Personalized PageRank over a personal knowledge graph.
 * Treats edges as bidirectional (with 0.7 reverse weight) so associative recall works
 * both from person → project and from project → person.
 */
export function personalizedPageRank(
  seeds: ReadonlyMap<string, number>,
  edges: readonly WeightedEdge[],
  opts: { alpha?: number; iterations?: number; reverseWeight?: number } = {},
): Map<string, number> {
  if (!seeds.size) return new Map()
  const alpha = opts.alpha ?? 0.55
  const iterations = opts.iterations ?? 12
  const reverseWeight = opts.reverseWeight ?? 0.7

  // Normalize seed distribution.
  let seedSum = 0
  for (const v of seeds.values()) if (v > 0) seedSum += v
  if (seedSum <= 0) return new Map()

  const personal = new Map<string, number>()
  const nodes = new Set<string>()
  for (const [id, v] of seeds) {
    if (v <= 0) continue
    personal.set(id, v / seedSum)
    nodes.add(id)
  }

  // Build adjacency lists.
  const out = new Map<string, { to: string; w: number }[]>()
  const addLink = (u: string, v: string, w: number) => {
    if (u === v || w <= 0) return
    nodes.add(u)
    nodes.add(v)
    let list = out.get(u)
    if (!list) {
      list = []
      out.set(u, list)
    }
    list.push({ to: v, w })
  }
  for (const e of edges) {
    addLink(e.from, e.to, e.weight)
    addLink(e.to, e.from, e.weight * reverseWeight)
  }

  // Precompute outgoing weight sums.
  const outWeight = new Map<string, number>()
  for (const [u, list] of out) {
    let sum = 0
    for (const item of list) sum += item.w
    outWeight.set(u, sum)
  }

  let rank = new Map<string, number>(personal)
  for (let iter = 0; iter < iterations; iter++) {
    const next = new Map<string, number>()
    let danglingMass = 0

    // Teleportation back to seeds.
    for (const [id, p] of personal) next.set(id, (1 - alpha) * p)

    for (const [u, r] of rank) {
      if (r <= 0) continue
      const list = out.get(u)
      const totalW = outWeight.get(u) ?? 0
      if (!list?.length || totalW <= 0) {
        danglingMass += r
        continue
      }
      for (const { to, w } of list) {
        next.set(to, (next.get(to) ?? 0) + alpha * r * (w / totalW))
      }
    }

    if (danglingMass > 0) {
      for (const [id, p] of personal) {
        next.set(id, (next.get(id) ?? 0) + alpha * danglingMass * p)
      }
    }
    rank = next
  }

  return rank
}
