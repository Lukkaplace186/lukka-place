/**
 * Which section of a long page is being read (components/listings/
 * ListingSectionNav.js): the last section whose top has passed `line` (px
 * from the viewport top), else the first. Measured from positions, so a quick
 * fling that crosses a section between two frames still lands on the right
 * one. `tops` is [{ id, top }] in page order.
 */
export function activeSectionId(tops, line) {
  let current = tops[0]?.id || null;
  for (const { id, top } of tops) {
    if (top <= line) current = id;
  }
  return current;
}
