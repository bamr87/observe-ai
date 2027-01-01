import { useEffect, type RefObject } from 'react'

/** Highlight rendered text without changing row heights or editing the underlying data. */
export function useSearchHighlights(
  ref: RefObject<HTMLDivElement | null>,
  search: string,
  ready: boolean,
) {
  useEffect(() => {
    const root = ref.current
    const term = search.trim()
    if (
      !root ||
      !term ||
      !ready ||
      typeof CSS === 'undefined' ||
      !CSS.highlights ||
      typeof Highlight === 'undefined'
    )
      return
    const expression = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
    const name = 'observe-search'
    let frame = 0
    const paint = () => {
      const hits = new Highlight()
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      let node: Node | null
      while ((node = walker.nextNode()) && hits.size < 1500) {
        for (const match of (node.textContent ?? '').matchAll(expression)) {
          const range = new Range()
          range.setStart(node, match.index)
          range.setEnd(node, match.index + match[0].length)
          hits.add(range)
          if (hits.size >= 1500) break
        }
      }
      CSS.highlights.set(name, hits)
    }
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(paint)
    })
    observer.observe(root, { subtree: true, childList: true, characterData: true })
    paint()
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      CSS.highlights.delete(name)
    }
  }, [ref, search, ready])
}
