// Sanity check for the shop pagination page-number logic copied from
// src/app/shop/page.tsx. Run: node scripts/test-pagination-logic.mjs
function pageList(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
  const keep = new Set()
  const add = (n) => { if (n >= 1 && n <= total) keep.add(n) }
  add(1); add(2)
  add(current - 1); add(current); add(current + 1)
  add(total - 1); add(total)
  const sorted = [...keep].sort((a, b) => a - b)
  const out = []
  let prev = 0
  for (const n of sorted) {
    if (n - prev > 1) out.push('gap')
    out.push(n)
    prev = n
  }
  return out
}

const cases = [
  [1, 1], [1, 5], [3, 7], [1, 8], [4, 12], [6, 12], [10, 12], [1, 20], [10, 20], [20, 20], [2, 9],
]
let ok = true
for (const [c, t] of cases) {
  const out = pageList(c, t)
  // invariants: contains current, first and last page; no adjacent gaps
  const nums = out.filter((x) => typeof x === 'number')
  const hasFirst = nums.includes(1)
  const hasLast = nums.includes(t)
  const hasCurrent = nums.includes(c)
  let noAdjacentGaps = true
  for (let i = 1; i < out.length; i++) if (out[i] === 'gap' && out[i - 1] === 'gap') noAdjacentGaps = false
  const pass = hasFirst && hasLast && hasCurrent && noAdjacentGaps
  if (!pass) ok = false
  console.log(`pageList(${c}, ${t}) ->`, JSON.stringify(out), pass ? 'PASS' : 'FAIL')
}
console.log(ok ? 'ALL PASS' : 'FAILURES PRESENT')
process.exit(ok ? 0 : 1)
