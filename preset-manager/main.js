/**
 * Preset Manager Extension for Zero
 * Handles button injection into the Extensions menu and full-screen tabbed panel.
 *
 * 子模块采用懒加载策略：仅在用户首次打开面板时并行加载，之后缓存复用。
 */

import { PresetManager, HistoryManager, UiStateManager } from '../qr-snapshot/state.js';
import { syncTheme } from './utils.js';
import { ThemeManager, BUILTIN_THEMES, applyScrollbarVisibility } from './theme.js';
import { WindowManager } from './window.js';

// ── 懒加载缓存 ──────────────────────────────────────────────────────────────
let _contrast = null;
let _stitch   = null;
let _manage   = null;
let _checker  = null;
let _editor   = null;
let _regex    = null;
let _modulesLoaded = false;

// ── 选项卡渲染缓存（避免切换 Tab 重复渲染 DOM） ──────────────────────────────
export const renderedTabs = new Set();

// ── 预设列表缓存（避免切 Tab 重复拉取）──────────────────────────────────────
let _presetsListCache = null;
let _presetsLastFetch  = 0;
const PRESETS_CACHE_TTL = 60000; // 60 秒内跳过重复拉取

// ui-manage.js 写操作完成后，通过事件通知缓存失效
window.addEventListener('zero-presets-list-changed', () => { _presetsLastFetch = 0; });

/** 供外部模块主动失效缓存（如批量导入/删除后） */
export function invalidatePresetsCache() { _presetsLastFetch = 0; }

export function applyAvoidStatusbar() {
    try {
        const avoid = UiStateManager.get().avoidStatusbar !== false;
        if (avoid) {
            $('body').addClass('zero-avoid-statusbar');
        } else {
            $('body').removeClass('zero-avoid-statusbar');
        }
    } catch (e) {
        console.error('[Zero] Failed to apply statusbar avoidance:', e);
    }
}

async function loadModules() {
    if (_modulesLoaded) return;
    [_contrast, _stitch, _manage, _checker, _editor, _regex] = await Promise.all([
        import('./contrast.js'),
        import('./stitch.js'),
        import('./manage.js'),
        import('./checker.js'),
        import('./editor.js'),
        import('./regex-tab.js'),
    ]);
    _modulesLoaded = true;
}
// Pre-warm submodules in background on script load
loadModules().catch(() => {});

const PANEL_ID = 'zero-preset-manager-panel';
const BTN_ID = 'zero-preset-manager-btn';

export async function getPresetsList(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && _presetsListCache && (now - _presetsLastFetch) < PRESETS_CACHE_TTL) {
        return _presetsListCache;
    }
    PresetManager.invalidate();
    const list = await PresetManager.listNames();
    _presetsListCache = list;
    _presetsLastFetch = now;
    return list;
}

export async function populatePresetSelects() {
    try {
        const list = await getPresetsList();
        const $selectA = $('#contrast-preset-a');
        const $selectB = $('#contrast-preset-b');
        const $stitchA = $('#stitch-preset-source');
        const $stitchB = $('#stitch-preset-target');
        const $checkS = $('#check-preset-select');
        
        const normalNames = list.names.filter(n => !n.startsWith('★'));
        const favNames = list.names.filter(n => n.startsWith('★'));

        const buildOptionsHtml = (placeholderText = '-- 请选择预设 --') => {
            let html = `<option value="">${placeholderText}</option>`;
            if (normalNames.length > 0) {
                html += `<optgroup label="📂 我的预设">`;
                normalNames.forEach(name => {
                    html += `<option value="${name}">${name}</option>`;
                });
                html += `</optgroup>`;
            }
            if (favNames.length > 0) {
                html += `<optgroup label="⭐ 我的收藏夹">`;
                favNames.forEach(name => {
                    const displayName = name.slice(1);
                    html += `<option value="${name}">${displayName}</option>`;
                });
                html += `</optgroup>`;
            }
            return html;
        };

        $selectA.html(buildOptionsHtml('-- 请选择对比预设 A --'));
        $selectB.html(buildOptionsHtml('-- 请选择对比预设 B --'));
        $stitchA.html(buildOptionsHtml('-- 请选择源预设 A --'));
        $stitchB.html(buildOptionsHtml('-- 请选择目标预设 B --'));
        $checkS.html(buildOptionsHtml('-- 请选择自查预设 --'));

        if (_contrast) _contrast.pruneManualLinks(list.names);
        if (_regex) _regex.populateRegexSelects(list);
        
        const lastA = localStorage.getItem('zero_last_a');
        const lastB = localStorage.getItem('zero_last_b');
        const lastStitchA = localStorage.getItem('zero_last_stitch_a');
        const lastStitchB = localStorage.getItem('zero_last_stitch_b');
        const lastCheck = localStorage.getItem('zero_last_check_preset');
        
        if (lastA && list.names.includes(lastA)) $selectA.val(lastA); else $selectA.val('');
        if (lastB && list.names.includes(lastB)) $selectB.val(lastB); else $selectB.val('');
        
        if (lastStitchA && list.names.includes(lastStitchA)) $stitchA.val(lastStitchA); else $stitchA.val('');
        if (lastStitchB && list.names.includes(lastStitchB)) $stitchB.val(lastStitchB); else $stitchB.val('');
        
        if (lastCheck && list.names.includes(lastCheck)) $checkS.val(lastCheck); else $checkS.val('');
        
    } catch (e) {
        console.error('[Zero] Failed to populate presets:', e);
    }
}

/**
 * 预设管理面板滑动手势适配与优化
 * - 顶部导航栏 / 页面顶端左右轻扫：顺畅切换标签页
 * - 从顶部指示条 / 导航栏 / 内容顶端下滑：跟手阻尼下拉关闭面板（严格防与列表滚动冲突）
 */
function setupPanelSwipeGestures(panelEl) {
    if (!panelEl) return;

    // Helper: find closest scrollable container for accurate top detection
    const findScrollParent = (startNode, boundary) => {
        let node = startNode;
        while (node && node !== boundary && node !== document.body) {
            if (node.scrollHeight > node.clientHeight + 2) {
                const style = window.getComputedStyle(node);
                const overflowY = style.overflowY;
                if (overflowY === 'auto' || overflowY === 'scroll') {
                    return node;
                }
            }
            node = node.parentElement;
        }
        return null;
    };

    // Helper: switch tabs dynamically based on visible DOM tabs
    const switchTabRelative = (offset) => {
        const tabLinks = Array.from(panelEl.querySelectorAll('.zero-tab-link')).filter(el => el.offsetParent !== null);
        const activeLink = panelEl.querySelector('.zero-tab-link.active');
        const curIdx = tabLinks.indexOf(activeLink);
        if (curIdx === -1) return;
        const nextIdx = curIdx + offset;
        if (nextIdx >= 0 && nextIdx < tabLinks.length) {
            tabLinks[nextIdx].click();
            if (navigator.vibrate) { try { navigator.vibrate(12); } catch(e) {} }
        } else {
            // Edge haptic feedback
            if (navigator.vibrate) { try { navigator.vibrate(5); } catch(e) {} }
        }
    };

    let startX = 0, startY = 0, startTime = 0;
    let isTracking = false;
    let isDragging = false;
    let isSwipingTabs = false;
    let gestureDirection = null;
    let canPullDown = false;
    let activeScrollParent = null;

    const onTouchStart = (e) => {
        const state = UiStateManager.get();
        if (state.enableSwipeGestures === false) return;
        if (e.touches.length !== 1) return;
        const target = e.target;

        // Skip interactive form controls, sliders, color pickers, drag handles
        if (target.closest && target.closest('input, textarea, select, button, .zero-icon-btn, .zero-switch, .zero-slider, .zero-range, .zero-color-picker, [draggable="true"], .zero-group-mgr-drag, .dragging')) {
            return;
        }

        // On desktop floating window mode, header drag is reserved for repositioning
        const winSettings = WindowManager.getSettings();
        if (window.innerWidth >= 800 && winSettings.mode === 'floating') {
            return;
        }

        const t = e.touches[0];
        startX = t.clientX;
        startY = t.clientY;
        startTime = Date.now();
        isTracking = true;
        isDragging = false;
        isSwipingTabs = false;
        gestureDirection = null;

        const swipeAction = state.swipeDownAction || 'close';
        activeScrollParent = findScrollParent(target, panelEl);
        const isOnNav = !!(target.closest && target.closest('.zero-tabs-nav'));
        const isAtTop = !activeScrollParent || activeScrollParent.scrollTop <= 2;
        canPullDown = (swipeAction !== 'none') && (isOnNav || isAtTop);
    };

    const onTouchMove = (e) => {
        if (!isTracking || e.touches.length !== 1) return;
        const t = e.touches[0];
        const dx = t.clientX - startX;
        const dy = t.clientY - startY;
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);

        if (!gestureDirection) {
            if (absX < 8 && absY < 8) return;

            if (absY > absX) {
                const swipeAction = UiStateManager.get().swipeDownAction || 'close';
                if (swipeAction === 'none') {
                    isTracking = false;
                    return;
                }
                // If user is scrolled down in a sub-list, check live scrollTop
                if (activeScrollParent && activeScrollParent.scrollTop > 2) {
                    canPullDown = false;
                }
                if (dy > 0 && canPullDown) {
                    gestureDirection = 'vertical';
                    isDragging = true;
                } else {
                    // Regular native list scrolling
                    isTracking = false;
                    return;
                }
            } else if (absX > absY * 1.3) {
                gestureDirection = 'horizontal';
                isSwipingTabs = true;
            } else {
                isTracking = false;
                return;
            }
        }

        if (isDragging) {
            if (e.cancelable) e.preventDefault();
            // Elastic damping formula
            const rawY = Math.max(0, dy);
            const dampedY = rawY <= 80 ? rawY : 80 + Math.pow(rawY - 80, 0.85) * 1.5;
            panelEl.style.transition = 'none';
            panelEl.style.transform = `translate3d(0, ${dampedY}px, 0)`;
            panelEl.style.opacity = Math.max(0.35, 1 - (dampedY / 450)).toString();
        } else if (isSwipingTabs) {
            // Prevent vertical wobble while horizontally swiping tabs
            if (e.cancelable) e.preventDefault();
        }
    };

    const onTouchEnd = (e) => {
        if (!isTracking) return;
        isTracking = false;
        const elapsed = Math.max(1, Date.now() - startTime);

        if (isDragging) {
            const t = e.changedTouches ? e.changedTouches[0] : null;
            const dy = t ? t.clientY - startY : 0;
            const velocity = dy / elapsed;
            const shouldClose = dy > 100 || (dy > 45 && velocity > 0.45);

            panelEl.style.transition = 'transform 0.22s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease';
            if (shouldClose) {
                panelEl.style.transform = `translate3d(0, 100vh, 0)`;
                panelEl.style.opacity = '0';
                setTimeout(() => {
                    panelEl.style.transition = '';
                    panelEl.style.transform = '';
                    panelEl.style.opacity = '';
                    const swipeAction = UiStateManager.get().swipeDownAction || 'close';
                    if (swipeAction === 'minimize') {
                        WindowManager.minimize();
                    } else {
                        closePanel();
                    }
                }, 220);
            } else {
                panelEl.style.transform = 'translate3d(0, 0, 0)';
                panelEl.style.opacity = '1';
                setTimeout(() => {
                    panelEl.style.transition = '';
                    panelEl.style.transform = '';
                    panelEl.style.opacity = '';
                }, 240);
            }
            isDragging = false;
        } else if (isSwipingTabs) {
            const t = e.changedTouches ? e.changedTouches[0] : null;
            const dx = t ? t.clientX - startX : 0;
            const dy = t ? t.clientY - startY : 0;
            const absX = Math.abs(dx);
            const absY = Math.abs(dy);

            if (absX > 45 && absX > absY * 1.4 && elapsed < 600) {
                switchTabRelative(dx < -45 ? 1 : -1);
            }
            isSwipingTabs = false;
        }
    };

    // Remove old listeners if re-initialized
    if (panelEl._zeroPanelTouchStart) {
        panelEl.removeEventListener('touchstart', panelEl._zeroPanelTouchStart);
        panelEl.removeEventListener('touchmove', panelEl._zeroPanelTouchMove);
        panelEl.removeEventListener('touchend', panelEl._zeroPanelTouchEnd);
        panelEl.removeEventListener('touchcancel', panelEl._zeroPanelTouchEnd);
    }

    panelEl._zeroPanelTouchStart = onTouchStart;
    panelEl._zeroPanelTouchMove = onTouchMove;
    panelEl._zeroPanelTouchEnd = onTouchEnd;

    panelEl.addEventListener('touchstart', onTouchStart, { passive: true });
    panelEl.addEventListener('touchmove', onTouchMove, { passive: false });
    panelEl.addEventListener('touchend', onTouchEnd, { passive: true });
    panelEl.addEventListener('touchcancel', onTouchEnd, { passive: true });
}

function ensurePanel() {
    if ($(`#${PANEL_ID}`).length) return;

    const panelHtml = `
        <div id="${PANEL_ID}" style="
            display: none;
            position: fixed;
            top: 0;
            left: 0;
            width: 100vw;
            height: 100vh;
            background: var(--zero-bg-color, var(--SmartThemeBlurTintColor, #171717));
            color: var(--zero-text-color, var(--SmartThemeBodyColor, #dcdcd2));
            z-index: 9999;
            padding-top: 0;
            flex-direction: column;
            overflow: hidden;
            overflow-x: hidden;
            font-family: inherit;
            opacity: 1;
        ">
            <!-- Tabs Navigation -->
            <div class="zero-tabs-nav" style="
                display: flex;
                background: var(--zero-bg-color, var(--SmartThemeBlurTintColor, #171717));
                border-bottom: 1px solid var(--SmartThemeBorderColor, #444);
                padding: 0 8px;
                flex-shrink: 0;
                align-items: center;
                justify-content: space-between;
            ">
                <div style="display: flex; flex: 1;">
                    <div class="zero-tab-link active" data-tab="contrast" style="padding: 10px 12px; font-size: 13px; cursor: pointer; border-bottom: 2px solid var(--SmartThemeBorderColor, #444);">对照</div>
                    <div class="zero-tab-link" data-tab="stitch" style="padding: 10px 12px; font-size: 13px; cursor: pointer; border-bottom: 2px solid transparent;">缝合</div>
                    <div class="zero-tab-link" data-tab="regex" style="padding: 10px 12px; font-size: 13px; cursor: pointer; border-bottom: 2px solid transparent;">正则</div>
                    <div class="zero-tab-link" data-tab="check" style="padding: 10px 12px; font-size: 13px; cursor: pointer; border-bottom: 2px solid transparent;">自查</div>
                    <div class="zero-tab-link" data-tab="manage" style="padding: 10px 12px; font-size: 13px; cursor: pointer; border-bottom: 2px solid transparent;">管理</div>
                    <div class="zero-tab-link" data-tab="settings" style="padding: 10px 12px; font-size: 13px; cursor: pointer; border-bottom: 2px solid transparent;">设置</div>
                </div>
                <div style="display: flex; align-items: center; gap: 4px; margin-right: 8px;">
                    <button id="zero-history-undo" class="interactable zero-icon-btn" title="撤回上一个操作" style="background: none; border: none; color: inherit; padding: 6px; cursor: pointer; opacity: 0.4; font-size: 13px; display: flex; align-items: center; justify-content: center;" disabled>
                        <i class="fa-solid fa-rotate-left"></i>
                    </button>
                    <button id="zero-history-redo" class="interactable zero-icon-btn" title="还原上一个操作" style="background: none; border: none; color: inherit; padding: 6px; cursor: pointer; opacity: 0.4; font-size: 13px; display: flex; align-items: center; justify-content: center;" disabled>
                        <i class="fa-solid fa-rotate-right"></i>
                    </button>
                    <button id="zero-window-mode-btn" class="interactable zero-icon-btn" title="切换全屏/悬浮窗/侧边停靠模式" style="background: none; border: none; color: inherit; padding: 6px; cursor: pointer; opacity: 0.7; font-size: 13px; display: flex; align-items: center; justify-content: center;">
                        <i class="fa-solid fa-expand"></i>
                    </button>
                    <button id="zero-window-reset-btn" class="interactable zero-icon-btn" title="复位悬浮窗位置" style="background: none; border: none; color: inherit; padding: 6px; cursor: pointer; opacity: 0.7; font-size: 13px; display: flex; align-items: center; justify-content: center;">
                        <i class="fa-solid fa-arrows-to-dot"></i>
                    </button>
                    <button id="zero-window-minimize-btn" class="interactable zero-icon-btn" title="最小化为桌面浮窗胶囊" style="background: none; border: none; color: inherit; padding: 6px; cursor: pointer; opacity: 0.7; font-size: 13px; display: flex; align-items: center; justify-content: center;">
                        <i class="fa-solid fa-minus"></i>
                    </button>
                </div>
                <div id="zero-panel-close" class="interactable" style="cursor: pointer; padding: 10px; font-size: 16px; opacity: 0.8;">
                    <i class="fa-solid fa-xmark"></i>
                </div>
            </div>

            <!-- Content Area -->
            <div class="zero-panel-body" style="flex: 1; display: flex; flex-direction: column; overflow: hidden; position: relative; background: var(--zero-bg-color, var(--SmartThemeBlurTintColor, #171717));">
                
                <!-- Contrast Tab -->
                <div id="zero-tab-contrast" class="zero-tab-content" style="padding: 12px; display: flex; flex-direction: column; gap: 12px; flex: 1; overflow: hidden; height: 100%;">
                    <div class="contrast-setup" style="display: flex; flex-direction: column; gap: 8px; padding: 10px; background: rgba(255,255,255,0.05); border-radius: 8px; flex-shrink: 0;">
                        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                            <span style="font-size: 12px; opacity: 0.7; width: 60px; flex-shrink: 0;">预设 A:</span>
                            <select id="contrast-preset-a" class="interactable" style="flex: 1; min-width: 0; padding: 4px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px;"></select>
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                            <span style="font-size: 12px; opacity: 0.7; width: 60px; flex-shrink: 0;">预设 B:</span>
                            <select id="contrast-preset-b" class="interactable" style="flex: 1; min-width: 0; padding: 4px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px;"></select>
                            <button id="contrast-diff-only-toggle" class="interactable" title="只看差异 (仅显示已修改条目)" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0; transition: all 0.15s ease;">
                                <i class="fa-solid fa-filter"></i>
                            </button>
                            <button id="contrast-search-toggle" class="interactable" title="展开/折叠搜索" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
                                <i class="fa-solid fa-magnifying-glass"></i>
                            </button>
                        </div>
                        <div id="contrast-search-container" style="display: none; flex-direction: column; gap: 6px; margin-top: 4px; padding: 6px 0; background: none; box-shadow: none;">
                            <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                                <span style="font-size: 11px; opacity: 0.7; width: 60px; flex-shrink: 0;">搜索条目:</span>
                                <div style="position: relative; flex: 1; display: flex; align-items: center;">
                                    <input type="text" id="contrast-search-input" class="interactable" placeholder="输入关键字搜索..." style="width: 100%; padding: 0 24px 0 8px; height: 28px !important; box-sizing: border-box !important; line-height: 1.2 !important; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: inherit !important;">
                                    <i id="contrast-search-clear" class="fa-solid fa-circle-xmark interactable" title="清空搜索" style="position: absolute; right: 8px; cursor: pointer; opacity: 0.5; display: none; font-size: 12px;"></i>
                                </div>
                            </div>
                            <div id="contrast-search-filters" style="display: flex; gap: 6px; align-items: center; padding-left: 68px;">
                                <span class="contrast-search-filter-badge interactable active" data-filter="name" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">名称</span>
                                <span class="contrast-search-filter-badge interactable active" data-filter="content" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">内容</span>
                                <span class="contrast-search-filter-badge interactable active" data-filter="note" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">备注</span>
                                <span class="contrast-search-filter-badge interactable active" data-filter="origin" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">来源</span>
                            </div>
                        </div>
                        <div style="display: flex; gap: 8px; margin-top: 4px;">
                            <button id="contrast-auto-match" class="interactable" style="flex: 1; padding: 6px; font-size: 12px; background: var(--SmartThemeBorderColor); color: inherit; border: none; border-radius: 4px;">自动匹配</button>
                            <button id="manage-manual-matches" class="interactable" title="管理手动匹配记录" style="width: 36px; padding: 6px; font-size: 12px; background: rgba(255,255,255,0.05); color: inherit; border: none; border-radius: 4px;"><i class="fa-solid fa-list-check"></i></button>
                            <button id="contrast-summary-btn" class="interactable" title="变化总结" style="width: 36px; padding: 6px; font-size: 12px; background: rgba(255,255,255,0.08); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; display: flex; align-items: center; justify-content: center;"><i class="fa-solid fa-file-contract"></i></button>
                            <button id="contrast-start" class="interactable" style="flex: 1; padding: 6px; font-size: 12px; background: var(--SmartThemeQuoteColor, #7b8cde); color: white; border: none; border-radius: 4px;">开始对比</button>
                        </div>
                    </div>
                    <div id="contrast-list" style="display: flex; flex-direction: column; gap: 8px; flex: 1; overflow-y: auto;">
                        <p style="text-align: center; opacity: 0.5; font-size: 12px; margin-top: 20px;">请选择预设并开始对比</p>
                    </div>
                </div>

                <!-- Stitch Tab -->
                <div id="zero-tab-stitch" class="zero-tab-content" style="padding: 12px; display: none; flex-direction: column; gap: 12px; position: relative; flex: 1; overflow: hidden; height: 100%;">
                    <div class="stitch-setup" style="display: flex; flex-direction: column; gap: 8px; padding: 10px; background: rgba(255,255,255,0.05); border-radius: 8px; flex-shrink: 0;">
                        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                            <span style="font-size: 12px; opacity: 0.7; width: 80px; flex-shrink: 0;">源预设 (A):</span>
                            <select id="stitch-preset-source" class="interactable" style="flex: 1; min-width: 0; padding: 4px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px;"></select>
                            <button id="stitch-swap-btn" class="interactable" title="互换预设" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
                                <i class="fa-solid fa-right-left fa-rotate-90"></i>
                            </button>
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                            <span style="font-size: 12px; opacity: 0.7; width: 80px; flex-shrink: 0;">目标预设 (B):</span>
                            <select id="stitch-preset-target" class="interactable" style="flex: 1; min-width: 0; padding: 4px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px;"></select>
                            <button id="stitch-mode-toggle" class="interactable" title="切换批量模式" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0; margin-right: 4px;">
                                <i class="fa-solid fa-layer-group"></i>
                            </button>
                            <button id="stitch-search-toggle" class="interactable" title="展开/折叠搜索" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
                                <i class="fa-solid fa-magnifying-glass"></i>
                            </button>
                        </div>
                        <div id="stitch-search-container" style="display: none; flex-direction: column; gap: 6px; margin-top: 4px; padding: 6px 0; background: none; box-shadow: none;">
                            <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                                <span style="font-size: 11px; opacity: 0.7; width: 60px; flex-shrink: 0;">搜索条目:</span>
                                <div style="position: relative; flex: 1; display: flex; align-items: center;">
                                    <input type="text" id="stitch-search-input" class="interactable" placeholder="输入关键字搜索..." style="width: 100%; padding: 0 24px 0 8px; height: 28px !important; box-sizing: border-box !important; line-height: 1.2 !important; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: inherit !important;">
                                    <i id="stitch-search-clear" class="fa-solid fa-circle-xmark interactable" title="清空搜索" style="position: absolute; right: 8px; cursor: pointer; opacity: 0.5; display: none; font-size: 12px;"></i>
                                </div>
                            </div>
                            <div id="stitch-search-filters" style="display: flex; gap: 6px; align-items: center; padding-left: 68px;">
                                <span class="stitch-search-filter-badge interactable active" data-filter="name" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">名称</span>
                                <span class="stitch-search-filter-badge interactable active" data-filter="content" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">内容</span>
                                <span class="stitch-search-filter-badge interactable active" data-filter="note" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">备注</span>
                                <span class="stitch-search-filter-badge interactable active" data-filter="origin" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">来源</span>
                            </div>
                        </div>
                    </div>
                    <div id="stitch-controls" style="display: none; align-items: center; gap: 6px; padding: 4px; background: rgba(255,255,255,0.03); border-radius: 8px; margin-top: 4px; flex-shrink: 0;">
                        <div style="display: flex; gap: 4px;">
                            <button id="stitch-all" class="interactable" title="全选" style="width: 32px; height: 32px; padding: 0; background: rgba(255,255,255,0.05); color: inherit; border: none; border-radius: 4px; cursor: pointer;">
                                <i class="fa-solid fa-check-double"></i>
                            </button>
                            <button id="stitch-invert" class="interactable" title="反选" style="width: 32px; height: 32px; padding: 0; background: rgba(255,255,255,0.05); color: inherit; border: none; border-radius: 4px; cursor: pointer;">
                                <i class="fa-solid fa-right-left"></i>
                            </button>
                            <button id="stitch-range" class="interactable" title="连选 (勾选起始和结束条目后点击)" style="width: 32px; height: 32px; padding: 0; background: rgba(255,255,255,0.05); color: inherit; border: none; border-radius: 4px; cursor: pointer;">
                                <i class="fa-solid fa-arrows-up-down"></i>
                            </button>
                        </div>
                        <div style="flex: 1;"></div>
                        <div style="display: flex; gap: 6px;">
                            <button id="stitch-batch-delete" class="interactable" title="从源预设中删除选中的条目" style="width: 32px; height: 32px; padding: 0; background: rgba(255,0,0,0.1); color: #ff5f5f; border: none; border-radius: 4px; cursor: pointer;">
                                <i class="fa-solid fa-trash-can"></i>
                            </button>
                            <button id="stitch-batch-move" class="interactable" title="在本预设内移动选中的条目" style="width: 32px; height: 32px; padding: 0; background: rgba(255,255,255,0.1); color: inherit; border: none; border-radius: 4px; cursor: pointer;">
                                <i class="fa-solid fa-sort"></i>
                            </button>
                            <button id="stitch-batch-fav" class="interactable" title="批量收藏" style="width: 32px; height: 32px; padding: 0; background: rgba(255, 255, 255, 0.05); color: var(--SmartThemeQuoteColor); border: 1px solid var(--SmartThemeQuoteColor); border-radius: 4px; cursor: pointer;">
                                <i class="fa-solid fa-star"></i>
                            </button>
                            <button id="stitch-batch-execute" class="interactable" title="批量缝合" style="width: 32px; height: 32px; padding: 0; background: var(--SmartThemeQuoteColor); color: white; border: none; border-radius: 4px; cursor: pointer;">
                                <i class="fa-solid fa-arrow-right-to-bracket"></i>
                            </button>
                        </div>
                    </div>
                    <div id="stitch-list" style="display: flex; flex-direction: column; gap: 8px; flex: 1; overflow-y: auto; padding-bottom: 60px;">
                        <p style="text-align: center; opacity: 0.5; font-size: 12px; margin-top: 20px;">请选择预设并开始缝合</p>
                    </div>

                    <!-- PEEK DRAWER -->
                    <div id="stitch-target-peek-drawer" style="
                        display: none;
                        position: absolute;
                        right: 12px;
                        bottom: 12px;
                        z-index: 100;
                        transition: none;
                        box-shadow: 0 -4px 16px rgba(0,0,0,0.25);
                        background: var(--SmartThemeBlurTintColor);
                        border: 1px solid var(--SmartThemeBorderColor);
                        border-radius: 12px;
                        overflow: hidden;
                        display: flex;
                        flex-direction: column;
                    ">
                        <div id="stitch-peek-header" class="interactable" style="
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 10px 16px;
                            background: rgba(255,255,255,0.05);
                            border-bottom: 1px solid var(--SmartThemeBorderColor);
                            cursor: pointer;
                            user-select: none;
                            flex-shrink: 0;
                        ">
                            <div style="font-weight: bold; font-size: 13px; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-eye"></i> 目标预设 (B)
                            </div>
                             <div style="display: flex; align-items: center; gap: 8px;">
                                <button id="stitch-peek-search-toggle" class="interactable" title="展开/折叠搜索" style="width: 24px; height: 24px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 11px; margin-right: 4px;">
                                    <i class="fa-solid fa-magnifying-glass"></i>
                                </button>
                                <div id="stitch-peek-toggle-icon" style="font-size: 12px; opacity: 0.8;">
                                    <i class="fa-solid fa-chevron-up"></i>
                                </div>
                            </div>
                        </div>
                        <div id="stitch-peek-body" style="
                            display: none;
                            flex-direction: column;
                            gap: 8px;
                            padding: 12px;
                            overflow-y: auto;
                            flex: 1;
                        ">
                            <div id="stitch-peek-search-container" style="display: none; flex-direction: column; gap: 6px; margin-bottom: 8px; flex-shrink: 0; border-bottom: 1px solid rgba(255,255,255,0.05); padding-bottom: 8px;">
                                <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                                    <span style="font-size: 11px; opacity: 0.7; width: 60px; flex-shrink: 0;">搜索条目:</span>
                                    <div style="position: relative; flex: 1; display: flex; align-items: center;">
                                        <input type="text" id="stitch-peek-search-input" class="interactable" placeholder="输入关键字搜索..." style="width: 100%; padding: 0 24px 0 8px; height: 28px !important; box-sizing: border-box !important; line-height: 1.2 !important; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: inherit !important;">
                                        <i id="stitch-peek-search-clear" class="fa-solid fa-circle-xmark interactable" title="清空搜索" style="position: absolute; right: 8px; cursor: pointer; opacity: 0.5; display: none; font-size: 12px;"></i>
                                    </div>
                                </div>
                                <div id="stitch-peek-search-filters" style="display: flex; gap: 6px; align-items: center; padding-left: 68px;">
                                    <span class="stitch-peek-search-filter-badge interactable active" data-filter="name" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">名称</span>
                                    <span class="stitch-peek-search-filter-badge interactable active" data-filter="content" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">内容</span>
                                    <span class="stitch-peek-search-filter-badge interactable active" data-filter="note" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">备注</span>
                                    <span class="stitch-peek-search-filter-badge interactable active" data-filter="origin" style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--SmartThemeQuoteColor); color: white; cursor: pointer; user-select: none; transition: all 0.15s ease;">来源</span>
                                </div>
                            </div>
                            <div id="stitch-peek-list" style="display: flex; flex-direction: column; gap: 6px;"></div>
                        </div>
                    </div>
                </div>

                <!-- Regex Tab -->
                <div id="zero-tab-regex" class="zero-tab-content" style="padding: 12px; display: none; flex-direction: column; gap: 12px; position: relative; flex: 1; overflow: hidden; height: 100%;">
                    <div class="regex-setup" style="display: flex; flex-direction: column; gap: 8px; padding: 10px; background: rgba(255,255,255,0.05); border-radius: 8px; flex-shrink: 0;">
                        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                            <span style="font-size: 12px; opacity: 0.7; width: 60px; flex-shrink: 0;">预设 A:</span>
                            <select id="regex-preset-source" class="interactable" style="flex: 1; min-width: 0; padding: 4px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px;"></select>
                            <button id="regex-swap-btn" class="interactable" title="互换预设 A 与 B" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
                                <i class="fa-solid fa-right-left fa-rotate-90"></i>
                            </button>
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                            <span style="font-size: 12px; opacity: 0.7; width: 60px; flex-shrink: 0;">预设 B:</span>
                            <select id="regex-preset-target" class="interactable" style="flex: 1; min-width: 0; padding: 4px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px;"></select>
                            <button id="regex-refresh-btn" class="interactable" title="刷新列表" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
                                <i class="fa-solid fa-rotate"></i>
                            </button>
                        </div>
                        <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px;">
                            <select id="regex-filter-select" class="interactable" style="flex: 1; min-width: 0; padding: 4px 8px; height: 28px !important; box-sizing: border-box !important; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px;">
                                <option value="all">全部</option>
                                <option value="onlyA">仅 A 有</option>
                                <option value="onlyB">仅 B 有</option>
                                <option value="both">都有</option>
                            </select>
                            <div style="display: flex; gap: 4px; flex-shrink: 0;">
                                <button id="regex-select-all" class="interactable" title="全选" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 12px;">
                                    <i class="fa-solid fa-check-double"></i>
                                </button>
                                <button id="regex-select-invert" class="interactable" title="反选" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 12px;">
                                    <i class="fa-solid fa-right-left"></i>
                                </button>
                                <button id="regex-select-range" class="interactable" title="连选 (勾选起始和结束项目后点击)" style="width: 28px; height: 28px; padding: 0; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 12px;">
                                    <i class="fa-solid fa-arrows-up-down"></i>
                                </button>
                            </div>
                            <button id="regex-migrate-selected-btn" class="interactable" title="迁移选中正则" style="width: 28px; height: 28px; padding: 0; background: var(--SmartThemeQuoteColor); color: white; border: none; border-radius: 4px; font-size: 12px; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
                                <i class="fa-solid fa-file-export"></i>
                            </button>
                        </div>
                    </div>
                    <div id="regex-list" style="display: flex; flex-direction: column; gap: 6px; flex: 1; min-height: 0; max-height: 550px; overflow-y: auto !important; -webkit-overflow-scrolling: touch;">
                        <p style="text-align: center; opacity: 0.5; font-size: 12px; margin-top: 20px;">请选择预设并管理正则</p>
                    </div>
                </div>

                <!-- Check Tab -->
                <div id="zero-tab-check" class="zero-tab-content" style="padding: 12px; display: none; flex-direction: column; gap: 12px; flex: 1; overflow: hidden; height: 100%;">
                    <div class="check-setup" style="display: flex; flex-direction: column; gap: 8px; padding: 10px; background: rgba(255,255,255,0.05); border-radius: 8px; flex-shrink: 0;">
                        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                            <span style="font-size: 12px; opacity: 0.7; width: 60px; flex-shrink: 0;">预设:</span>
                            <select id="check-preset-select" class="interactable" style="flex: 1; min-width: 0; padding: 4px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px;"></select>
                            <button id="check-refresh-btn" class="interactable" title="刷新自查" style="width: 32px; height: 32px; background: rgba(255,255,255,0.05); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer;"><i class="fa-solid fa-rotate"></i></button>
                        </div>
                    </div>
                    <div id="check-results-container" style="display: flex; flex-direction: column; gap: 8px; flex: 1; overflow-y: auto;">
                        <p style="text-align: center; opacity: 0.5; font-size: 12px; margin-top: 20px;">请选择预设并开始自查</p>
                    </div>
                </div>

                <!-- Manage Tab -->
                <div id="zero-tab-manage" class="zero-tab-content" style="padding: 12px; display: none; flex-direction: column; gap: 12px; flex: 1; overflow: hidden; height: 100%;">
                    <div style="display: flex; gap: 8px; margin-bottom: 4px; flex-shrink: 0;">
                        <button id="manage-import" class="interactable" style="flex: 1; padding: 10px; font-size: 13px; background: var(--SmartThemeQuoteColor); color: white; border: none; border-radius: 8px;"><i class="fa-solid fa-file-import"></i> 批量导入</button>
                        <button id="manage-delete" class="interactable" style="flex: 1; padding: 10px; font-size: 13px; background: rgba(255,100,100,0.1); color: #ff5555; border: none; border-radius: 8px;"><i class="fa-solid fa-trash-can"></i> 批量删除</button>
                    </div>
                    <div style="display: flex; align-items: center; justify-content: space-between; padding: 0 4px; font-size: 12px; opacity: 0.6; flex-shrink: 0;">
                        <span>全部预设</span>
                        <label style="display: flex; align-items: center; gap: 6px; cursor: pointer;">
                            <input type="checkbox" id="manage-select-all" class="interactable"> <span>全选</span>
                        </label>
                    </div>
                    <div id="manage-preset-list" style="display: flex; flex-direction: column; gap: 6px; flex: 1; overflow-y: auto;"></div>
                    <input type="file" id="manage-import-input" multiple accept=".json" style="display: none;">
                </div>

                <!-- Settings Tab -->
                <div id="zero-tab-settings" class="zero-tab-content" style="padding: 12px 12px 80px 12px; display: none; flex-direction: column; gap: 12px; flex: 1; overflow-y: auto !important; -webkit-overflow-scrolling: touch; min-height: 0;">
                    <!-- 1. 通知设置 (折叠) -->
                    <div class="zero-settings-section" style="
                        display: flex;
                        flex-direction: column;
                        background: rgba(255, 255, 255, 0.03);
                        border: 1px solid var(--SmartThemeBorderColor, #444);
                        border-radius: 10px;
                        overflow: hidden;
                    ">
                        <div class="zero-settings-header interactable" id="zero-settings-toast-toggle" style="
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 14px;
                            cursor: pointer;
                            user-select: none;
                        ">
                            <div style="font-weight: bold; font-size: 14px; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-bell" style="color: var(--SmartThemeQuoteColor);"></i> 通知
                            </div>
                            <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 12px; opacity: 0.7;"></i>
                        </div>
                        <div class="zero-settings-body" id="zero-settings-toast-body" style="
                            display: none;
                            flex-direction: column;
                            gap: 14px;
                            padding: 0 14px 14px 14px;
                        ">
                            <!-- 快照切换 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">快照切换</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">应用或切换快照成功时，显示 Toast 提示信息。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-toast-switch" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 快照覆盖 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">快照覆盖</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">使用当前状态覆盖已有快照成功时，显示 Toast 提示信息。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-toast-overwrite" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 预设缝合 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">预设缝合</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">条目缝合至目标预设成功时，显示 Toast 提示信息。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-toast-stitch" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 快照二次确认 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">快照二次确认</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">应用或覆盖快照时，显示二次确认弹窗。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-confirm-snapshot" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                        </div>
                    </div>

                    <!-- 2. 快照与模型方案 (折叠) -->
                    <div class="zero-settings-section" style="
                        display: flex;
                        flex-direction: column;
                        background: rgba(255, 255, 255, 0.03);
                        border: 1px solid var(--SmartThemeBorderColor, #444);
                        border-radius: 10px;
                        overflow: hidden;
                    ">
                        <div class="zero-settings-header interactable" id="zero-settings-decouple-toggle" style="
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 14px;
                            cursor: pointer;
                            user-select: none;
                        ">
                            <div style="font-weight: bold; font-size: 14px; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-camera" style="color: var(--SmartThemeQuoteColor);"></i> 快照与模型方案
                            </div>
                            <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 12px; opacity: 0.7;"></i>
                        </div>
                        
                        <div class="zero-settings-body" id="zero-settings-decouple-body" style="
                            display: none;
                            flex-direction: column;
                            gap: 12px;
                            padding: 0 14px 14px 14px;
                        ">
                            <!-- Decouple Option -->
                            <div class="zero-settings-option-card interactable" data-val="true">
                                <input type="radio" name="zero-setting-decouple" value="true" class="interactable" style="margin-top: 3px; accent-color: var(--SmartThemeQuoteColor); width: 15px; height: 15px; cursor: pointer;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; margin-bottom: 3px; color: var(--SmartThemeBodyColor);">完全解耦模式</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">快照部分仅管理日常条目，不控制或保存破限条目、采样参数及附加参数。破限相关的条目与参数独立交由「模型方案」进行专属管理。</span>
                                </div>
                            </div>
                            <!-- No Decouple Option -->
                            <div class="zero-settings-option-card interactable" data-val="false">
                                <input type="radio" name="zero-setting-decouple" value="false" class="interactable" style="margin-top: 3px; accent-color: var(--SmartThemeQuoteColor); width: 15px; height: 15px; cursor: pointer;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; margin-bottom: 3px; color: var(--SmartThemeBodyColor);">不解耦模式 (默认)</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">快照部分统一管理日常和破限条目。创建或应用快照时，会一并记录和恢复所有条目的开关状态，并保存与还原当前预设的采样参数及附加参数。</span>
                                </div>
                            </div>
                            <!-- Content Comparison Switch -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">预设迁移时内容对比</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在导入与迁移快照时，开启对未成功匹配的条目进行内容文本相似度比对。关闭此项可极大提升导入面板的加载速度。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-migrate-compare" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- Snapshot Entry Action Icons Customization -->
                            <div style="border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px; display: flex; flex-direction: column; gap: 8px;">
                                <div>
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">快照条目快捷图标自定义</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">勾选需要在快照面板条目行右侧显示的快捷图标。长按或右键可召出包含完整功能的菜单。</span>
                                </div>
                                <div id="zero-setting-snapshot-actions-group" style="display: flex; flex-wrap: wrap; gap: 10px; margin-top: 4px;">
                                    <label style="display: flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; user-select: none;">
                                        <input type="checkbox" class="zero-snapshot-action-cb interactable" value="pin"> <i class="fa-solid fa-thumbtack" style="color: var(--SmartThemeQuoteColor);"></i> 组内置顶
                                    </label>
                                    <label style="display: flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; user-select: none;">
                                        <input type="checkbox" class="zero-snapshot-action-cb interactable" value="clone"> <i class="fa-solid fa-clone" style="color: var(--SmartThemeQuoteColor);"></i> 复制条目
                                    </label>
                                    <label style="display: flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; user-select: none;">
                                        <input type="checkbox" class="zero-snapshot-action-cb interactable" value="inject-var"> <i class="fa-solid fa-code" style="color: var(--SmartThemeQuoteColor);"></i> 注入变量
                                    </label>
                                    <label style="display: flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; user-select: none;">
                                        <input type="checkbox" class="zero-snapshot-action-cb interactable" value="folder"> <i class="fa-solid fa-folder-open" style="color: var(--SmartThemeQuoteColor);"></i> 分组管理
                                    </label>
                                    <label style="display: flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; user-select: none;">
                                        <input type="checkbox" class="zero-snapshot-action-cb interactable" value="multi-select"> <i class="fa-solid fa-square-check" style="color: var(--SmartThemeQuoteColor);"></i> 多选模式
                                    </label>
                                    <label style="display: flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; user-select: none;">
                                        <input type="checkbox" class="zero-snapshot-action-cb interactable" value="preview"> <i class="fa-solid fa-eye" style="color: var(--SmartThemeQuoteColor);"></i> 预览内容
                                    </label>
                                    <label style="display: flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; user-select: none;">
                                        <input type="checkbox" class="zero-snapshot-action-cb interactable" value="edit"> <i class="fa-solid fa-pencil" style="color: var(--SmartThemeQuoteColor);"></i> 编辑器打开
                                    </label>
                                </div>
                            </div>
                            <!-- 记录预设操作日志 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">记录预设操作日志</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在快照相机面板顶栏显示「日志」按钮，记录当前预设的开关、新增、删除及快照还原等最新 20 条操作。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-enable-op-log" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 柏宝箱拓展预设分组适配 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 2px;">
                                        <strong style="font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor);">柏宝箱适配 (预设分组)</strong>
                                        <span style="font-size: 10px; padding: 1px 5px; border-radius: 4px; background: rgba(123, 140, 222, 0.2); color: var(--zero-info-color, #4a90e2); font-weight: bold;">拓展兼容</span>
                                    </div>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">启用后，不使用本拓展内置分组，而是直接对接并读写「柏宝箱」（ST-BaiBai-Tools）拓展的预设分组数据结构（<code style="font-size: 10px; background: rgba(0,0,0,0.2); padding: 1px 4px; border-radius: 3px;">baibaiToolkit.presetPromptGroups</code>）。快照面板、缝合列表及编辑器将统一呈现柏宝箱分组。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-compat-baibai-groups" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                        </div>
                    </div>

                    <!-- 3. 缝合设置 (折叠) -->
                    <div class="zero-settings-section" style="
                        display: flex;
                        flex-direction: column;
                        background: rgba(255, 255, 255, 0.03);
                        border: 1px solid var(--SmartThemeBorderColor, #444);
                        border-radius: 10px;
                        overflow: hidden;
                    ">
                        <div class="zero-settings-header interactable" id="zero-settings-stitch-toggle" style="
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 14px;
                            cursor: pointer;
                            user-select: none;
                        ">
                            <div style="font-weight: bold; font-size: 14px; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-scissors" style="color: var(--SmartThemeQuoteColor);"></i> 缝合设置
                            </div>
                            <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 12px; opacity: 0.7;"></i>
                        </div>
                        <div class="zero-settings-body" id="zero-settings-stitch-body" style="
                            display: none;
                            flex-direction: column;
                            gap: 14px;
                            padding: 0 14px 14px 14px;
                        ">
                            <!-- 对接相机面板预设分组显示 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">对接相机面板预设分组显示</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在缝合界面中按照相机面板设置的预设分组结构分类展示条目，支持按组折叠/展开与批量勾选。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-stitch-group-display" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 缝合成功后收起目标预设 B -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">缝合成功后收起目标预设 B</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在缝合模块，成功将条目缝合后，目标预设 B 抽屉自动收回折叠状态。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-stitch-collapse-b" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 自动迁移绑定的预设正则 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">自动迁移绑定的预设正则</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在跨预设缝合或覆盖条目时，自动将条目所绑定的预设正则脚本同步迁移至目标预设。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-stitch-auto-migrate-regex" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 缝合界面正则绑定 Badge 展示模式 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">缝合界面绑定正则展示模式</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">控制缝合 Tab 列表中提示词条目旁正则绑定 Badge 的展示策略。</span>
                                </div>
                                <select id="zero-setting-stitch-regex-badge-mode" class="interactable" style="padding: 4px 8px; font-size: 12px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; flex-shrink: 0;">
                                    <option value="bound_only">仅展示已绑定 (默认)</option>
                                    <option value="all">全部展示 (含未绑定虚线按钮)</option>
                                    <option value="none">不展示</option>
                                </select>
                            </div>
                            <!-- 开关条目时同步开关关联正则 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">开关条目时同步开关关联正则</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在开启或关闭提示词条目时，自动同步开启或禁用与其绑定的预设正则脚本。</span>
                                    <span style="display: block; font-size: 10px; color: #ffab00; margin-top: 3px; line-height: 1.3;"><i class="fa-solid fa-triangle-exclamation"></i> 备注：动态开关正则有可能导致聊天记录展示变化或特定替换规则暂停，请谨慎使用。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-stitch-auto-toggle-regex" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                        </div>
                    </div>
                    
                    <!-- 4. UI 设置 (折叠) -->
                    <div class="zero-settings-section" style="
                        display: flex;
                        flex-direction: column;
                        background: rgba(255, 255, 255, 0.03);
                        border: 1px solid var(--SmartThemeBorderColor, #444);
                        border-radius: 10px;
                        overflow: hidden;
                    ">
                        <div class="zero-settings-header interactable" id="zero-settings-ui-toggle" style="
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 14px;
                            cursor: pointer;
                            user-select: none;
                        ">
                            <div style="font-weight: bold; font-size: 14px; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-palette" style="color: var(--SmartThemeQuoteColor);"></i> UI
                            </div>
                            <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 12px; opacity: 0.7;"></i>
                        </div>
                        
                        <div class="zero-settings-body" id="zero-settings-ui-body" style="
                            display: none;
                            flex-direction: column;
                            gap: 14px;
                            padding: 0 14px 14px 14px;
                        ">
                            <!-- 搜索框展开动画 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">搜索框展开动画</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在相机栏界面，点击搜索图标展开搜索框时显示平滑过渡动画。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-ui-search-anim" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>

                            <!-- 注入 QR 侧边栏按钮 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">注入 QR 侧边栏按钮</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在聊天框底部 QR 栏注入相机图标按钮。关闭后仍可随时输入命令 <code>/zero-snapshot</code> 打开。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-ui-inject-qr" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>

                            <!-- 注入魔法棒扩展菜单 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">注入魔法棒扩展菜单</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在顶部魔法棒（扩展菜单）列表中注入「预设管理」快捷选项。关闭后仍可输入命令 <code>/zero-preset</code> 打开。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-ui-inject-extmenu" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>

                            <!-- 滚动条视觉显示设置 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">显示界面滚动条</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">控制所有界面面板、列表与弹窗的滚动条视觉显示。默认开启；关闭后隐藏滚动条（仅修改视觉外观，不影响鼠标滚轮与触控滑动）。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-ui-show-scrollbar" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>

                            <!-- 导航与状态栏设置 (子折叠) -->
                            <div class="zero-settings-section sub-section" style="
                                display: flex;
                                flex-direction: column;
                                background: rgba(0, 0, 0, 0.15);
                                border: 1px solid rgba(255, 255, 255, 0.05);
                                border-radius: 8px;
                                overflow: hidden;
                                margin-top: 4px;
                            ">
                                <div class="zero-settings-header sub-header interactable" id="zero-settings-nav-status-toggle" style="
                                    display: flex;
                                    align-items: center;
                                    justify-content: space-between;
                                    padding: 10px 12px;
                                    cursor: pointer;
                                    user-select: none;
                                ">
                                    <div style="font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 6px; color: var(--SmartThemeBodyColor);">
                                        <i class="fa-solid fa-square-caret-down" style="color: var(--SmartThemeQuoteColor); font-size: 13px;"></i> 导航与状态栏设置
                                    </div>
                                    <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 10px; opacity: 0.7;"></i>
                                </div>
                                <div class="zero-settings-body sub-body" id="zero-settings-nav-status-body" style="
                                    display: none;
                                    flex-direction: column;
                                    gap: 12px;
                                    padding: 0 12px 12px 12px;
                                ">
                                    <!-- 避让顶部状态栏 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; margin-top: 8px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">避让顶部状态栏</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在移动端全屏显示时，为顶部留出安全区域以避让系统状态栏或刘海屏。</span>
                                        </div>
                                        <label class="zero-switch">
                                            <input type="checkbox" id="zero-setting-ui-avoid-statusbar" class="interactable">
                                            <span class="zero-slider"></span>
                                        </label>
                                    </div>

                                    <!-- Tab 标题样式 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">Tab 标题样式</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">选择预设管理顶部 Tab 页签显示文字还是 FontAwesome 图标。</span>
                                        </div>
                                        <select id="zero-setting-ui-tab-style" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                            <option value="text">文字标题</option>
                                            <option value="icon">图标标题</option>
                                        </select>
                                    </div>

                                    <!-- Tab 栏位置 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">Tab 栏位置</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">将 Tab 导航栏放置在页面顶部或底部（底部模式更适合手机手势操作）。</span>
                                        </div>
                                        <select id="zero-setting-ui-tab-pos" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                            <option value="top">顶部标题</option>
                                            <option value="bottom">底部标题</option>
                                        </select>
                                    </div>

                                    <!-- Tab 标题大小 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">Tab 标题大小</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">调整预设管理 Tab 栏页签标题（包含文字和图标）的显示大小。</span>
                                        </div>
                                        <select id="zero-setting-ui-tab-size" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                            <option value="13px">小 (13px)</option>
                                            <option value="15px">中 (15px - 默认)</option>
                                            <option value="17px">大 (17px)</option>
                                            <option value="19px">超大 (19px)</option>
                                        </select>
                                    </div>

                                    <!-- 点击当前激活 Tab 退出 -->
                                    <div id="zero-setting-ui-active-exit-row" style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">点击当前激活 Tab 退出</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">Tab 栏在底部时，点击当前已处于激活状态 of Tab 页签可隐藏关闭按钮并直接退出预设管理。</span>
                                        </div>
                                        <label class="zero-switch">
                                            <input type="checkbox" id="zero-setting-ui-active-exit" class="interactable">
                                            <span class="zero-slider"></span>
                                        </label>
                                    </div>
                                </div>
                            </div>

                            <!-- 快照弹窗设置 (子折叠) -->
                            <div class="zero-settings-section sub-section" style="
                                display: flex;
                                flex-direction: column;
                                background: rgba(0, 0, 0, 0.15);
                                border: 1px solid rgba(255, 255, 255, 0.05);
                                border-radius: 8px;
                                overflow: hidden;
                                margin-top: 8px;
                            ">
                                <div class="zero-settings-header sub-header interactable" id="zero-settings-snapshot-modal-toggle" style="
                                    display: flex;
                                    align-items: center;
                                    justify-content: space-between;
                                    padding: 10px 12px;
                                    cursor: pointer;
                                    user-select: none;
                                ">
                                    <div style="font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 6px; color: var(--SmartThemeBodyColor);">
                                        <i class="fa-solid fa-window-restore" style="color: var(--SmartThemeQuoteColor); font-size: 13px;"></i> 快照弹窗样式与比例
                                    </div>
                                    <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 10px; opacity: 0.7;"></i>
                                </div>
                                <div class="zero-settings-body sub-body" id="zero-settings-snapshot-modal-body" style="
                                    display: none;
                                    flex-direction: column;
                                    gap: 12px;
                                    padding: 0 12px 12px 12px;
                                ">
                                    <!-- 快照窗口模式 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; margin-top: 8px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">快照窗口模式</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">选择固定原生模式（遵从下方配置与方向动效），还是桌面悬浮窗/侧边停靠模式。</span>
                                        </div>
                                        <select id="zero-setting-ui-snapshot-win-mode" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                            <option value="fixed">固定原生模式 (按配置与动效)</option>
                                            <option value="floating">桌面悬浮窗 (自由拖拽与缩放)</option>
                                            <option value="docked_right">右侧停靠 (贴靠右侧)</option>
                                            <option value="docked_left">左侧停靠 (贴靠左侧)</option>
                                        </select>
                                    </div>

                                    <!-- 快照弹窗样式 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">固定模式弹窗样式</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">固定模式下，快照面板显示为普通中心弹窗，还是从特定方向滑出。</span>
                                        </div>
                                        <select id="zero-setting-ui-modal-style" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                            <option value="center">普通弹窗</option>
                                            <option value="top">从上弹出</option>
                                            <option value="bottom">从下弹出</option>
                                            <option value="left">从左弹出</option>
                                            <option value="right">从右弹出</option>
                                        </select>
                                    </div>

                                    <!-- 快照弹窗动效 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">快照弹窗动效</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">设置快照面板显示时的过渡动画效果。</span>
                                        </div>
                                        <select id="zero-setting-ui-modal-anim" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                            <option value="slide">方向滑入</option>
                                            <option value="scale">弹性缩放</option>
                                            <option value="fade">渐显淡入</option>
                                            <option value="none">无动画</option>
                                        </select>
                                    </div>
                                    
                                     <!-- 显示模式切换图标 -->
                                     <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                         <div style="flex: 1;">
                                             <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">显示模式切换图标</strong>
                                             <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在预设管理与快照面板顶栏显示窗口模式切换按钮。</span>
                                         </div>
                                         <label class="zero-switch">
                                             <input type="checkbox" id="zero-setting-ui-show-win-mode-btn" class="interactable">
                                             <span class="zero-slider"></span>
                                         </label>
                                     </div>

                                     <!-- 显示最小化悬浮球图标 -->
                                     <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                         <div style="flex: 1;">
                                             <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">显示最小化悬浮球图标</strong>
                                             <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在顶栏显示最小化按钮，点击后将面板最小化为纯图标贴边悬浮球。</span>
                                         </div>
                                         <label class="zero-switch">
                                             <input type="checkbox" id="zero-setting-ui-show-win-min-btn" class="interactable">
                                             <span class="zero-slider"></span>
                                         </label>
                                     </div>

                                     <!-- 悬浮球闲置贴边半隐 -->
                                     <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                         <div style="flex: 1;">
                                             <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">悬浮球闲置贴边半隐</strong>
                                             <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">悬浮球贴靠屏幕边缘 3 秒无操作后，自动向外侧收缩折叠为半透明小弧条，绝不遮挡聊天与输入；碰触或经过即刻展开唤醒。</span>
                                         </div>
                                         <label class="zero-switch">
                                             <input type="checkbox" id="zero-setting-ui-ball-autohide" class="interactable">
                                             <span class="zero-slider"></span>
                                         </label>
                                     </div>

                                     <!-- 显示流式切换图标 -->
                                     <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                         <div style="flex: 1;">
                                             <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">显示流式切换图标</strong>
                                             <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在快照面板顶栏显示快捷切换流式/非流式输出的按钮。</span>
                                         </div>
                                         <label class="zero-switch">
                                             <input type="checkbox" id="zero-setting-ui-show-stream-btn" class="interactable">
                                             <span class="zero-slider"></span>
                                         </label>
                                     </div>

                                     <!-- 手机端手势滑动操作 -->
                                     <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                         <div style="flex: 1;">
                                             <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">滑动操作 (移动端手势适配)</strong>
                                             <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">适配手机/触屏手势操作：支持顶部下拉顺滑收起快照面板，顶栏或空旷区域左右滑动无缝切换「条目 / 快照 / 编辑」标签。</span>
                                         </div>
                                         <label class="zero-switch">
                                             <input type="checkbox" id="zero-setting-ui-swipe-gestures" class="interactable">
                                             <span class="zero-slider"></span>
                                         </label>
                                     </div>

                                     <!-- 手机端下滑手势动作选项 -->
                                     <div id="zero-setting-ui-swipe-down-action-wrap" style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px; transition: opacity 0.2s ease;">
                                         <div style="flex: 1;">
                                             <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">下滑手势操作</strong>
                                             <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">设置预设面板与快照面板在顶部向下滑动时的响应行为：</span>
                                         </div>
                                         <select id="zero-setting-ui-swipe-down-action" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                             <option value="close">下滑关闭面板 (默认)</option>
                                             <option value="minimize">下滑最小化为悬浮球</option>
                                             <option value="none">关闭下滑手势 (仅保留左右滑动)</option>
                                         </select>
                                     </div>

                                    <!-- 快照弹窗所占比例 -->
                                    <div style="display: flex; flex-direction: column; gap: 6px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                            <div style="flex: 1;">
                                                <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">弹窗尺寸比例</strong>
                                                <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">调整快照弹窗在对应弹出方向上的屏幕高度/宽度占比。</span>
                                            </div>
                                            <span id="zero-setting-ui-modal-scale-val" style="font-size: 12px; font-weight: bold; color: var(--SmartThemeQuoteColor);">80%</span>
                                        </div>
                                        <input type="range" id="zero-setting-ui-modal-scale" class="interactable" min="20" max="100" step="5" style="width: 100%; accent-color: var(--SmartThemeQuoteColor); cursor: pointer; background: rgba(255,255,255,0.1); border-radius: 4px; height: 6px; outline: none; margin-top: 4px;">
                                    </div>
                                </div>
                            </div>

                            <!-- 主题与配色外观设置 (子折叠) -->
                            <div class="zero-settings-section sub-section" style="
                                display: flex;
                                flex-direction: column;
                                background: rgba(0, 0, 0, 0.15);
                                border: 1px solid rgba(255, 255, 255, 0.05);
                                border-radius: 8px;
                                overflow: hidden;
                                margin-top: 8px;
                            ">
                                <div class="zero-settings-header sub-header interactable" id="zero-settings-theme-toggle" style="
                                    display: flex;
                                    align-items: center;
                                    justify-content: space-between;
                                    padding: 10px 12px;
                                    cursor: pointer;
                                    user-select: none;
                                ">
                                    <div style="font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 6px; color: var(--SmartThemeBodyColor);">
                                        <i class="fa-solid fa-paintbrush" style="color: var(--SmartThemeQuoteColor); font-size: 13px;"></i> 主题配色与外观自定义
                                    </div>
                                    <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 10px; opacity: 0.7;"></i>
                                </div>
                                <div class="zero-settings-body sub-body" id="zero-settings-theme-body" style="
                                    display: none;
                                    flex-direction: column;
                                    gap: 12px;
                                    padding: 0 12px 12px 12px;
                                ">
                                    <!-- 1. 主题/配色选择 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; margin-top: 8px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">拓展主题配色</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">选择默认跟随酒馆美化或内置莫兰迪配色，亦可调配自定义方案。</span>
                                        </div>
                                        <select id="zero-setting-theme-select" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                        </select>
                                    </div>

                                    <!-- 2. 自定义调色板 -->
                                    <div id="zero-custom-theme-palette-box" style="display: none; flex-direction: column; gap: 8px; background: rgba(0,0,0,0.1); padding: 10px; border-radius: 6px; border: 1px solid var(--SmartThemeBorderColor);">
                                        <div style="font-size: 12px; font-weight: bold; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">调色板设置</div>
                                        <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 8px;">
                                            <div style="display: flex; align-items: center; gap: 6px;">
                                                <input type="color" id="zero-color-accent" class="interactable" style="width: 26px; height: 26px; padding: 0; border: none; cursor: pointer; background: none;">
                                                <span style="font-size: 11px;">强调色</span>
                                            </div>
                                            <div style="display: flex; align-items: center; gap: 6px;">
                                                <input type="color" id="zero-color-bg" class="interactable" style="width: 26px; height: 26px; padding: 0; border: none; cursor: pointer; background: none;">
                                                <span style="font-size: 11px;">主背景色</span>
                                            </div>
                                            <div style="display: flex; align-items: center; gap: 6px;">
                                                <input type="color" id="zero-color-cardBg" class="interactable" style="width: 26px; height: 26px; padding: 0; border: none; cursor: pointer; background: none;">
                                                <span style="font-size: 11px;">卡片背景色</span>
                                            </div>
                                            <div style="display: flex; align-items: center; gap: 6px;">
                                                <input type="color" id="zero-color-text" class="interactable" style="width: 26px; height: 26px; padding: 0; border: none; cursor: pointer; background: none;">
                                                <span style="font-size: 11px;">主文字色</span>
                                            </div>
                                            <div style="display: flex; align-items: center; gap: 6px;">
                                                <input type="color" id="zero-color-muted" class="interactable" style="width: 26px; height: 26px; padding: 0; border: none; cursor: pointer; background: none;">
                                                <span style="font-size: 11px;">次要文字色</span>
                                            </div>
                                            <div style="display: flex; align-items: center; gap: 6px;">
                                                <input type="color" id="zero-color-border" class="interactable" style="width: 26px; height: 26px; padding: 0; border: none; cursor: pointer; background: none;">
                                                <span style="font-size: 11px;">边框颜色</span>
                                            </div>
                                        </div>
                                        <div style="display: flex; gap: 8px; margin-top: 6px;">
                                            <button id="zero-save-custom-theme-btn" class="interactable" style="padding: 4px 10px; font-size: 11px; background: var(--SmartThemeQuoteColor); border: none; border-radius: 4px; color: #fff; cursor: pointer;">保存为新配色</button>
                                            <button id="zero-delete-custom-theme-btn" class="interactable" style="padding: 4px 10px; font-size: 11px; background: rgba(255,255,255,0.06); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: var(--SmartThemeEmColor); cursor: pointer; display: none;">删除当前配色</button>
                                        </div>
                                    </div>

                                    <!-- 3. 背景透明度 -->
                                    <div style="display: flex; flex-direction: column; gap: 6px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                            <div style="flex: 1;">
                                                <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">背景透明度</strong>
                                                <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">调节拓展面板与弹窗背景的不透明度 (10% ~ 100%)。</span>
                                            </div>
                                            <span id="zero-setting-theme-opacity-val" style="font-size: 12px; font-weight: bold; color: var(--SmartThemeQuoteColor);">95%</span>
                                        </div>
                                        <input type="range" id="zero-setting-theme-opacity" class="interactable" min="10" max="100" step="5" style="width: 100%; accent-color: var(--SmartThemeQuoteColor); cursor: pointer; background: rgba(255,255,255,0.1); border-radius: 4px; height: 6px; outline: none; margin-top: 4px;">
                                    </div>

                                    <!-- 4. 自定义背景图 URL -->
                                    <div style="display: flex; flex-direction: column; gap: 6px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">背景图片 URL</strong>
                                        <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">设置拓展面板背景图片 URL（留空则不使用背景图）。</span>
                                        <div style="display: flex; gap: 8px; margin-top: 4px;">
                                            <input type="text" id="zero-setting-theme-bgurl" class="interactable" placeholder="https://example.com/bg.jpg" style="flex: 1; padding: 6px 8px; background: var(--SmartThemeChatTintColor); border: 1px solid var(--SmartThemeBorderColor); color: inherit; border-radius: 4px; font-size: 12px;">
                                            <button id="zero-clear-theme-bgurl-btn" class="interactable" style="padding: 4px 10px; font-size: 11px; background: rgba(255,255,255,0.06); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer;">清空</button>
                                        </div>
                                    </div>

                                    <!-- 5. 面板字体 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">面板字体</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">选择或输入拓展面板内优先使用的字体。</span>
                                        </div>
                                        <select id="zero-setting-theme-font-select" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                            <option value="inherit">继承酒馆默认</option>
                                            <option value="Microsoft YaHei">微软雅黑 (Microsoft YaHei)</option>
                                            <option value="PingFang SC">苹果苹方 (PingFang SC)</option>
                                            <option value="Segoe UI">Segoe UI</option>
                                            <option value="Roboto">Roboto</option>
                                            <option value="monospace">等宽字体 (Monospace)</option>
                                            <option value="custom">自定义网络字体 / CSS代码...</option>
                                        </select>
                                    </div>
                                    <div id="zero-theme-custom-font-input-box" style="display: none; margin-top: 4px; flex-direction: column; gap: 4px;">
                                        <textarea id="zero-setting-theme-custom-font" class="interactable" rows="4" placeholder="支持直接粘贴 @import 字体链接或 CSS 规则，例如：&#10;@import url(&quot;https://fontsapi.zeoseven.com/285/main/result.css&quot;);&#10;body {&#10;    font-family: &quot;Noto Serif CJK&quot;;&#10;    font-weight: normal;&#10;}" style="width: 100%; padding: 6px 8px; background: var(--SmartThemeChatTintColor); border: 1px solid var(--SmartThemeBorderColor); color: inherit; border-radius: 4px; font-size: 11px; font-family: monospace; resize: vertical; box-sizing: border-box;"></textarea>
                                    </div>

                                    <!-- 6. 字号调节 -->
                                    <div style="display: flex; flex-direction: column; gap: 6px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                            <div style="flex: 1;">
                                                <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">面板基础字号</strong>
                                                <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">调整拓展面板内容的全局基础字号 (12px ~ 18px)。</span>
                                            </div>
                                            <span id="zero-setting-theme-fontsize-val" style="font-size: 12px; font-weight: bold; color: var(--SmartThemeQuoteColor);">14px</span>
                                        </div>
                                        <input type="range" id="zero-setting-theme-fontsize" class="interactable" min="12" max="18" step="1" style="width: 100%; accent-color: var(--SmartThemeQuoteColor); cursor: pointer; background: rgba(255,255,255,0.1); border-radius: 4px; height: 6px; outline: none; margin-top: 4px;">
                                    </div>
                                </div>
                            </div>

                            <!-- 电脑端视窗与悬浮窗设置 (子折叠) -->
                            <div class="zero-settings-section sub-section" style="
                                display: flex;
                                flex-direction: column;
                                background: rgba(0, 0, 0, 0.15);
                                border: 1px solid rgba(255, 255, 255, 0.05);
                                border-radius: 8px;
                                overflow: hidden;
                                margin-top: 8px;
                            ">
                                <div class="zero-settings-header sub-header interactable" id="zero-settings-desktop-win-toggle" style="
                                    display: flex;
                                    align-items: center;
                                    justify-content: space-between;
                                    padding: 10px 12px;
                                    cursor: pointer;
                                    user-select: none;
                                ">
                                    <div style="font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 6px; color: var(--SmartThemeBodyColor);">
                                        <i class="fa-solid fa-desktop" style="color: var(--SmartThemeQuoteColor); font-size: 13px;"></i> 电脑端视窗与悬浮窗设置 <span style="font-size: 10px; opacity: 0.6; font-weight: normal; margin-left: 4px;">(宽屏专享)</span>
                                    </div>
                                    <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 10px; opacity: 0.7;"></i>
                                </div>
                                <div class="zero-settings-body sub-body" id="zero-settings-desktop-win-body" style="
                                    display: none;
                                    flex-direction: column;
                                    gap: 12px;
                                    padding: 0 12px 12px 12px;
                                ">
                                    <!-- 默认视窗模式 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; margin-top: 8px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">面板视窗模式</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">选择预设管理面板显示为桌面悬浮窗、全屏或侧边停靠栏。</span>
                                        </div>
                                        <select id="zero-setting-window-mode-select" class="interactable" style="padding: 4px 8px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; font-size: 12px; cursor: pointer;">
                                            <option value="fullscreen">全屏模式 (Fullscreen)</option>
                                            <option value="floating">桌面悬浮窗 (Floating Window)</option>
                                            <option value="docked_right">右侧停靠 (Dock Right)</option>
                                            <option value="docked_left">左侧停靠 (Dock Left)</option>
                                        </select>
                                    </div>

                                    <!-- 顶部栏控制按钮开关 -->
                                    <div style="display: flex; flex-direction: column; gap: 8px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor);">顶部控制栏按钮显示</strong>
                                        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
                                            <label class="interactable" style="display: flex; align-items: center; gap: 6px; font-size: 11px; cursor: pointer; color: var(--SmartThemeBodyColor);">
                                                <input type="checkbox" id="zero-setting-win-show-mode-btn" style="cursor: pointer; accent-color: var(--SmartThemeQuoteColor);"> 显示模式切换按钮
                                            </label>
                                            <label class="interactable" style="display: flex; align-items: center; gap: 6px; font-size: 11px; cursor: pointer; color: var(--SmartThemeBodyColor);">
                                                <input type="checkbox" id="zero-setting-win-show-reset-btn" style="cursor: pointer; accent-color: var(--SmartThemeQuoteColor);"> 显示位置复位按钮
                                            </label>
                                            <label class="interactable" style="display: flex; align-items: center; gap: 6px; font-size: 11px; cursor: pointer; color: var(--SmartThemeBodyColor);">
                                                <input type="checkbox" id="zero-setting-win-show-min-btn" style="cursor: pointer; accent-color: var(--SmartThemeQuoteColor);"> 显示最小化按钮
                                            </label>
                                            <label class="interactable" style="display: flex; align-items: center; gap: 6px; font-size: 11px; cursor: pointer; color: var(--SmartThemeBodyColor);">
                                                <input type="checkbox" id="zero-setting-win-show-history-btn" style="cursor: pointer; accent-color: var(--SmartThemeQuoteColor);"> 显示撤回/还原按钮
                                            </label>
                                        </div>
                                    </div>

                                    <!-- 悬浮窗位置重置 -->
                                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                        <div style="flex: 1;">
                                            <strong style="display: block; font-size: 12px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">复位悬浮窗位置与尺寸</strong>
                                            <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">重置悬浮窗坐标与尺寸至屏幕中央默认值。</span>
                                        </div>
                                        <button id="zero-setting-reset-win-btn" class="interactable" style="padding: 4px 10px; font-size: 11px; background: rgba(255,255,255,0.06); border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; color: inherit; cursor: pointer;">复位悬浮窗</button>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- 5. 对照设置 (折叠) -->
                    <div class="zero-settings-section" style="
                        display: flex;
                        flex-direction: column;
                        background: rgba(255, 255, 255, 0.03);
                        border: 1px solid var(--SmartThemeBorderColor, #444);
                        border-radius: 10px;
                        overflow: hidden;
                    ">
                        <div class="zero-settings-header interactable" id="zero-settings-contrast-toggle" style="
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 14px;
                            cursor: pointer;
                            user-select: none;
                        ">
                            <div style="font-weight: bold; font-size: 14px; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-code-compare" style="color: var(--SmartThemeQuoteColor);"></i> 对照设置
                            </div>
                            <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 12px; opacity: 0.7;"></i>
                        </div>
                        <div class="zero-settings-body" id="zero-settings-contrast-body" style="
                            display: none;
                            flex-direction: column;
                            gap: 14px;
                            padding: 0 14px 14px 14px;
                        ">
                            <!-- 内容自动匹配 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">内容相似度匹配</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">对名称不一致的条目根据文本内容相似度进行自动匹配。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-contrast-similarity-enable" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 相似度匹配阈值 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">匹配相似度阈值</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">设定内容相似度自动关联的百分比阈值 (1% - 100%)。</span>
                                </div>
                                <div style="display: flex; align-items: center; gap: 4px;">
                                    <input type="number" id="zero-setting-contrast-similarity-threshold" class="interactable" min="1" max="100" step="1" value="80" style="width: 50px; padding: 4px 6px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; text-align: center; font-size: 12px;">
                                    <span style="font-size: 12px; opacity: 0.8;">%</span>
                                </div>
                            </div>
                            <!-- 切换键位置设置 (顶部) -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">在顶部显示功能键</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在对比详情的属性对比区域下方显示「上一个」「下一个」切换按钮。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-contrast-nav-top" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 切换键位置设置 (中部) -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">在中部显示功能键</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在对比详情的预设 A 内容框下方显示「上一个」「下一个」切换按钮。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-contrast-nav-middle" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 切换键位置设置 (底部) -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">在底部显示功能键</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在对比详情的最底部显示「上一个」「下一个」切换栏。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-contrast-nav-bottom" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                        </div>
                    </div>

                    <!-- 6. 自查设置 (折叠) -->
                    <div class="zero-settings-section" style="
                        display: flex;
                        flex-direction: column;
                        background: rgba(255, 255, 255, 0.03);
                        border: 1px solid var(--SmartThemeBorderColor, #444);
                        border-radius: 10px;
                        overflow: hidden;
                    ">
                        <div class="zero-settings-header interactable" id="zero-settings-check-toggle" style="
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 14px;
                            cursor: pointer;
                            user-select: none;
                        ">
                            <div style="font-weight: bold; font-size: 14px; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-stethoscope" style="color: var(--SmartThemeQuoteColor);"></i> 自查设置
                            </div>
                            <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 12px; opacity: 0.7;"></i>
                        </div>
                        <div class="zero-settings-body" id="zero-settings-check-body" style="
                            display: none;
                            flex-direction: column;
                            gap: 14px;
                            padding: 0 14px 14px 14px;
                        ">
                            <!-- 无初始化视为问题 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">无初始化视为问题</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">将预设中未进行置空初始化的变量判定为问题变量。</span>
                                </div>
                                <label class="zero-switch">
                                    <input type="checkbox" id="zero-setting-check-treat-uninit-as-problem" class="interactable">
                                    <span class="zero-slider"></span>
                                </label>
                            </div>
                            <!-- 拼写纠错相似度阈值 -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; margin-top: 4px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">拼写纠错相似度阈值</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">设定变量自查推荐关联的拼写相似度阈值 (0.1 ~ 1.0)。</span>
                                </div>
                                <div style="display: flex; align-items: center; gap: 4px;">
                                    <input type="number" id="zero-setting-check-var-similarity-threshold" class="interactable" min="0.1" max="1.0" step="0.05" value="0.5" style="width: 60px; padding: 4px 6px; background: var(--SmartThemeChatTintColor); color: inherit; border: 1px solid var(--SmartThemeBorderColor); border-radius: 4px; text-align: center; font-size: 12px;">
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- 7. 使用教程 (折叠) -->
                    <div class="zero-settings-section" style="
                        display: flex;
                        flex-direction: column;
                        background: rgba(255, 255, 255, 0.03);
                        border: 1px solid var(--SmartThemeBorderColor, #444);
                        border-radius: 10px;
                        overflow: hidden;
                    ">
                        <div class="zero-settings-header interactable" id="zero-settings-tutorial-toggle" style="
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 14px;
                            cursor: pointer;
                            user-select: none;
                        ">
                            <div style="font-weight: bold; font-size: 14px; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-book" style="color: var(--SmartThemeQuoteColor);"></i> 使用教程
                            </div>
                            <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 12px; opacity: 0.7;"></i>
                        </div>
                        <div class="zero-settings-body" id="zero-settings-tutorial-body" style="
                            display: none;
                            flex-direction: column;
                            gap: 16px;
                            padding: 0 14px 14px 14px;
                        ">
                            <!-- 1. 快照与相机栏 -->
                            <div style="border-bottom: 1px dashed rgba(255,255,255,0.06); padding-bottom: 12px;">
                                <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                    <i class="fa-solid fa-camera" style="color: var(--SmartThemeQuoteColor); font-size: 14px;"></i>
                                    <strong style="font-size: 13px; color: var(--SmartThemeBodyColor);">快照与相机浮窗</strong>
                                </div>
                                <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.5; padding-left: 22px;">
                                    点击顶部/侧边 QR 栏的相机图标，即可弹出快照管理面板。支持一键创建快照、精准还原特定历史状态，并提供分组管理与隐藏功能，方便您快速切换条目状态。
                                </span>
                            </div>

                            <!-- 2. 对照模块 -->
                            <div style="border-bottom: 1px dashed rgba(255,255,255,0.06); padding-bottom: 12px;">
                                <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                    <i class="fa-solid fa-code-compare" style="color: var(--SmartThemeQuoteColor); font-size: 14px;"></i>
                                    <strong style="font-size: 13px; color: var(--SmartThemeBodyColor);">差异对照 (Contrast)</strong>
                                </div>
                                <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.5; padding-left: 22px;">
                                    在预设管理器中选择「对照」页，可以对两个预设的 Prompt 块进行多维度比对。支持直观的高亮 Diff 视图展示，并允许一键将单个条目的改动、新增或缺失同步到另一方。
                                </span>
                            </div>

                            <!-- 3. 缝合模块 -->
                            <div style="border-bottom: 1px dashed rgba(255,255,255,0.06); padding-bottom: 12px;">
                                <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                    <i class="fa-solid fa-scissors" style="color: var(--SmartThemeQuoteColor); font-size: 14px;"></i>
                                    <strong style="font-size: 13px; color: var(--SmartThemeBodyColor);">预设缝合 (Stitch)</strong>
                                </div>
                                <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.5; padding-left: 22px;">
                                    「缝合」模块用于灵活搬运条目。您可以将源预设 A 中的多个 Prompt 块拖拽排序或一键复制导入目标预设 B。内置了批量选择、连选、批量收藏和批量删除功能。
                                </span>
                            </div>

                            <!-- 4. 自查模块 -->
                            <div style="border-bottom: 1px dashed rgba(255,255,255,0.06); padding-bottom: 12px;">
                                <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                    <i class="fa-solid fa-circle-check" style="color: var(--SmartThemeQuoteColor); font-size: 14px;"></i>
                                    <strong style="font-size: 13px; color: var(--SmartThemeBodyColor);">合规自查与智能修正 (Checker)</strong>
                                </div>
                                <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.5; padding-left: 22px;">
                                    使用「自查」模块对指定预设进行静态检查。自动排查 XML 标签闭合、变量初始化/读取一致性，并支持<strong>一键智能自动注入缺失变量</strong>（单变量或全局批量注入）、清理冗余初始化宏与变量拼写更正，避免旧内容残留。
                                </span>
                            </div>

                            <!-- 5. 批量管理 -->
                            <div>
                                <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                    <i class="fa-solid fa-list-check" style="color: var(--SmartThemeQuoteColor); font-size: 14px;"></i>
                                    <strong style="font-size: 13px; color: var(--SmartThemeBodyColor);">批量管理与备份 (Manage)</strong>
                                </div>
                                <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.5; padding-left: 22px;">
                                    「管理」模块支持批量的预设 JSON 文件导入及删除。无需逐个手动设置，轻松同步外部他人的高级预设，并与原生预设下拉菜单无缝联动。
                                </span>
                            </div>
                        </div>
                    </div>

                    <!-- 8. 拓展热更新与运维 (折叠) -->
                    <div class="zero-settings-section" style="
                        display: flex;
                        flex-direction: column;
                        background: rgba(255, 255, 255, 0.03);
                        border: 1px solid var(--SmartThemeBorderColor, #444);
                        border-radius: 10px;
                        overflow: hidden;
                    ">
                        <div class="zero-settings-header interactable" id="zero-settings-reload-toggle" style="
                            display: flex;
                            align-items: center;
                            justify-content: space-between;
                            padding: 14px;
                            cursor: pointer;
                            user-select: none;
                        ">
                            <div style="font-weight: bold; font-size: 14px; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-rotate" style="color: var(--SmartThemeQuoteColor);"></i> 拓展热更新与重载
                            </div>
                            <i class="fa-solid fa-chevron-right zero-settings-chevron" style="transition: transform 0.15s; font-size: 12px; opacity: 0.7;"></i>
                        </div>
                        <div class="zero-settings-body" id="zero-settings-reload-body" style="
                            display: none;
                            flex-direction: column;
                            gap: 14px;
                            padding: 0 14px 14px 14px;
                        ">
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 20px; margin-top: 8px;">
                                <div style="flex: 1;">
                                    <strong style="display: block; font-size: 13px; font-weight: 600; color: var(--SmartThemeBodyColor); margin-bottom: 2px;">无缝热重载 Zero 拓展</strong>
                                    <span style="display: block; font-size: 11px; color: var(--SmartThemeEmColor, #999); line-height: 1.4;">在酒馆中更新或修改本拓展后，无需按 F5 刷新整个网页。点击此按钮或在聊天框输入 <code style="background: transparent; color: var(--SmartThemeQuoteColor);">/zero-reload</code> 即可瞬间热更新 Zero 拓展。</span>
                                </div>
                                <button id="zero-trigger-hot-reload-btn" class="interactable" style="padding: 8px 14px; font-size: 12px; font-weight: bold; border-radius: 6px; background: rgba(123, 140, 222, 0.2); color: var(--SmartThemeQuoteColor); border: 1px solid rgba(123, 140, 222, 0.4); cursor: pointer; white-space: nowrap;">
                                    <i class="fa-solid fa-bolt" style="margin-right: 4px;"></i> ⚡ 立即热更新
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;

    if (!$('#zero-styles').length) {
        $('head').append(`
            <style id="zero-styles">
                #stitch-target-peek-drawer {
                    position: absolute !important;
                    right: 12px;
                    bottom: 12px;
                    width: 320px;
                    height: 38px; /* Collapsed state */
                }
                #stitch-target-peek-drawer.expanded {
                    height: 400px; /* Expanded height on desktop */
                    max-height: calc(100% - 24px);
                }
                #stitch-target-peek-drawer.expanded #stitch-peek-body {
                    display: flex !important;
                }
                @media (max-width: 768px) {
                    #stitch-target-peek-drawer {
                        width: calc(100% - 24px) !important;
                        left: 12px;
                        right: 12px !important;
                        bottom: 12px !important;
                    }
                    #stitch-target-peek-drawer.expanded {
                        height: 60% !important; /* On mobile, cover 60% */
                        max-height: 80vh !important;
                    }
                }
                .stitch-peek-insert-btn {
                    transition: all 0.15s ease;
                }
                .stitch-peek-insert-btn:hover {
                    opacity: 1 !important;
                    color: var(--SmartThemeQuoteColor, #7b8cde) !important;
                    transform: scale(1.2);
                }
                .manage-preset-rename {
                    transition: opacity 0.15s ease;
                }
                .manage-preset-rename:hover {
                    opacity: 1 !important;
                    color: var(--SmartThemeQuoteColor, #7b8cde);
                }
                .zero-settings-option-card {
                     display: flex;
                     align-items: flex-start;
                     gap: 12px;
                     padding: 12px;
                     background: rgba(255, 255, 255, 0.02);
                     border: 1px solid transparent;
                     border-radius: 8px;
                     cursor: pointer;
                     transition: all 0.15s ease-out;
                 }
                 .zero-settings-option-card:hover {
                     background: rgba(255, 255, 255, 0.05) !important;
                 }
                 .zero-settings-option-card.active {
                     border-color: var(--SmartThemeQuoteColor, #7b8cde) !important;
                     background: rgba(255, 255, 255, 0.05) !important;
                 }
                 .zero-settings-chevron.expanded {
                     transform: rotate(90deg);
                 }
                 .zero-settings-section {
                     flex-shrink: 0 !important;
                 }
            </style>
        `);
    }

    $('body').append(panelHtml);

    const panelEl = document.getElementById(PANEL_ID);
    if (panelEl) {
        const navHandle = panelEl.querySelector('.zero-tabs-nav');
        WindowManager.initDraggable(panelEl, navHandle);
        WindowManager.applyWindowMode();
        setupPanelSwipeGestures(panelEl);
    }

    $(`#${PANEL_ID} .zero-tab-link`).on('click', function(e) {
        const tab = $(this).data('tab');
        localStorage.setItem('zero_last_main_tab', tab);
        
        const isActive = $(this).hasClass('active');
        if (isActive) {
            if (e.originalEvent) {
                const state = UiStateManager.get();
                if (state.tabBarPosition === 'bottom' && state.clickActiveTabToExit === true) {
                    closePanel();
                    return;
                }
            }
            return; // Avoid redundant tab re-render
        }

        $(`#${PANEL_ID} .zero-tab-link`).removeClass('active');
        $(this).addClass('active');

        // Toggle active border styles fast
        const isBottom = UiStateManager.get().tabBarPosition === 'bottom';
        $(`#${PANEL_ID} .zero-tab-link`).css({ 'font-weight': 'normal', 'opacity': '0.55', 'color': 'inherit', 'background': 'transparent', 'border-bottom': 'none', 'border-top': 'none' }).find('i').css('color', 'inherit');
        $(this).css({
            'font-weight': 'bold',
            'opacity': '1',
            'color': 'var(--SmartThemeQuoteColor)',
            'background': 'rgba(255, 255, 255, 0.02)',
            'border-bottom': isBottom ? 'none' : '3px solid var(--SmartThemeQuoteColor)',
            'border-top': isBottom ? '3px solid var(--SmartThemeQuoteColor)' : 'none'
        }).find('i').css('color', 'var(--SmartThemeQuoteColor)');

        $(`#${PANEL_ID} .zero-tab-content`).css('display', 'none');
        $(`#zero-tab-${tab}`).css('display', 'flex');
        
        renderTabContent(tab);
    });

    $(`#zero-panel-close`).on('click', () => closePanel());

    $('body').off('click', '#zero-history-undo').on('click', '#zero-history-undo', async function() {
        const $btn = $(this);
        if ($btn.prop('disabled')) return;
        $('#zero-history-undo, #zero-history-redo')
            .prop('disabled', true)
            .css('opacity', '0.4')
            .css('cursor', 'default');
        try {
            await HistoryManager.undo();
        } finally {
            HistoryManager.updateButtonsState();
        }
    });

    $('body').off('click', '#zero-history-redo').on('click', '#zero-history-redo', async function() {
        const $btn = $(this);
        if ($btn.prop('disabled')) return;
        $('#zero-history-undo, #zero-history-redo')
            .prop('disabled', true)
            .css('opacity', '0.4')
            .css('cursor', 'default');
        try {
            await HistoryManager.redo();
        } finally {
            HistoryManager.updateButtonsState();
        }
    });

    $(window).off('zero-history-changed.zero').on('zero-history-changed.zero', async () => {
        _presetsLastFetch = 0; // Force cache invalidation so fresh preset list renders
        renderedTabs.clear();  // Clear tab rendering cache so all tabs reload fresh data
        await refreshActiveTab();
    });

    // 折叠切换监听
    $('body').off('click', '#zero-settings-toast-toggle').on('click', '#zero-settings-toast-toggle', function() {
        const $body = $('#zero-settings-toast-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    $('body').off('click', '#zero-settings-decouple-toggle').on('click', '#zero-settings-decouple-toggle', function() {
        const $body = $('#zero-settings-decouple-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    $('body').off('click', '#zero-settings-stitch-toggle').on('click', '#zero-settings-stitch-toggle', function() {
        const $body = $('#zero-settings-stitch-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    $('body').off('click', '#zero-settings-ui-toggle').on('click', '#zero-settings-ui-toggle', function() {
        const $body = $('#zero-settings-ui-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    $('body').off('click', '#zero-settings-contrast-toggle').on('click', '#zero-settings-contrast-toggle', function() {
        const $body = $('#zero-settings-contrast-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    $('body').off('click', '#zero-settings-check-toggle').on('click', '#zero-settings-check-toggle', function() {
        const $body = $('#zero-settings-check-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    $('body').off('click', '#zero-settings-tutorial-toggle').on('click', '#zero-settings-tutorial-toggle', function() {
        const $body = $('#zero-settings-tutorial-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    // 子折叠：导航与状态栏设置
    $('body').off('click', '#zero-settings-nav-status-toggle').on('click', '#zero-settings-nav-status-toggle', function() {
        const $body = $('#zero-settings-nav-status-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    // 子折叠：快照弹窗设置
    $('body').off('click', '#zero-settings-snapshot-modal-toggle').on('click', '#zero-settings-snapshot-modal-toggle', function() {
        const $body = $('#zero-settings-snapshot-modal-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    // 子折叠：热更新与重载设置
    $('body').off('click', '#zero-settings-reload-toggle').on('click', '#zero-settings-reload-toggle', function() {
        const $body = $('#zero-settings-reload-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    // 触发热更新按钮
    $('body').off('click', '#zero-trigger-hot-reload-btn').on('click', '#zero-trigger-hot-reload-btn', async function() {
        if (typeof window.Zero?.reload === 'function') {
            await window.Zero.reload();
        } else {
            toastr.error('热重载未就绪');
        }
    });

    // 通知开关监听
    $('body').off('change', '#zero-setting-toast-switch').on('change', '#zero-setting-toast-switch', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ toastOnSnapshotSwitch: checked });
        toastr.success(checked ? '已开启快照切换提示' : '已关闭快照切换提示');
    });

    $('body').off('change', '#zero-setting-toast-overwrite').on('change', '#zero-setting-toast-overwrite', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ toastOnSnapshotOverwrite: checked });
        toastr.success(checked ? '已开启快照覆盖提示' : '已关闭快照覆盖提示');
    });

    $('body').off('change', '#zero-setting-toast-stitch').on('change', '#zero-setting-toast-stitch', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ toastOnPresetStitch: checked });
        toastr.success(checked ? '已开启预设缝合提示' : '已关闭预设缝合提示');
    });

    $('body').off('change', '#zero-setting-confirm-snapshot').on('change', '#zero-setting-confirm-snapshot', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ confirmOnSnapshot: checked });
        toastr.success(checked ? '已开启快照二次确认' : '已关闭快照二次确认');
    });

    $('body').off('change', '#zero-setting-enable-op-log').on('change', '#zero-setting-enable-op-log', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ enablePresetOpLog: checked });
        toastr.success(checked ? '已开启预设操作日志记录' : '已关闭预设操作日志记录');
    });

    $('body').off('change', '#zero-setting-ui-search-anim').on('change', '#zero-setting-ui-search-anim', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ searchBarAnimation: checked });
        toastr.success(checked ? '已开启搜索框展开动画' : '已关闭搜索框展开动画');
    });

    $('body').off('change', '#zero-setting-ui-avoid-statusbar').on('change', '#zero-setting-ui-avoid-statusbar', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ avoidStatusbar: checked });
        applyAvoidStatusbar();
        toastr.success(checked ? '已开启避让状态栏' : '已关闭避让状态栏');
    });

    $('body').off('change', '#zero-setting-ui-tab-style').on('change', '#zero-setting-ui-tab-style', function() {
        const val = $(this).val();
        UiStateManager.save({ tabTitleStyle: val });
        applyTabSettings();
        toastr.success('Tab 标题样式已更新');
    });

    $('body').off('change', '#zero-setting-ui-tab-pos').on('change', '#zero-setting-ui-tab-pos', function() {
        const val = $(this).val();
        UiStateManager.save({ tabBarPosition: val });
        applyTabSettings();
        toastr.success('Tab 栏位置已更新');
    });

    $('body').off('change', '#zero-setting-ui-active-exit').on('change', '#zero-setting-ui-active-exit', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ clickActiveTabToExit: checked });
        applyTabSettings();
        toastr.success(checked ? '已开启激活 Tab 点击退出' : '已关闭激活 Tab 点击退出');
    });

    $('body').off('change', '#zero-setting-ui-snapshot-win-mode').on('change', '#zero-setting-ui-snapshot-win-mode', function() {
        const val = $(this).val();
        UiStateManager.save({ snapshotWindowMode: val });
        toastr.success('快照窗口模式已更新');
    });

    $('body').off('change', '#zero-setting-ui-show-win-mode-btn').on('change', '#zero-setting-ui-show-win-mode-btn', function() {
        const checked = $(this).is(':checked');
        const state = UiStateManager.get();
        const ws = state.windowState || {};
        ws.showWinModeBtn = checked;
        UiStateManager.save({ showWinModeBtn: checked, windowState: ws });
        import('./window.js').then(m => m.WindowManager.applyWindowMode());
        toastr.success(checked ? '已开启显示模式切换按钮' : '已关闭显示模式切换按钮');
    });

    $('body').off('change', '#zero-setting-ui-show-win-min-btn').on('change', '#zero-setting-ui-show-win-min-btn', function() {
        const checked = $(this).is(':checked');
        const state = UiStateManager.get();
        const ws = state.windowState || {};
        ws.showWinMinimizeBtn = checked;
        UiStateManager.save({ showWinMinimizeBtn: checked, windowState: ws });
        import('./window.js').then(m => m.WindowManager.applyWindowMode());
        toastr.success(checked ? '已开启显示最小化悬浮球按钮' : '已关闭显示最小化悬浮球按钮');
    });

    $('body').off('change', '#zero-setting-ui-ball-autohide').on('change', '#zero-setting-ui-ball-autohide', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ enableBallAutoHide: checked });
        import('./floating-ball.js').then(m => m.FloatingBall.updateAutoHideState()).catch(() => {});
        toastr.success(checked ? '已开启悬浮球贴边半隐' : '已关闭悬浮球贴边半隐');
    });

    $('body').off('change', '#zero-setting-ui-show-stream-btn').on('change', '#zero-setting-ui-show-stream-btn', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ showStreamBtn: checked });
        toastr.success(checked ? '已开启显示流式切换按钮' : '已关闭显示流式切换按钮');
    });

    $('body').off('change', '#zero-setting-ui-swipe-gestures').on('change', '#zero-setting-ui-swipe-gestures', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ enableSwipeGestures: checked });
        $('#zero-setting-ui-swipe-down-action-wrap').css('opacity', checked ? '1' : '0.5').find('#zero-setting-ui-swipe-down-action').prop('disabled', !checked);
        toastr.success(checked ? '已开启手势滑动操作适配' : '已关闭手势滑动操作适配');
    });

    $('body').off('change', '#zero-setting-ui-swipe-down-action').on('change', '#zero-setting-ui-swipe-down-action', function() {
        const val = $(this).val();
        UiStateManager.save({ swipeDownAction: val });
        toastr.success('下滑手势操作已更新');
    });

    $('body').off('change', '#zero-setting-ui-modal-style').on('change', '#zero-setting-ui-modal-style', function() {
        const val = $(this).val();
        UiStateManager.save({ snapshotModalStyle: val });
        toastr.success('快照弹窗样式已更新');
    });

    $('body').off('change', '#zero-setting-ui-modal-anim').on('change', '#zero-setting-ui-modal-anim', function() {
        const val = $(this).val();
        UiStateManager.save({ snapshotModalAnimation: val });
        toastr.success('快照弹窗动效已更新');
    });

    $('body').off('change', '#zero-setting-compat-baibai-groups').on('change', '#zero-setting-compat-baibai-groups', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ compatBaibaiGroups: checked });
        toastr.success(checked ? '已开启柏宝箱预设分组适配' : '已关闭柏宝箱预设分组适配');
        renderedTabs.delete('stitch');
        renderedTabs.delete('contrast');
        renderedTabs.delete('manage');
        if (_stitch && typeof _stitch.renderStitchList === 'function') {
            _stitch.renderStitchList(false);
        }
    });

    $('body').off('change', '#zero-setting-stitch-group-display').on('change', '#zero-setting-stitch-group-display', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ stitchGroupByPresetGroup: checked });
        toastr.success(checked ? '已开启缝合界面预设分组显示' : '已关闭缝合界面预设分组显示');
        renderedTabs.delete('stitch');
        if (_stitch && typeof _stitch.renderStitchList === 'function') {
            _stitch.renderStitchList(false);
        }
    });

    $('body').off('change', '#zero-setting-stitch-collapse-b').on('change', '#zero-setting-stitch-collapse-b', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ collapseTargetBOnStitch: checked });
        toastr.success(checked ? '已开启缝合成功后自动折叠' : '已关闭缝合成功后自动折叠');
    });

    $('body').off('change', '#zero-setting-stitch-auto-migrate-regex').on('change', '#zero-setting-stitch-auto-migrate-regex', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ autoMigrateBoundRegex: checked });
        toastr.success(checked ? '已开启缝合条目时自动迁移正则' : '已关闭缝合条目时自动迁移正则');
    });

    $('body').off('change', '#zero-setting-stitch-regex-badge-mode').on('change', '#zero-setting-stitch-regex-badge-mode', function() {
        const val = $(this).val();
        UiStateManager.save({ stitchRegexBadgeMode: val });
        toastr.success('已更新缝合界面绑定正则展示模式');
        renderedTabs.delete('stitch');
        if (_stitch && typeof _stitch.renderStitchList === 'function') {
            _stitch.renderStitchList(false);
        }
    });

    $('body').off('change', '#zero-setting-stitch-auto-toggle-regex').on('change', '#zero-setting-stitch-auto-toggle-regex', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ autoToggleBoundRegex: checked });
        toastr.success(checked ? '已开启开关条目时同步开关关联正则' : '已关闭开关条目时同步开关关联正则');
    });

    $('body').off('change', '#zero-setting-ui-tab-size').on('change', '#zero-setting-ui-tab-size', function() {
        const val = $(this).val();
        UiStateManager.save({ tabTitleSize: val });
        applyTabSettings();
        toastr.success('Tab 标题大小已更新');
    });

    $('body').off('input', '#zero-setting-ui-modal-scale').on('input', '#zero-setting-ui-modal-scale', function() {
        const val = $(this).val();
        $('#zero-setting-ui-modal-scale-val').text(`${val}%`);
    });

    $('body').off('change', '#zero-setting-ui-modal-scale').on('change', '#zero-setting-ui-modal-scale', function() {
        const val = parseInt($(this).val());
        UiStateManager.save({ snapshotModalScale: val });
        toastr.success('快照弹窗尺寸已更新');
    });

    $('body').off('change', '#zero-setting-migrate-compare').on('change', '#zero-setting-migrate-compare', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ migrateContentCompare: checked });
        toastr.success(checked ? '已开启预设迁移内容对比' : '已关闭预设迁移内容对比（加载将更快速）');
    });

    $('body').off('change', '#zero-setting-ui-inject-qr').on('change', '#zero-setting-ui-inject-qr', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ injectQrBarButton: checked });
        if (typeof window.updateZeroQrBarButtonInjection === 'function') {
            window.updateZeroQrBarButtonInjection();
        }
        toastr.success(checked ? '已开启 QR 侧边栏按钮注入' : '已关闭 QR 侧边栏按钮注入');
    });

    $('body').off('change', '#zero-setting-ui-inject-extmenu').on('change', '#zero-setting-ui-inject-extmenu', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ injectExtensionMenu: checked });
        injectExtensionButton();
        toastr.success(checked ? '已开启魔法棒扩展菜单注入' : '已关闭魔法棒扩展菜单注入');
    });

    $('body').off('change', '#zero-setting-ui-show-scrollbar').on('change', '#zero-setting-ui-show-scrollbar', function() {
        const checked = $(this).is(':checked');
        UiStateManager.save({ showScrollbar: checked });
        applyScrollbarVisibility(checked);
        toastr.success(checked ? '已开启界面滚动条显示' : '已隐藏界面滚动条');
    });

    $('body').off('change', '.zero-snapshot-action-cb').on('change', '.zero-snapshot-action-cb', function() {
        const selected = [];
        $('.zero-snapshot-action-cb:checked').each(function() {
            selected.push($(this).val());
        });
        UiStateManager.save({ entryActions: selected });
        toastr.success('已更新快照条目快捷图标配置');
    });

    // 解耦模式单选卡片点击
    $('body').off('click', '.zero-settings-option-card').on('click', '.zero-settings-option-card', function() {
        const val = $(this).data('val') === true;
        $(`input[name="zero-setting-decouple"][value="${val}"]`).prop('checked', true);
        $('.zero-settings-option-card').removeClass('active');
        $(this).addClass('active');

        // Save
        const currentVal = UiStateManager.get().decoupleJailbreak === true;
        if (currentVal !== val) {
            UiStateManager.save({ decoupleJailbreak: val });
            toastr.success(val ? '已开启完全解耦模式' : '已关闭完全解耦模式（快照将管理全部参数）');
        }
    });

    // 子折叠：主题与配色外观设置
    $('body').off('click', '#zero-settings-theme-toggle').on('click', '#zero-settings-theme-toggle', function() {
        const $body = $('#zero-settings-theme-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    // 子折叠：电脑端视窗与悬浮窗设置
    $('body').off('click', '#zero-settings-desktop-win-toggle').on('click', '#zero-settings-desktop-win-toggle', function() {
        const $body = $('#zero-settings-desktop-win-body');
        const $chevron = $(this).find('.zero-settings-chevron');
        $body.slideToggle(150, function() {
            if ($body.is(':visible')) {
                $body.css('display', 'flex');
                $chevron.addClass('expanded');
            } else {
                $chevron.removeClass('expanded');
            }
        });
    });

    // 主题下拉切换
    $('body').off('change', '#zero-setting-theme-select').on('change', '#zero-setting-theme-select', function() {
        const val = $(this).val();
        ThemeManager.saveSettings({ activeTheme: val });
        renderSettingsTab();
        toastr.success('已切换主题配色方案');
    });

    // 调色板颜色修改 (Live preview)
    const updateCustomPaletteFromInputs = () => {
        const colors = {
            accent: $('#zero-color-accent').val(),
            bg: $('#zero-color-bg').val(),
            cardBg: $('#zero-color-cardBg').val(),
            text: $('#zero-color-text').val(),
            muted: $('#zero-color-muted').val(),
            border: $('#zero-color-border').val(),
        };
        const settings = ThemeManager.getSettings();
        if (settings.activeTheme && !BUILTIN_THEMES[settings.activeTheme] && settings.customThemes?.[settings.activeTheme]) {
            settings.customThemes[settings.activeTheme].colors = { ...settings.customThemes[settings.activeTheme].colors, ...colors };
            ThemeManager.saveSettings({ customThemes: settings.customThemes });
        } else {
            ThemeManager.saveSettings({ customPalette: { ...settings.customPalette, ...colors } });
        }
    };

    $('body').off('input change', '#zero-color-accent, #zero-color-bg, #zero-color-cardBg, #zero-color-text, #zero-color-muted, #zero-color-border')
        .on('input change', '#zero-color-accent, #zero-color-bg, #zero-color-cardBg, #zero-color-text, #zero-color-muted, #zero-color-border', function() {
            updateCustomPaletteFromInputs();
        });

    // 保存为新配色按钮
    $('body').off('click', '#zero-save-custom-theme-btn').on('click', '#zero-save-custom-theme-btn', function() {
        const colors = {
            accent: $('#zero-color-accent').val(),
            bg: $('#zero-color-bg').val(),
            cardBg: $('#zero-color-cardBg').val(),
            text: $('#zero-color-text').val(),
            muted: $('#zero-color-muted').val(),
            border: $('#zero-color-border').val(),
        };
        const name = prompt('请输入新配色方案的名称：', '自定义配色 ' + (Object.keys(ThemeManager.getSettings().customThemes || {}).length + 1));
        if (name && name.trim()) {
            const newTheme = ThemeManager.saveCustomTheme(name.trim(), colors);
            renderSettingsTab();
            toastr.success(`已保存全新配色方案：「${newTheme.name}」`);
        }
    });

    // 删除当前配色按钮
    $('body').off('click', '#zero-delete-custom-theme-btn').on('click', '#zero-delete-custom-theme-btn', function() {
        const settings = ThemeManager.getSettings();
        const activeId = settings.activeTheme;
        if (activeId && !BUILTIN_THEMES[activeId]) {
            const themeConfig = ThemeManager.getThemeConfig(activeId);
            if (confirm(`确定要删除自定义配色方案「${themeConfig.name}」吗？`)) {
                ThemeManager.deleteCustomTheme(activeId);
                renderSettingsTab();
                toastr.success('已删除自定义配色方案');
            }
        }
    });

    let opacitySaveTimer = null;
    $('body').off('input', '#zero-setting-theme-opacity').on('input', '#zero-setting-theme-opacity', function() {
        const val = parseInt($(this).val());
        $('#zero-setting-theme-opacity-val').text(`${val}%`);
        if (opacitySaveTimer) clearTimeout(opacitySaveTimer);
        opacitySaveTimer = setTimeout(() => {
            ThemeManager.saveSettings({ bgOpacity: val / 100 });
        }, 100);
    });

    // 背景图片 URL 修改
    $('body').off('change', '#zero-setting-theme-bgurl').on('change', '#zero-setting-theme-bgurl', function() {
        const url = $(this).val().trim();
        ThemeManager.saveSettings({ bgImageUrl: url });
        toastr.success(url ? '已更新背景图片' : '已清除背景图片');
    });

    // 清空背景图按钮
    $('body').off('click', '#zero-clear-theme-bgurl-btn').on('click', '#zero-clear-theme-bgurl-btn', function() {
        $('#zero-setting-theme-bgurl').val('');
        ThemeManager.saveSettings({ bgImageUrl: '' });
        toastr.success('已清除背景图片');
    });

    // 字体选择
    $('body').off('change', '#zero-setting-theme-font-select').on('change', '#zero-setting-theme-font-select', function() {
        const val = $(this).val();
        if (val === 'custom') {
            $('#zero-theme-custom-font-input-box').slideDown(150);
        } else {
            $('#zero-theme-custom-font-input-box').slideUp(150);
            ThemeManager.saveSettings({ fontFamily: val });
            toastr.success('已更新面板字体');
        }
    });

    // 自定义字体 / CSS 输入
    $('body').off('change', '#zero-setting-theme-custom-font').on('change', '#zero-setting-theme-custom-font', function() {
        const fontInput = $(this).val().trim();
        if (fontInput) {
            ThemeManager.saveSettings({ fontFamily: fontInput });
            toastr.success('已应用自定义网络字体与 CSS 规则');
        }
    });

    // 字号调节
    $('body').off('input', '#zero-setting-theme-fontsize').on('input', '#zero-setting-theme-fontsize', function() {
        const val = parseInt($(this).val());
        $('#zero-setting-theme-fontsize-val').text(`${val}px`);
        ThemeManager.saveSettings({ fontSize: `${val}px` });
    });

    // 桌面视窗与悬浮窗控制
    const handleModeSwitch = (mode) => {
        WindowManager.saveSettings({ mode });
        const modeNames = { fullscreen: '全屏模式', floating: '桌面悬浮窗模式', docked_right: '右侧停靠模式', docked_left: '左侧停靠模式' };
        toastr.success(`已切换至：${modeNames[mode] || mode}`);
        $('#zero-setting-window-mode-select').val(mode);
    };

    $('body').off('click', '#zero-window-mode-btn').on('click', '#zero-window-mode-btn', function() {
        const settings = WindowManager.getSettings();
        const modes = ['fullscreen', 'floating', 'docked_right', 'docked_left'];
        const currentIdx = modes.indexOf(settings.mode || 'fullscreen');
        const nextMode = modes[(currentIdx + 1) % modes.length];
        handleModeSwitch(nextMode);
    });

    $('body').off('change', '#zero-setting-window-mode-select').on('change', '#zero-setting-window-mode-select', function() {
        handleModeSwitch($(this).val());
    });

    // 顶部控制栏按钮显隐开关
    $('body').off('change', '#zero-setting-win-show-mode-btn').on('change', '#zero-setting-win-show-mode-btn', function() {
        WindowManager.saveSettings({ showWinModeBtn: $(this).is(':checked') });
    });
    $('body').off('change', '#zero-setting-win-show-reset-btn').on('change', '#zero-setting-win-show-reset-btn', function() {
        WindowManager.saveSettings({ showWinResetBtn: $(this).is(':checked') });
    });
    $('body').off('change', '#zero-setting-win-show-min-btn').on('change', '#zero-setting-win-show-min-btn', function() {
        WindowManager.saveSettings({ showWinMinimizeBtn: $(this).is(':checked') });
    });
    $('body').off('change', '#zero-setting-win-show-history-btn').on('change', '#zero-setting-win-show-history-btn', function() {
        WindowManager.saveSettings({ showHistoryBtns: $(this).is(':checked') });
    });

    // 重置悬浮窗位置与尺寸
    $('body').off('click', '#zero-window-reset-btn, #zero-setting-reset-win-btn').on('click', '#zero-window-reset-btn, #zero-setting-reset-win-btn', function() {
        WindowManager.resetPosition();
        $('#zero-setting-window-mode-select').val('floating');
        toastr.success('已重置悬浮窗位置与尺寸');
    });

    // 最小化窗口
    $('body').off('click', '#zero-window-minimize-btn').on('click', '#zero-window-minimize-btn', function() {
        WindowManager.minimize();
    });

    $('#contrast-auto-match').on('click', () => _contrast.performAutoMatch(true));
    $('#contrast-start').on('click', () => _contrast.startComparison());
    $('#contrast-summary-btn').on('click', () => _contrast.showContrastSummaryModal());
    $('#manage-manual-matches').on('click', () => _contrast.showManualLinksManager());
    $('#contrast-standalone-regex').on('click', async () => {
        const nameA = $('#contrast-preset-a').val();
        const nameB = $('#contrast-preset-b').val();
        const { showStandaloneRegexManagerModal } = await import('./utils.js');
        showStandaloneRegexManagerModal(nameA, nameB, () => _contrast.performAutoMatch(true));
    });

    const autoMigrateInit = UiStateManager.get().autoMigrateBoundRegex !== false;
    $('#contrast-auto-migrate-regex-toggle').prop('checked', autoMigrateInit);
    $('#contrast-auto-migrate-regex-toggle').on('change', function() {
        UiStateManager.save({ autoMigrateBoundRegex: $(this).is(':checked') });
    });

    const initDiffOnly = localStorage.getItem('zero_contrast_diff_only') === 'true';
    const $diffToggle = $('#contrast-diff-only-toggle');
    if (initDiffOnly) {
        $diffToggle.css({
            background: 'var(--SmartThemeQuoteColor, #7b8cde)',
            color: '#fff',
            borderColor: 'var(--SmartThemeQuoteColor, #7b8cde)'
        });
    } else {
        $diffToggle.css({
            background: 'rgba(255,255,255,0.05)',
            color: 'inherit',
            borderColor: 'var(--SmartThemeBorderColor)'
        });
    }

    $('body').off('click', '#contrast-diff-only-toggle').on('click', '#contrast-diff-only-toggle', function() {
        const current = localStorage.getItem('zero_contrast_diff_only') === 'true';
        const next = !current;
        localStorage.setItem('zero_contrast_diff_only', next.toString());
        if (next) {
            $(this).css({
                background: 'var(--SmartThemeQuoteColor, #7b8cde)',
                color: '#fff',
                borderColor: 'var(--SmartThemeQuoteColor, #7b8cde)'
            });
            toastr.info('已开启：仅显示差异条目');
        } else {
            $(this).css({
                background: 'rgba(255,255,255,0.05)',
                color: 'inherit',
                borderColor: 'var(--SmartThemeBorderColor)'
            });
            toastr.info('已关闭：显示全部条目');
        }
        _contrast.performAutoMatch();
    });

    $('#contrast-preset-a').on('change', function() {
        $('#contrast-search-input').val('');
        $('#contrast-search-clear').hide();
        localStorage.setItem('zero_last_a', $(this).val());
        _contrast.performAutoMatch(true);
    });
    $('#contrast-preset-b').on('change', function() {
        $('#contrast-search-input').val('');
        $('#contrast-search-clear').hide();
        localStorage.setItem('zero_last_b', $(this).val());
        _contrast.performAutoMatch(true);
    });

    let contrastSearchTimeout = null;

    // Contrast Settings Event Listeners
    $('body').off('change', '#zero-setting-contrast-similarity-enable').on('change', '#zero-setting-contrast-similarity-enable', function() {
        const checked = $(this).is(':checked');
        localStorage.setItem('zero_contrast_similarity_enable', checked.toString());
        _contrast.performAutoMatch(true);
    });

    $('body').off('input change', '#zero-setting-contrast-similarity-threshold').on('input change', '#zero-setting-contrast-similarity-threshold', function(e) {
        const rawVal = $(this).val();
        if (e.type === 'change' || (rawVal !== '' && !isNaN(parseInt(rawVal)))) {
            let val = parseInt(rawVal);
            if (isNaN(val) || val < 1) val = 1;
            if (val > 100) val = 100;
            if (e.type === 'change') {
                $(this).val(val);
            }
            localStorage.setItem('zero_contrast_similarity_threshold', val.toString());
            clearTimeout(contrastSearchTimeout);
            contrastSearchTimeout = setTimeout(() => {
                _contrast.performAutoMatch();
            }, 500);
        }
    });

    $('body').off('change', '#zero-setting-contrast-nav-top').on('change', '#zero-setting-contrast-nav-top', function() {
        const checked = $(this).is(':checked');
        localStorage.setItem('zero_contrast_nav_top', checked.toString());
    });

    $('body').off('change', '#zero-setting-contrast-nav-middle').on('change', '#zero-setting-contrast-nav-middle', function() {
        const checked = $(this).is(':checked');
        localStorage.setItem('zero_contrast_nav_middle', checked.toString());
    });

    $('body').off('change', '#zero-setting-contrast-nav-bottom').on('change', '#zero-setting-contrast-nav-bottom', function() {
        const checked = $(this).is(':checked');
        localStorage.setItem('zero_contrast_nav_bottom', checked.toString());
    });

    // Check Settings Event Listeners
    $('body').off('change', '#zero-setting-check-treat-uninit-as-problem').on('change', '#zero-setting-check-treat-uninit-as-problem', function() {
        const checked = $(this).is(':checked');
        localStorage.setItem('zero_check_treat_uninit_as_problem', checked.toString());
        const selectedPreset = $('#check-preset-select').val();
        if (selectedPreset && _checker && _checker.Checker) {
            _checker.Checker.refreshResultsInPlace(selectedPreset);
        }
    });

    $('body').off('input change', '#zero-setting-check-var-similarity-threshold').on('input change', '#zero-setting-check-var-similarity-threshold', function(e) {
        const rawVal = $(this).val();
        if (e.type === 'change' || (rawVal !== '' && !isNaN(parseFloat(rawVal)))) {
            let val = parseFloat(rawVal);
            if (isNaN(val)) val = 0.5;
            val = Math.max(0.1, Math.min(1.0, val));
            if (e.type === 'change') {
                $(this).val(val);
            }
            localStorage.setItem('zero_check_var_similarity_threshold', val.toString());
            const selectedPreset = $('#check-preset-select').val();
            if (selectedPreset && _checker && _checker.Checker) {
                _checker.Checker.refreshResultsInPlace(selectedPreset);
            }
        }
    });
    $('body').off('input', '#contrast-search-input').on('input', '#contrast-search-input', function() {
        const query = $(this).val().trim();
        if (query) {
            $('#contrast-search-clear').show();
        } else {
            $('#contrast-search-clear').hide();
        }
        
        clearTimeout(contrastSearchTimeout);
        contrastSearchTimeout = setTimeout(() => {
            _contrast.performAutoMatch();
        }, 250); // 250ms delay for fast responsiveness
    });

    $('body').off('click', '#contrast-search-clear').on('click', '#contrast-search-clear', function() {
        $('#contrast-search-input').val('');
        $('#contrast-search-clear').hide();
        clearTimeout(contrastSearchTimeout);
        _contrast.performAutoMatch();
    });

    $('body').off('click', '#contrast-search-toggle').on('click', '#contrast-search-toggle', function() {
        const $container = $('#contrast-search-container');
        const isCollapsed = $container.css('display') === 'none';
        if (isCollapsed) {
            $container.css('display', 'flex');
            $(this).css('background', 'var(--SmartThemeQuoteColor)').css('color', 'white');
            $('#contrast-search-input').focus();
        } else {
            $container.css('display', 'none');
            $(this).css('background', 'rgba(255,255,255,0.05)').css('color', 'inherit');
        }
    });

    $('body').off('click', '.contrast-search-filter-badge').on('click', '.contrast-search-filter-badge', function() {
        $(this).toggleClass('active');
        if ($(this).hasClass('active')) {
            $(this).css('background', 'var(--SmartThemeQuoteColor)').css('color', 'white').css('opacity', '1');
        } else {
            $(this).css('background', 'rgba(255,255,255,0.08)').css('color', 'inherit').css('opacity', '0.5');
        }
        clearTimeout(contrastSearchTimeout);
        _contrast.performAutoMatch();
    });

    $('#stitch-preset-source').on('change', function() {
        $('#stitch-search-input').val('');
        $('#stitch-search-clear').hide();
        $('#stitch-peek-search-input').val('');
        $('#stitch-peek-search-clear').hide();
        localStorage.setItem('zero_last_stitch_a', $(this).val());
        _stitch.renderStitchList();
    });
    $('#stitch-preset-target').on('change', function() {
        $('#stitch-search-input').val('');
        $('#stitch-search-clear').hide();
        $('#stitch-peek-search-input').val('');
        $('#stitch-peek-search-clear').hide();
        localStorage.setItem('zero_last_stitch_b', $(this).val());
        _stitch.renderStitchList();
    });

    let searchTimeout = null;
    $('body').off('input', '#stitch-search-input').on('input', '#stitch-search-input', function() {
        const query = $(this).val().trim();
        if (query) {
            $('#stitch-search-clear').show();
        } else {
            $('#stitch-search-clear').hide();
        }
        
        clearTimeout(searchTimeout);
        searchTimeout = setTimeout(() => {
            _stitch.renderStitchList(false);
        }, 1000); // 1s delay to adapt to low-performance devices
    });

    $('body').off('click', '#stitch-search-clear').on('click', '#stitch-search-clear', function() {
        $('#stitch-search-input').val('');
        $('#stitch-search-clear').hide();
        clearTimeout(searchTimeout);
        _stitch.renderStitchList(false);
    });

    $('body').off('click', '#stitch-search-toggle').on('click', '#stitch-search-toggle', function() {
        const $container = $('#stitch-search-container');
        const isCollapsed = $container.css('display') === 'none';
        if (isCollapsed) {
            $container.css('display', 'flex');
            $(this).css('background', 'var(--SmartThemeQuoteColor)').css('color', 'white');
            $('#stitch-search-input').focus();
        } else {
            $container.css('display', 'none');
            $(this).css('background', 'rgba(255,255,255,0.05)').css('color', 'inherit');
        }
    });

    $('body').off('click', '.stitch-search-filter-badge').on('click', '.stitch-search-filter-badge', function() {
        $(this).toggleClass('active');
        if ($(this).hasClass('active')) {
            $(this).css('background', 'var(--SmartThemeQuoteColor)').css('color', 'white').css('opacity', '1');
        } else {
            $(this).css('background', 'rgba(255,255,255,0.08)').css('color', 'inherit').css('opacity', '0.5');
        }
        clearTimeout(searchTimeout);
        _stitch.renderStitchList(false);
    });

    let peekSearchTimeout = null;
    $('body').off('input', '#stitch-peek-search-input').on('input', '#stitch-peek-search-input', function() {
        const query = $(this).val().trim();
        if (query) {
            $('#stitch-peek-search-clear').show();
        } else {
            $('#stitch-peek-search-clear').hide();
        }
        
        clearTimeout(peekSearchTimeout);
        peekSearchTimeout = setTimeout(() => {
            _stitch.renderTargetBPeek();
        }, 1000); // 1s delay to adapt to low-performance devices
    });

    $('body').off('click', '#stitch-peek-search-clear').on('click', '#stitch-peek-search-clear', function() {
        $('#stitch-peek-search-input').val('');
        $('#stitch-peek-search-clear').hide();
        clearTimeout(peekSearchTimeout);
        _stitch.renderTargetBPeek();
    });

    $('body').off('click', '.stitch-peek-search-filter-badge').on('click', '.stitch-peek-search-filter-badge', function() {
        $(this).toggleClass('active');
        if ($(this).hasClass('active')) {
            $(this).css('background', 'var(--SmartThemeQuoteColor)').css('color', 'white').css('opacity', '1');
        } else {
            $(this).css('background', 'rgba(255,255,255,0.08)').css('color', 'inherit').css('opacity', '0.5');
        }
        clearTimeout(peekSearchTimeout);
        _stitch.renderTargetBPeek();
    });

    $('body').off('click', '#stitch-peek-search-toggle').on('click', '#stitch-peek-search-toggle', function(e) {
        e.stopPropagation(); // Prevent accordion from folding/unfolding the drawer
        const $container = $('#stitch-peek-search-container');
        const isCollapsed = $container.css('display') === 'none';
        if (isCollapsed) {
            $container.css('display', 'flex');
            $(this).css('background', 'var(--SmartThemeQuoteColor)').css('color', 'white');
            $('#stitch-peek-search-input').focus();
        } else {
            $container.css('display', 'none');
            $(this).css('background', 'rgba(255,255,255,0.05)').css('color', 'inherit');
        }
    });

    $('#check-preset-select').on('change', function() {
        localStorage.setItem('zero_last_check_preset', $(this).val());
        _checker.Checker.render('check-results-container', $(this).val());
    });
    $('#check-refresh-btn').on('click', function() {
        _checker.Checker.render('check-results-container', $('#check-preset-select').val());
    });

    window.addEventListener('zero-open-editor', (e) => {
        const { presetName, itemName, identifier, itemIndex } = e.detail;
        _editor.openQuickEditor(presetName, itemName, identifier, itemIndex);
    });

    $('body').off('click', '#stitch-swap-btn').on('click', '#stitch-swap-btn', function() {
        const $source = $('#stitch-preset-source');
        const $target = $('#stitch-preset-target');
        const valA = $source.val();
        const valB = $target.val();
        
        $source.val(valB);
        $target.val(valA);
        
        localStorage.setItem('zero_last_stitch_a', valB);
        localStorage.setItem('zero_last_stitch_b', valA);

        // Swap search input values and clear button visibility
        const qA = $('#stitch-search-input').val();
        const qB = $('#stitch-peek-search-input').val();
        $('#stitch-search-input').val(qB);
        $('#stitch-peek-search-input').val(qA);
        
        if (qB) $('#stitch-search-clear').show();
        else $('#stitch-search-clear').hide();
        
        if (qA) $('#stitch-peek-search-clear').show();
        else $('#stitch-peek-search-clear').hide();

        // Swap active filter badges
        const filters = ['name', 'content', 'note', 'origin'];
        filters.forEach(f => {
            const $badgeA = $(`.stitch-search-filter-badge[data-filter="${f}"]`);
            const $badgeB = $(`.stitch-peek-search-filter-badge[data-filter="${f}"]`);
            const isActiveA = $badgeA.hasClass('active');
            const isActiveB = $badgeB.hasClass('active');
            
            if (isActiveA) $badgeB.addClass('active');
            else $badgeB.removeClass('active');
            
            if (isActiveB) $badgeA.addClass('active');
            else $badgeA.removeClass('active');
            
            // Sync styles
            if ($badgeA.hasClass('active')) {
                $badgeA.css('background', 'var(--SmartThemeQuoteColor)').css('color', 'white').css('opacity', '1');
            } else {
                $badgeA.css('background', 'rgba(255,255,255,0.08)').css('color', 'inherit').css('opacity', '0.5');
            }
            
            if ($badgeB.hasClass('active')) {
                $badgeB.css('background', 'var(--SmartThemeQuoteColor)').css('color', 'white').css('opacity', '1');
            } else {
                $badgeB.css('background', 'rgba(255,255,255,0.08)').css('color', 'inherit').css('opacity', '0.5');
            }
        });
        
        _stitch.renderStitchList();
    });

    $('body').off('click', '#stitch-mode-toggle').on('click', '#stitch-mode-toggle', function() {
        _stitch.toggleStitchBatchMode();
        _stitch.renderStitchList();
    });

    $('body').off('click', '#stitch-batch-execute').on('click', '#stitch-batch-execute', async function() {
        const selectedIndexes = $('.stitch-item-cb:checked').map(function() {
            return parseInt($(this).data('index'));
        }).get();

        if (selectedIndexes.length === 0) {
            toastr.info('请先在左侧勾选要缝合的条目');
            return;
        }

        const nameB = $('#stitch-preset-target').val();
        if (!nameB) {
            toastr.warning('请选择目标预设 (B)');
            return;
        }

        // Expand B drawer automatically
        const $drawer = $('#stitch-target-peek-drawer');
        if ($drawer.css('display') === 'none') {
            toastr.warning('目标预设 (B) 无效，请在底部选择有效的预设');
            return;
        }

        $drawer.addClass('expanded');
        $('#stitch-peek-body').css('display', 'flex');
        $('#stitch-peek-toggle-icon i').removeClass('fa-chevron-up').addClass('fa-chevron-down');
    });

    $('body').off('click', '#stitch-batch-delete').on('click', '#stitch-batch-delete', async function() {
        const selectedIndexes = $('.stitch-item-cb:checked').map(function() {
            return parseInt($(this).data('index'));
        }).get();

        if (selectedIndexes.length === 0) {
            toastr.info('请选择要删除的条目');
            return;
        }

        const items = selectedIndexes.map(idx => window.zero_stitch_promptsA[idx]);
        const nameA = $('#stitch-preset-source').val();
        await _stitch.performBatchDelete(items, nameA);
    });

    $('body').off('click', '#stitch-batch-move').on('click', '#stitch-batch-move', async function() {
        const selectedIndexes = $('.stitch-item-cb:checked').map(function() {
            return parseInt($(this).data('index'));
        }).get();

        if (selectedIndexes.length === 0) {
            toastr.info('请选择要移动的条目');
            return;
        }

        const items = selectedIndexes.map(idx => window.zero_stitch_promptsA[idx]);
        const nameA = $('#stitch-preset-source').val();
        await _stitch.showMoveModal(items, nameA);
    });

    $('body').off('click', '#stitch-batch-fav').on('click', '#stitch-batch-fav', async function() {
        const selectedIndexes = $('.stitch-item-cb:checked').map(function() {
            return parseInt($(this).data('index'));
        }).get();

        if (selectedIndexes.length === 0) {
            toastr.info('请选择要收藏的条目');
            return;
        }

        const items = selectedIndexes.map(idx => window.zero_stitch_promptsA[idx]);
        const nameA = $('#stitch-preset-source').val();
        const { showCollectModal } = await import('./utils.js');
        await showCollectModal(items, nameA);
        
        $('.stitch-item-cb').prop('checked', false).trigger('change');
        _stitch.resetStitchBatchMode();
        _stitch.renderStitchList();
    });

    $('body').off('click', '.stitch-action-btn').on('click', '.stitch-action-btn', async function(e) {
        e.stopPropagation();
        const index = parseInt($(this).data('index'));
        
        // 1. Uncheck other checkboxes, then check only this item
        $('.stitch-item-cb').prop('checked', false).removeAttr('checked').trigger('change');
        $(`.stitch-item-cb[data-index="${index}"]`).prop('checked', true).attr('checked', 'checked').trigger('change');

        const nameB = $('#stitch-preset-target').val();
        if (!nameB) {
            toastr.warning('请选择目标预设 (B)');
            return;
        }

        // 2. Expand B drawer automatically
        const $drawer = $('#stitch-target-peek-drawer');
        if ($drawer.css('display') === 'none') {
            toastr.warning('目标预设 (B) 无效，请先选择有效的预设');
            return;
        }

        $drawer.addClass('expanded');
        $('#stitch-peek-body').css('display', 'flex');
        $('#stitch-peek-toggle-icon i').removeClass('fa-chevron-up').addClass('fa-chevron-down');
    });

    $('body').off('click', '.stitch-delete-btn').on('click', '.stitch-delete-btn', async function(e) {
        e.stopPropagation();
        const index = parseInt($(this).data('index'));
        const pA = window.zero_stitch_promptsA ? window.zero_stitch_promptsA[index] : null;
        if (!pA) return;
        const nameA = $('#stitch-preset-source').val();
        await _stitch.performBatchDelete([pA], nameA);
    });

    $('body').off('click', '.stitch-clone-btn').on('click', '.stitch-clone-btn', async function(e) {
        e.stopPropagation();
        const index = parseInt($(this).data('index'));
        const pA = window.zero_stitch_promptsA ? window.zero_stitch_promptsA[index] : null;
        if (!pA) return;
        const nameA = $('#stitch-preset-source').val();
        await _stitch.performSingleClone(pA, nameA);
    });

    $('body').off('click', '.stitch-move-btn').on('click', '.stitch-move-btn', async function(e) {
        e.stopPropagation();
        const index = parseInt($(this).data('index'));
        const pA = window.zero_stitch_promptsA ? window.zero_stitch_promptsA[index] : null;
        if (!pA) return;
        const nameA = $('#stitch-preset-source').val();
        await _stitch.showMoveModal([pA], nameA);
    });

    $('body').off('click', '.stitch-edit-btn').on('click', '.stitch-edit-btn', async function(e) {
        e.stopPropagation();
        const index = parseInt($(this).data('index'));
        const pA = window.zero_stitch_promptsA ? window.zero_stitch_promptsA[index] : null;
        if (!pA) return;
        const presetName = $('#stitch-preset-source').val();
        const itemName = pA.name || pA.identifier;
        if (presetName && itemName) {
            _editor.openQuickEditor(presetName, itemName, pA.identifier, index);
        }
    });

    $('body').off('click', '.stitch-fav-btn').on('click', '.stitch-fav-btn', async function(e) {
        e.stopPropagation();
        const index = parseInt($(this).data('index'));
        const pA = window.zero_stitch_promptsA ? window.zero_stitch_promptsA[index] : null;
        if (!pA) return;
        const nameA = $('#stitch-preset-source').val();
        const { showCollectModal } = await import('./utils.js');
        await showCollectModal(pA, nameA);
    });

    $('body').off('click', '.stitch-menu-btn').on('click', '.stitch-menu-btn', function(e) {
        e.stopPropagation();
        $('.stitch-action-dropdown').not($(this).siblings('.stitch-action-dropdown')).hide();
        $(this).siblings('.stitch-action-dropdown').toggle();
    });

    $('body').off('click', '.stitch-action-dropdown > div').on('click', '.stitch-action-dropdown > div', function() {
        $(this).parent().hide();
    });

    $('body').off('mouseenter', '.stitch-action-dropdown > div').on('mouseenter', '.stitch-action-dropdown > div', function() {
        $(this).css('background', 'rgba(255,255,255,0.08)');
    }).off('mouseleave', '.stitch-action-dropdown > div').on('mouseleave', '.stitch-action-dropdown > div', function() {
        $(this).css('background', 'none');
    });

    $(document).off('click.zero-stitch').on('click.zero-stitch', function() {
        $('.stitch-action-dropdown').hide();
    });

    $('body').off('click', '.stitch-row').on('click', '.stitch-row', function(e) {
        if ($(e.target).closest('.stitch-item-cb, button, .stitch-action-dropdown, .stitch-row-expand-trigger').length) return;
        $(this).find('.stitch-row-expand-trigger').first().click();
    });

    $('body').off('click', '#stitch-all').on('click', '#stitch-all', function() {
        $('.stitch-item-cb').prop('checked', true).attr('checked', 'checked').trigger('change');
    });

    $('body').off('click', '#stitch-invert').on('click', '#stitch-invert', function() {
        $('.stitch-item-cb').each(function() {
            const val = !$(this).is(':checked');
            $(this).prop('checked', val).trigger('change');
            if (val) $(this).attr('checked', 'checked');
            else $(this).removeAttr('checked');
        });
    });

    $('body').off('click', '#stitch-range').on('click', '#stitch-range', function() {
        const checked = $('.stitch-item-cb:checked');
        if (checked.length < 2) {
            toastr.info('请先手动勾选起始和结束条目（至少勾选两个）');
            return;
        }
        const indexes = checked.map(function() { return parseInt($(this).data('index')); }).get();
        const start = Math.min(...indexes);
        const end = Math.max(...indexes);
        for (let i = start; i <= end; i++) {
            $(`.stitch-item-cb[data-index="${i}"]`).prop('checked', true).attr('checked', 'checked').trigger('change');
        }
    });

    $('body').off('click', '#stitch-peek-header').on('click', '#stitch-peek-header', function(e) {
        e.stopPropagation();
        const $drawer = $('#stitch-target-peek-drawer');
        const $icon = $('#stitch-peek-toggle-icon i');
        $drawer.toggleClass('expanded');
        if ($drawer.hasClass('expanded')) {
            $icon.removeClass('fa-chevron-up').addClass('fa-chevron-down');
        } else {
            $icon.removeClass('fa-chevron-down').addClass('fa-chevron-up');
        }
    });

    $('#manage-import').on('click', () => $('#manage-import-input').trigger('click'));
    $('#manage-import-input').on('change', async function() {
        const files = Array.from(this.files);
        if (files.length === 0) return;
        await _manage.handleBatchImport(files);
        this.value = '';
    });
    $('#manage-delete').on('click', () => _manage.handleBatchDelete());
    $('#manage-select-all').on('change', function() {
        const checked = $(this).is(':checked');
        $('#manage-preset-list input[type="checkbox"]:not(:disabled)').prop('checked', checked);
    });

    if (_contrast && typeof _contrast.initScroll === 'function') _contrast.initScroll();
    if (_stitch && typeof _stitch.initScroll === 'function') _stitch.initScroll();

    syncTheme();
}

function renderTabContent(tab) {
    if (tab === 'manage') {
        if (!renderedTabs.has('manage')) {
            _manage.renderManageTab();
            renderedTabs.add('manage');
        }
    }
    else if (tab === 'contrast') {
        if (!renderedTabs.has('contrast')) {
            populatePresetSelects().then(() => {
                $('#contrast-search-input').val('');
                $('#contrast-search-clear').hide();
                renderedTabs.add('contrast');
                if (_contrast && typeof _contrast.restoreScroll === 'function') _contrast.restoreScroll();
            });
        } else {
            if (_contrast && typeof _contrast.restoreScroll === 'function') _contrast.restoreScroll();
        }
    }
    else if (tab === 'stitch') {
        if (!renderedTabs.has('stitch')) {
            populatePresetSelects().then(() => {
                $('#stitch-search-input').val('');
                $('#stitch-search-clear').hide();
                $('#stitch-peek-search-input').val('');
                $('#stitch-peek-search-clear').hide();
                return _stitch.renderStitchList();
            }).then(() => {
                renderedTabs.add('stitch');
                if (_stitch && typeof _stitch.restorePeekScroll === 'function') _stitch.restorePeekScroll();
            });
        } else {
            if (_stitch && typeof _stitch.renderStitchList === 'function') _stitch.renderStitchList(true);
            if (_stitch && typeof _stitch.restorePeekScroll === 'function') _stitch.restorePeekScroll();
        }
    }
    else if (tab === 'regex') {
        if (!renderedTabs.has('regex')) {
            populatePresetSelects().then(() => {
                if (_regex) {
                    _regex.initRegexTab();
                    _regex.renderRegexList();
                }
                renderedTabs.add('regex');
            });
        } else {
            if (_regex) _regex.renderRegexList();
        }
    }
    else if (tab === 'check') {
        if (!renderedTabs.has('check')) {
            populatePresetSelects().then(() => {
                _checker.Checker.render('check-results-container', $('#check-preset-select').val());
                renderedTabs.add('check');
            });
        }
    }
    else if (tab === 'settings') {
        renderSettingsTab();
    }
}

export async function showPanel() {
    ensurePanel();
    const settings = WindowManager.getSettings();
    if (settings.isMinimized) {
        settings.isMinimized = false;
        WindowManager.saveSettings({ isMinimized: false });
    }
    const badge = document.getElementById('zero-minimized-badge');
    if (badge) badge.style.display = 'none';

    const $panel = $(`#${PANEL_ID}`);
    $panel.css({ 'display': 'flex', 'opacity': '1' });

    syncTheme();
    WindowManager.applyWindowMode();
    applyTabSettings();

    // Async data loading after immediate visual display
    loadModules().then(async () => {
        HistoryManager.updateButtonsState();

        const lastTab = localStorage.getItem('zero_last_main_tab') || 'contrast';
        $(`#${PANEL_ID} .zero-tab-link`).removeClass('active');
        $(`#${PANEL_ID} .zero-tab-link[data-tab="${lastTab}"]`).addClass('active');
        $(`#${PANEL_ID} .zero-tab-content`).css('display', 'none');
        $(`#zero-tab-${lastTab}`).css('display', 'flex');

        await populatePresetSelects();
        renderTabContent(lastTab);
    }).catch(e => {
        console.error('[Zero] Error rendering panel tab:', e);
    });
}

export function closePanel() {
    renderedTabs.clear(); // Clear cache on close to release DOM resources
    const $panel = $(`#${PANEL_ID}`);
    $panel.css('opacity', '0');
    setTimeout(() => {
        $panel.css('display', 'none');
    }, 150);
    
    try {
        HistoryManager.clear();
    } catch (e) {
        console.error('[Zero] Failed to clear history:', e);
    }
}

export function injectExtensionButton() {
    const enabled = UiStateManager.get().injectExtensionMenu !== false;
    if (!enabled) {
        $(`#${BTN_ID}`).remove();
        return;
    }
    if ($(`#${BTN_ID}`).length) return;

    const btnHtml = `
        <div id="${BTN_ID}" class="list_item interactable" title="打开预设管理">
            <i class="fa-solid fa-list-ul"></i>
            <span class="list_item_text">预设管理</span>
        </div>
    `;

    const $target = $('#extensionsMenu.options-content');
    if ($target.length) {
        $target.append(btnHtml);
        $(`#${BTN_ID}`).on('click', () => showPanel());
    }
}

export function init() {
    injectExtensionButton();
    applyAvoidStatusbar();
    applyScrollbarVisibility(UiStateManager.get().showScrollbar !== false);
    
    // Stop event bubbling for typing events on all Zero inputs/textareas to prevent SillyTavern's heavy global key/input listeners from lagging mobile devices
    $('body').on('keydown keyup keypress input', '#zero-preset-manager-panel input, #zero-preset-manager-panel textarea, #zero-quick-editor input, #zero-quick-editor textarea', function(e) {
        e.stopPropagation();
    });

    // Listen to native SillyTavern completion prompt checkboxes to sync single-select, linkages, and bound regex scripts on toggle
    $('body').off('change.zero-native-prompt-toggle').on('change.zero-native-prompt-toggle', '#openai_completion_prompts input[type="checkbox"]', function() {
        const cb = this;
        const enabled = cb.checked;
        const $el = $(cb);
        const $promptContainer = $el.closest('.completion_prompt, [data-id], .prompt-entry, .prompt_entry, [data-prompt-id]');

        try {
            const ctx = SillyTavern.getContext();
            const pm = ctx.getPresetManager ? ctx.getPresetManager('openai') : null;
            const presetName = pm ? pm.getSelectedPresetName() : '';
            if (!presetName) {
                import('./utils.js').then(m => m.syncBoundRegexOnPromptToggle(null)).catch(() => {});
                return;
            }

            const presetObj = pm.getCompletionPresetByName(presetName);
            if (!presetObj || !Array.isArray(presetObj.prompts)) {
                import('./utils.js').then(m => m.syncBoundRegexOnPromptToggle(null)).catch(() => {});
                return;
            }

            let promptId = $el.closest('[data-id]').data('id') ||
                $promptContainer.data('id') ||
                $promptContainer.attr('data-id') ||
                $promptContainer.data('prompt-id') ||
                $promptContainer.attr('data-prompt-id');

            if (!promptId) {
                const promptName = $promptContainer.find('.prompt-name, .name, label, span, h4').first().text().trim();
                const matched = presetObj.prompts.find(p => p.name === promptName || p.identifier === promptName);
                if (matched) promptId = matched.identifier;
            }

            if (promptId) {
                import('../qr-snapshot/state.js').then(({ resolvePromptConstraints, PresetManager }) => {
                    const resolvedMap = resolvePromptConstraints(presetName, new Map([[promptId, enabled]]), presetObj.prompts);
                    if (resolvedMap.size > 1) {
                        PresetManager.batchToggleMap(resolvedMap).catch(() => {});
                    } else {
                        import('./utils.js').then(m => m.syncBoundRegexOnPromptToggle(resolvedMap, presetName)).catch(() => {});
                    }
                }).catch(() => {
                    import('./utils.js').then(m => m.syncBoundRegexOnPromptToggle(null, presetName)).catch(() => {});
                });
            } else {
                import('./utils.js').then(m => m.syncBoundRegexOnPromptToggle(null, presetName)).catch(() => {});
            }
        } catch (e) {
            import('./utils.js').then(m => m.syncBoundRegexOnPromptToggle(null)).catch(() => {});
        }
    });
    
    // Background preloading of UI modules to eliminate lag on first open
    setTimeout(() => {
        loadModules().catch(() => {});
    }, 2000);
    
    const observer = new MutationObserver(() => {
        const enabled = UiStateManager.get().injectExtensionMenu !== false;
        if (!enabled) {
            $(`#${BTN_ID}`).remove();
            return;
        }
        if (!$(`#${BTN_ID}`).length && $('#extensionsMenu.options-content').length) {
            injectExtensionButton();
        }
    });
    observer.observe(document.body, { childList: true, subtree: true });
}

export function renderSettingsTab() {
    const isDecouple = UiStateManager.get().decoupleJailbreak === true;
    $(`input[name="zero-setting-decouple"][value="${isDecouple}"]`).prop('checked', true);
    $('.zero-settings-option-card').removeClass('active');
    $(`.zero-settings-option-card[data-val="${isDecouple}"]`).addClass('active');

    // Toast switches
    const state = UiStateManager.get();
    $('#zero-setting-toast-switch').prop('checked', state.toastOnSnapshotSwitch === true);
    $('#zero-setting-toast-overwrite').prop('checked', state.toastOnSnapshotOverwrite === true);
    $('#zero-setting-toast-stitch').prop('checked', state.toastOnPresetStitch === true);
    $('#zero-setting-confirm-snapshot').prop('checked', state.confirmOnSnapshot === true);
    $('#zero-setting-enable-op-log').prop('checked', state.enablePresetOpLog !== false);
    $('#zero-setting-compat-baibai-groups').prop('checked', state.compatBaibaiGroups === true);

    // Stitch switches
    $('#zero-setting-stitch-group-display').prop('checked', state.stitchGroupByPresetGroup === true);
    $('#zero-setting-stitch-collapse-b').prop('checked', state.collapseTargetBOnStitch === true);
    $('#zero-setting-stitch-auto-migrate-regex').prop('checked', state.autoMigrateBoundRegex !== false);
    $('#zero-setting-stitch-regex-badge-mode').val(state.stitchRegexBadgeMode || 'bound_only');
    $('#zero-setting-stitch-auto-toggle-regex').prop('checked', state.autoToggleBoundRegex !== false);

    // UI switches
    $('#zero-setting-ui-search-anim').prop('checked', state.searchBarAnimation !== false);
    $('#zero-setting-ui-avoid-statusbar').prop('checked', state.avoidStatusbar !== false);
    $('#zero-setting-migrate-compare').prop('checked', state.migrateContentCompare !== false);
    $('#zero-setting-ui-inject-qr').prop('checked', state.injectQrBarButton !== false);
    $('#zero-setting-ui-inject-extmenu').prop('checked', state.injectExtensionMenu !== false);
    $('#zero-setting-ui-show-scrollbar').prop('checked', state.showScrollbar !== false);

    // Snapshot Entry Action Icons
    const entryActions = state.entryActions || ['inject-var', 'folder', 'preview'];
    $('.zero-snapshot-action-cb').each(function() {
        const val = $(this).val();
        $(this).prop('checked', entryActions.includes(val));
    });

    // Tab Bar switches
    $('#zero-setting-ui-tab-style').val(state.tabTitleStyle || 'text');
    $('#zero-setting-ui-tab-pos').val(state.tabBarPosition || 'top');
    $('#zero-setting-ui-tab-size').val(state.tabTitleSize || '15px');
    $('#zero-setting-ui-active-exit').prop('checked', state.clickActiveTabToExit === true);

    // Snapshot Modal switches
    $('#zero-setting-ui-snapshot-win-mode').val(state.snapshotWindowMode || 'fixed');
    $('#zero-setting-ui-modal-style').val(state.snapshotModalStyle || 'center');
    $('#zero-setting-ui-modal-anim').val(state.snapshotModalAnimation || 'slide');
    const windowState = state.windowState || {};
    $('#zero-setting-ui-show-win-mode-btn').prop('checked', windowState.showWinModeBtn !== false && state.showWinModeBtn !== false);
    $('#zero-setting-ui-show-win-min-btn').prop('checked', windowState.showWinMinimizeBtn !== false && state.showWinMinimizeBtn !== false);
    $('#zero-setting-ui-ball-autohide').prop('checked', state.enableBallAutoHide !== false);
    $('#zero-setting-ui-show-stream-btn').prop('checked', state.showStreamBtn !== false);
    const enableSwipe = state.enableSwipeGestures !== false;
    $('#zero-setting-ui-swipe-gestures').prop('checked', enableSwipe);
    $('#zero-setting-ui-swipe-down-action').val(state.swipeDownAction || 'close');
    $('#zero-setting-ui-swipe-down-action-wrap').css('opacity', enableSwipe ? '1' : '0.5').find('#zero-setting-ui-swipe-down-action').prop('disabled', !enableSwipe);
    const scale = state.snapshotModalScale || 80;
    $('#zero-setting-ui-modal-scale').val(scale);
    $('#zero-setting-ui-modal-scale-val').text(`${scale}%`);

    // Contrast settings
    const contrastSimilarityEnable = localStorage.getItem('zero_contrast_similarity_enable') === 'true';
    const contrastSimilarityThreshold = localStorage.getItem('zero_contrast_similarity_threshold') || '80';
    const contrastNavTop = localStorage.getItem('zero_contrast_nav_top') === 'true';
    const contrastNavMiddle = localStorage.getItem('zero_contrast_nav_middle') === 'true';
    const contrastNavBottom = localStorage.getItem('zero_contrast_nav_bottom') !== 'false';

    $('#zero-setting-contrast-similarity-enable').prop('checked', contrastSimilarityEnable);
    $('#zero-setting-contrast-similarity-threshold').val(contrastSimilarityThreshold);
    $('#zero-setting-contrast-nav-top').prop('checked', contrastNavTop);
    $('#zero-setting-contrast-nav-middle').prop('checked', contrastNavMiddle);
    $('#zero-setting-contrast-nav-bottom').prop('checked', contrastNavBottom);

    // Checker settings
    const checkTreatUninitAsProblem = localStorage.getItem('zero_check_treat_uninit_as_problem') === 'true';
    const checkVarSimilarityThreshold = localStorage.getItem('zero_check_var_similarity_threshold') || '0.5';

    $('#zero-setting-check-treat-uninit-as-problem').prop('checked', checkTreatUninitAsProblem);
    $('#zero-setting-check-var-similarity-threshold').val(checkVarSimilarityThreshold);

    // Desktop Window Settings
    const winSettings = WindowManager.getSettings();
    $('#zero-setting-window-mode-select').val(winSettings.mode || 'fullscreen');
    $('#zero-setting-win-show-mode-btn').prop('checked', winSettings.showWinModeBtn !== false);
    $('#zero-setting-win-show-reset-btn').prop('checked', winSettings.showWinResetBtn !== false);
    $('#zero-setting-win-show-min-btn').prop('checked', winSettings.showWinMinimizeBtn !== false);
    $('#zero-setting-win-show-history-btn').prop('checked', winSettings.showHistoryBtns !== false);

    // Theme & Styling Settings
    const themeSettings = ThemeManager.getSettings();
    const activeThemeId = themeSettings.activeTheme || 'follow';

    // Populate theme select dropdown
    const $themeSelect = $('#zero-setting-theme-select');
    $themeSelect.empty();
    Object.values(BUILTIN_THEMES).forEach(t => {
        $themeSelect.append(`<option value="${t.id}">${t.name}</option>`);
    });
    if (themeSettings.customThemes) {
        Object.values(themeSettings.customThemes).forEach(t => {
            $themeSelect.append(`<option value="${t.id}">自定义: ${t.name}</option>`);
        });
    }
    $themeSelect.val(activeThemeId);

    // Show custom palette editor if custom theme or palette editing
    const activeConfig = ThemeManager.getThemeConfig(activeThemeId);
    const colors = activeConfig.colors || themeSettings.customPalette || {};

    if (activeThemeId !== 'follow') {
        $('#zero-custom-theme-palette-box').css('display', 'flex');
        $('#zero-color-accent').val(colors.accent || '#967259');
        $('#zero-color-bg').val(colors.bg || '#F4F0EA');
        $('#zero-color-cardBg').val(colors.cardBg || '#E8E2D7');
        $('#zero-color-text').val(colors.text || '#3A3632');
        $('#zero-color-muted').val(colors.muted || '#78726A');
        $('#zero-color-border').val(colors.border || '#D5CDBF');

        if (!activeConfig.isBuiltin) {
            $('#zero-delete-custom-theme-btn').show();
        } else {
            $('#zero-delete-custom-theme-btn').hide();
        }
    } else {
        $('#zero-custom-theme-palette-box').hide();
    }

    // Opacity
    const opacityPct = Math.round((themeSettings.bgOpacity !== undefined ? themeSettings.bgOpacity : 0.95) * 100);
    $('#zero-setting-theme-opacity').val(opacityPct);
    $('#zero-setting-theme-opacity-val').text(`${opacityPct}%`);

    // Background Image URL
    $('#zero-setting-theme-bgurl').val(themeSettings.bgImageUrl || '');

    // Font Family
    const fontFamily = themeSettings.fontFamily || 'inherit';
    const fontOptions = ['inherit', 'Microsoft YaHei', 'PingFang SC', 'Segoe UI', 'Roboto', 'monospace'];
    if (fontOptions.includes(fontFamily)) {
        $('#zero-setting-theme-font-select').val(fontFamily);
        $('#zero-theme-custom-font-input-box').hide();
    } else {
        $('#zero-setting-theme-font-select').val('custom');
        $('#zero-theme-custom-font-input-box').show();
        $('#zero-setting-theme-custom-font').val(fontFamily);
    }

    // Font Size
    const fontSizePx = parseInt(themeSettings.fontSize || '14px');
    $('#zero-setting-theme-fontsize').val(fontSizePx);
    $('#zero-setting-theme-fontsize-val').text(`${fontSizePx}px`);

    // Apply theme
    ThemeManager.applyTheme();
}

export async function refreshActiveTab() {
    const tab = $(`#${PANEL_ID} .zero-tab-link.active`).data('tab');
    if (tab === 'manage') {
        if (_manage && typeof _manage.renderManageTab === 'function') {
            await _manage.renderManageTab();
        }
    } else if (tab === 'contrast') {
        await populatePresetSelects();
        if (_contrast && typeof _contrast.performAutoMatch === 'function') {
            await _contrast.performAutoMatch();
        }
    } else if (tab === 'stitch') {
        await populatePresetSelects();
        if (_stitch && typeof _stitch.renderStitchList === 'function') {
            await _stitch.renderStitchList();
        }
    } else if (tab === 'regex') {
        await populatePresetSelects();
        if (_regex && typeof _regex.renderRegexList === 'function') {
            await _regex.renderRegexList();
        }
    } else if (tab === 'check') {
        await populatePresetSelects();
        if (_checker && _checker.Checker && typeof _checker.Checker.render === 'function') {
            _checker.Checker.render('check-results-container', $('#check-preset-select').val());
        }
    } else if (tab === 'settings') {
        renderSettingsTab();
    }
}

export function applyTabSettings() {
    const state = UiStateManager.get();
    const isBottom = state.tabBarPosition === 'bottom';
    const isIcon = state.tabTitleStyle === 'icon';
    const clickActiveExit = state.clickActiveTabToExit === true;

    // 1. Position zero-tabs-nav at top or bottom
    const $panel = $(`#${PANEL_ID}`);
    if (!$panel.length) return; // Guard clause if panel is not loaded yet
    
    $panel.css('flex-direction', isBottom ? 'column-reverse' : 'column');

    const $nav = $(`.zero-tabs-nav`);
    if (isBottom) {
        $nav.css({
            'border-top': '1px solid var(--SmartThemeBorderColor, #444)',
            'border-bottom': 'none'
        });
    } else {
        $nav.css({
            'border-top': 'none',
            'border-bottom': '1px solid var(--SmartThemeBorderColor, #444)'
        });
    }

    // 2. Render Text vs Icon titles
    const tabMeta = {
        contrast: { text: '对照', icon: '<i class="fa-solid fa-code-compare"></i>' },
        stitch: { text: '缝合', icon: '<i class="fa-solid fa-scissors"></i>' },
        regex: { text: '正则', icon: '<i class="fa-solid fa-terminal"></i>' },
        check: { text: '自查', icon: '<i class="fa-solid fa-stethoscope"></i>' },
        manage: { text: '管理', icon: '<i class="fa-solid fa-list-ul"></i>' },
        settings: { text: '设置', icon: '<i class="fa-solid fa-gear"></i>' }
    };

    // Ensure tabs wrapper stretches to full width and centers contents
    $nav.find('> div:first-child').css({
        'display': 'flex',
        'flex': '1',
        'justify-content': 'space-around',
        'align-items': 'stretch'
    });

    const tabSize = state.tabTitleSize || '15px';

    $(`#${PANEL_ID} .zero-tab-link`).each(function() {
        const tab = $(this).data('tab');
        const meta = tabMeta[tab];
        if (meta) {
            if (isIcon) {
                $(this).html(meta.icon).attr('title', meta.text);
            } else {
                $(this).text(meta.text).removeAttr('title');
            }
        }

        // Apply distributed spacing & custom font/icon size
        $(this).css({
            'flex': '1',
            'text-align': 'center',
            'font-size': tabSize,
            'padding': '12px 6px',        // Comfortable padding for tapping
            'transition': 'all 0.15s ease-out',
            'cursor': 'pointer',
            'display': 'flex',
            'align-items': 'center',
            'justify-content': 'center'
        });

        // Ensure icon size inherits the custom size
        $(this).find('i').css('font-size', 'inherit');

        // Adjust active/inactive border positions
        const isActive = $(this).hasClass('active');
        if (isActive) {
            $(this).css({
                'font-weight': 'bold',
                'opacity': '1',
                'color': 'var(--SmartThemeQuoteColor)',
                'background': 'rgba(255, 255, 255, 0.02)',
                'border-bottom': isBottom ? 'none' : '3px solid var(--SmartThemeQuoteColor)',
                'border-top': isBottom ? '3px solid var(--SmartThemeQuoteColor)' : 'none'
            });
            $(this).find('i').css('color', 'var(--SmartThemeQuoteColor)');
        } else {
            $(this).css({
                'font-weight': 'normal',
                'opacity': '0.55',
                'color': 'inherit',
                'background': 'transparent',
                'border-bottom': 'none',
                'border-top': 'none'
            });
            $(this).find('i').css('color', 'inherit');
        }
    });

    // 3. Close button visibility
    if (isBottom && clickActiveExit) {
        $('#zero-panel-close').hide();
    } else {
        $('#zero-panel-close').show();
    }
}
