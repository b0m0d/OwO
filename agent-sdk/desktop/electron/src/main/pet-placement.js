// 桌宠避让：工作台右上方是标题栏操作、页面主操作、任务中心首行待办和预览控制所在的位置。
// 桌宠停在这块区域时（拖动松手、工作台获得焦点、最大化或改变大小之后），把它移到区域
// 下方；窗口太矮时移到区域左侧。只计算位移，不读写窗口，便于在 Node 中验证。
"use strict";

const PROTECTED_TOP = 340; // 菜单栏 + 页面标题栏 + 工具栏 + 首行待办（DIP）
const PROTECTED_WIDTH_RATIO = 0.5;
const MARGIN = 16;

function validRect(rect) {
  return Boolean(rect) && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0;
}

/** 工作台窗口内需要保持可见的区域：右半边的顶部。 */
function protectedZone(windowBounds) {
  if (!validRect(windowBounds)) return null;
  const width = Math.round(windowBounds.width * PROTECTED_WIDTH_RATIO);
  return {
    x: windowBounds.x + windowBounds.width - width,
    y: windowBounds.y,
    width,
    height: Math.min(PROTECTED_TOP, windowBounds.height),
  };
}

function intersects(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/**
 * @param {{x:number,y:number,width:number,height:number}} content 桌宠形象在屏幕上的矩形
 * @param {{x:number,y:number,width:number,height:number}} windowBounds 工作台窗口矩形
 * @param {{x:number,y:number,width:number,height:number}} [area] 显示器工作区
 * @returns {{dx:number,dy:number}|null} 需要的位移；不遮挡时返回 null
 */
function avoidance(content, windowBounds, area) {
  const zone = protectedZone(windowBounds);
  if (!zone || !validRect(content) || !intersects(content, zone)) return null;
  const bounds = validRect(area) ? area : windowBounds;
  const belowY = zone.y + zone.height + MARGIN;
  if (belowY + content.height <= bounds.y + bounds.height - MARGIN) return { dx: 0, dy: belowY - content.y };
  const leftX = zone.x - MARGIN - content.width;
  if (leftX >= bounds.x + MARGIN) return { dx: leftX - content.x, dy: 0 };
  return null;
}

module.exports = { protectedZone, avoidance, PROTECTED_TOP, MARGIN };
