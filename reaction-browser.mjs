import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { readPageState } from './core.mjs';
import { readCommentSelfIdentity } from './comment-browser.mjs';

// 只接受同作品内有明确开关语义的控件；图标颜色和点赞数字不代表本人状态。
export function readReactionTarget({ action, expectedVideoId, token, mark = false, install = null }, readSelf) {
  if (location.origin !== 'https://www.douyin.com' || !['like', 'favorite'].includes(action) || !/^\d{1,64}$/.test(expectedVideoId)) return null;
  const visible = node => { const r = node.getBoundingClientRect(), s = getComputedStyle(node); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0; };
  const excluded = '[data-e2e="im-dialog"],[data-e2e="comment-item"],[data-e2e="comment-list"],[data-e2e="danmaku-container"]';
  const names = action === 'like' ? ['点赞', '取消点赞'] : ['收藏', '取消收藏'];
  const marker = action === 'like' ? 'video-player-digg' : 'video-player-collect';
  const idFields = ['data-e2e-vid', 'data-e2e-aweme-id', 'data-aweme-id', 'data-video-id'];
  const ownerSelector = idFields.map(key => '[' + key + ']').join(',');
  const ownerOf = node => {
    const owner = node.closest(ownerSelector);
    if (!owner || !visible(owner)) return null;
    for (let item = owner; item; item = item.parentElement?.closest(ownerSelector)) {
      if (idFields.some(key => item.hasAttribute(key) && item.getAttribute(key) !== expectedVideoId)) return null;
    }
    return owner;
  };
  const find = () => {
    const nodes = [...document.querySelectorAll('button,[role="button"],[aria-label],[title],[data-e2e="' + marker + '"]')].filter(node => {
      const kind = node.getAttribute('data-e2e');
      if (kind !== marker && !names.includes(node.getAttribute('aria-label') || node.getAttribute('title'))) return false;
      if (['video-player-digg', 'video-player-collect'].includes(kind) && kind !== marker) return false;
      return visible(node) && !node.closest(excluded) && !node.closest('[disabled],[aria-disabled="true"]') && ownerOf(node);
    });
    return nodes.length === 1 ? nodes[0] : null;
  };
  const stateOf = node => {
    const modern = node.getAttribute('data-e2e') === marker;
    const values = new Set();
    const name = node.getAttribute('aria-label') || node.getAttribute('title');
    if (name && !names.includes(name)) return null;
    if (name === names[1]) values.add(true);
    for (const key of modern ? ['aria-pressed', 'aria-checked', 'data-active', 'data-selected', action === 'like' ? 'data-digged' : 'data-collected'] : ['aria-pressed']) {
      const value = node.getAttribute(key);
      if (value === null) continue;
      if (value === 'true' || (key.startsWith('data-') && value === '1')) values.add(true);
      else if (value === 'false' || (key.startsWith('data-') && value === '0')) values.add(false);
      else return null;
    }
    if (modern) {
      const state = node.getAttribute('data-e2e-state');
      if (state !== null) {
        const off = action === 'like' ? 'video-player-no-digged' : 'video-player-no-collect';
        const on = action === 'like' ? 'video-player-is-digged' : 'video-player-is-collected';
        if (state === off) values.add(false);
        else if (state === on) values.add(true);
        else return null;
      }
      const keys = Object.getOwnPropertyNames(node).filter(key => key.startsWith('__reactProps$'));
      if (keys.length > 1) return null;
      const props = keys.length && Object.getOwnPropertyDescriptor(node, keys[0])?.value;
      for (const key of action === 'like' ? ['isDigged', 'userDigged'] : ['isCollected', 'userCollected']) {
        const value = props && Object.getOwnPropertyDescriptor(props, key)?.value;
        if (typeof value === 'boolean') values.add(value);
      }
    }
    if (values.size !== 1 || name === names[0] && values.has(true)) return null;
    return values.has(true);
  };
  const node = find();
  if (!node) return null;
  const active = stateOf(node);
  if (active === null) return null;
  const rectangle = node.getBoundingClientRect();
  if (mark) node.setAttribute('data-dafeiyu-reaction', token);
  if (install) {
    if (active || node.getAttribute('data-dafeiyu-reaction') !== token) return false;
    const originalOwner = ownerOf(node);
    const sameAccount = () => {
      const self = readSelf?.();
      return self?.ready === true && self.ownProfileId === install.account;
    };
    if (!sameAccount()) return false;
    let clicked = false;
    const guard = event => {
      const rect = node.getBoundingClientRect();
      const samePoint = ['x', 'y', 'width', 'height'].every(key => Math.abs(rect[key] - install.rectangle[key]) <= 0.5);
      const blocked = [...document.querySelectorAll('[data-e2e="im-dialog"],iframe[src*="captcha"],[id^="captcha_container"],[data-e2e="captcha-container"]')].some(visible);
      const valid = event.isTrusted && node.isConnected && !clicked && !blocked && samePoint
        && originalOwner === ownerOf(node) && find() === node && stateOf(node) === false
        && sameAccount();
      if (!valid) { event.preventDefault(); event.stopImmediatePropagation(); }
      else if (event.type === 'click') clicked = true;
    };
    const types = ['pointerdown', 'mousedown', 'click'];
    for (const type of types) node.addEventListener(type, guard, true);
    window.__dafeiyuReactionGuards ||= new Map();
    const cleanup = () => { for (const type of types) node.removeEventListener(type, guard, true); };
    cleanup.dispatched = () => clicked;
    window.__dafeiyuReactionGuards.set(token, cleanup);
    return true;
  }
  return { action, videoId: expectedVideoId, active, rectangle: { x: rectangle.x, y: rectangle.y, width: rectangle.width, height: rectangle.height } };
}

// 与评论共用本人身份核对，在页面内同步复核每一次按下和点击。
const installReactionGuard = new Function('request', `return (${readReactionTarget.toString()})(request, (${readCommentSelfIdentity.toString()}));`);

export async function reactToVideo(controller, { action, expectedVideoId }, { signal, authorize } = {}) {
  if (!controller?.withPage || typeof authorize !== 'function') throw new Error('点赞收藏缺少可信浏览器入口。');
  return controller.withPage(async page => {
    const check = async phase => {
      signal?.throwIfAborted();
      if (await authorize({ phase, videoId: expectedVideoId, action }) !== true) throw new Error('互动授权已撤回。');
      const state = await page.evaluate(readPageState);
      if (state.video?.id !== expectedVideoId || state.loginRequired || state.verificationRequired || state.privateChatVisible || state.unsupportedPage || state.livePreview?.recognized || state.videoSelection?.identityConflict) throw new Error('互动前作品或页面状态已变化。');
      const self = await page.evaluate(readCommentSelfIdentity);
      if (!self.ready) throw new Error('无法确认当前登录账号，未执行互动。');
      return self.ownProfileId;
    };
    const account = await check('prepare'), token = randomUUID();
    const request = { action, expectedVideoId, token };
    let clicked = false, releaseDispatch;
    try {
      const target = await page.evaluate(readReactionTarget, { ...request, mark: true });
      if (!target) return { action, videoId: expectedVideoId, active: null, verified: false };
      if (target.active) {
        if (await check('monitor') !== account) throw new Error('核对互动状态时账号已变化。');
        return { action, videoId: expectedVideoId, active: true, verified: true, alreadyActive: true };
      }
      if (await check('monitor') !== account) throw new Error('互动前登录账号已变化。');
      const locator = page.locator(`[data-dafeiyu-reaction="${token}"]`);
      if (await locator.count() !== 1) throw new Error('互动目标已变化。');
      const installed = await page.evaluate(installReactionGuard, { ...request, install: { account, rectangle: target.rectangle } });
      if (!installed || await check('monitor') !== account) throw new Error('互动目标或账号已变化。');
      if (await authorize({ phase: 'before-click', videoId: expectedVideoId, action }) !== true) throw new Error('最终互动授权已撤回。');
      releaseDispatch = authorize.beginDispatch?.();
      clicked = true;
      try { await locator.click({ timeout: 2000 }); } finally { releaseDispatch?.(); releaseDispatch = null; }
      const dispatched = await page.evaluate(key => window.__dafeiyuReactionGuards?.get(key)?.dispatched?.() === true, token);
      if (!dispatched) return { action, videoId: expectedVideoId, active: null, verified: false, deliveryUncertain: true };
      for (let sample = 0; sample < 8; sample++) {
        if (await check('monitor') !== account) throw new Error('互动后账号已变化，未确认结果。');
        const after = await page.evaluate(readReactionTarget, request);
        if (after?.active) return { action, videoId: expectedVideoId, active: true, verified: true, alreadyActive: false };
        await wait(150, undefined, { signal });
      }
      return { action, videoId: expectedVideoId, active: null, verified: false, deliveryUncertain: true };
    } catch (error) {
      if (clicked) return { action, videoId: expectedVideoId, verified: false, deliveryUncertain: true };
      throw error;
    } finally {
      releaseDispatch?.();
      await page.evaluate(token => {
        window.__dafeiyuReactionGuards?.get(token)?.(); window.__dafeiyuReactionGuards?.delete(token);
        if (window.__dafeiyuReactionGuards?.size === 0) delete window.__dafeiyuReactionGuards;
        for (const node of document.querySelectorAll('[data-dafeiyu-reaction]')) if (node.getAttribute('data-dafeiyu-reaction') === token) node.removeAttribute('data-dafeiyu-reaction');
      }, token).catch(() => {});
    }
  }, { signal, launch: false, create: false });
}
