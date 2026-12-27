'use strict';

// Calculate a tab-strip insertion from actual DOM rectangles. The shell and
// main process share this helper so a cross-window drop uses the same index
// and marker as an in-window drop.
function calculateTabDropTarget(geometry, options = {}) {
  if (!geometry || !geometry.point || !geometry.strip || !Array.isArray(geometry.tabs)) return null;
  const point = geometry.point;
  const strip = geometry.strip;
  const tabs = geometry.tabs;
  if (![point.x, point.y, strip.left, strip.right, strip.top, strip.bottom].every(Number.isFinite)) return null;
  if (point.x < strip.left || point.x > strip.right || point.y < strip.top || point.y > strip.bottom) return null;

  const visible = [];
  for (let index = 0; index < tabs.length; index += 1) {
    const tab = tabs[index];
    if (!tab || !Number.isFinite(tab.left) || !Number.isFinite(tab.right)) continue;
    const left = Math.max(tab.left, strip.left);
    const right = Math.min(tab.right, strip.right);
    if (right < left) continue;
    visible.push({ index, id: tab.id || '', left, right, middle: (left + right) / 2 });
  }

  let index = visible.length ? visible[visible.length - 1].index + 1 : 0;
  let found = false;
  for (const tab of visible) {
    if (point.x < tab.left) {
      index = tab.index;
      found = true;
      break;
    }
    if (point.x <= tab.right) {
      index = point.x < tab.middle ? tab.index : tab.index + 1;
      found = true;
      break;
    }
  }
  if (!found && visible.length === 0 && tabs.length) {
    // If every tab is clipped outside the strip, use the nearest edge rather
    // than accidentally inserting into the middle of the tab order.
    index = point.x < strip.left + (strip.right - strip.left) / 2 ? 0 : tabs.length;
  }

  const minIndex = Math.max(0, Math.min(Number.isFinite(options.minIndex) ? options.minIndex : 0, tabs.length));
  const maxIndex = Math.max(minIndex, Math.min(Number.isFinite(options.maxIndex) ? options.maxIndex : tabs.length, tabs.length));
  index = Math.max(minIndex, Math.min(maxIndex, index));

  let targetId = null;
  let after = false;
  if (tabs.length) {
    if (index >= tabs.length) {
      targetId = tabs[tabs.length - 1].id || '';
      after = true;
    } else {
      targetId = tabs[index].id || '';
    }
  }
  return { index, targetId, after };
}

module.exports = { calculateTabDropTarget };
