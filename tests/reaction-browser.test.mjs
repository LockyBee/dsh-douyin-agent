import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '../playwright-runtime.mjs';
import { readPageState } from '../core.mjs';
import { readReactionTarget, reactToVideo } from '../reaction-browser.mjs';

let browser;
before(async () => { browser = await chromium.launch({ channel: 'msedge', headless: true }); });
after(async () => { await browser?.close(); });
async function fixture(t, { action = 'like', active = false } = {}) {
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }));
  await page.goto('https://www.douyin.com/video/12345');
  const label = action === 'like' ? '点赞' : '收藏';
  await page.setContent(`<div class="tab-user_self"><a href="/user/synthetic-self-profile">我的</a></div><section data-aweme-id="12345"><button aria-label="${active ? '取消' : ''}${label}" aria-pressed="${active}">操作</button></section>`);
  await page.evaluate(({ label }) => {
    window.fixtureState = { video: { id: '12345', readyState: 4 }, loginRequired: false, verificationRequired: false, privateChatVisible: false };
    window.clicks = 0;
    document.querySelector('button').addEventListener('click', event => {
      window.clicks++;
      const node = event.currentTarget, active = node.getAttribute('aria-pressed') === 'true';
      node.setAttribute('aria-pressed', String(!active)); node.setAttribute('aria-label', active ? label : `取消${label}`);
    });
  }, { label });
  const evaluate = page.evaluate.bind(page);
  page.evaluate = (fn, args) => fn === readPageState ? evaluate(() => window.fixtureState) : evaluate(fn, args);
  const controller = { withPage: async callback => callback(page) }, hooks = {};
  const authorize = async request => { if (hooks.authorize) await hooks.authorize(request); return true; };
  authorize.beginDispatch = () => () => {};
  t.after(() => page.close());
  return { page, hooks, input: { action, expectedVideoId: '12345' }, run: () => reactToVideo(controller, { action, expectedVideoId: '12345' }, { authorize }) };
}

test('点赞收藏各只点击一次，回读同作品已选状态并移除监听器', async t => {
  for (const action of ['like', 'favorite']) {
    const f = await fixture(t, { action }); const result = await f.run();
    assert.equal(result.verified, true); assert.equal(result.active, true); assert.equal(result.alreadyActive, false);
    assert.equal(await f.page.evaluate(() => window.clicks), 1);
    assert.equal(await f.page.evaluate(() => window.__dafeiyuReactionGuards), undefined);
    assert.equal(await f.page.locator('[data-dafeiyu-reaction]').count(), 0);
  }
});

test('已经选中的作品不点击，避免变成取消', async t => {
  const f = await fixture(t, { active: true }); const result = await f.run();
  assert.equal(result.alreadyActive, true); assert.equal(await f.page.evaluate(() => window.clicks), 0);
});

test('重复目标、评论中的点赞、状态冲突或其他作品均不猜测', async t => {
  for (const mutation of ['duplicate', 'comment', 'conflict', 'other', 'unknown-state']) {
    const f = await fixture(t);
    await f.page.evaluate(mutation => {
      const root = document.querySelector('section'), button = document.querySelector('button');
      if (mutation === 'duplicate') root.append(button.cloneNode(true));
      if (mutation === 'comment') root.setAttribute('data-e2e', 'comment-item');
      if (mutation === 'conflict') button.setAttribute('aria-pressed', 'true');
      if (mutation === 'other') root.setAttribute('data-aweme-id', '67890');
      if (mutation === 'unknown-state') button.removeAttribute('aria-pressed');
    }, mutation);
    assert.equal(await f.page.evaluate(readReactionTarget, f.input), null);
    const result = await f.run(); assert.equal(result.verified, false);
    assert.equal(await f.page.evaluate(() => window.clicks), 0);
  }
});

test('最终点击前作品、本人账号或按键状态改变时拦截输入', async t => {
  for (const mutation of ['video', 'account', 'pressed']) {
    const f = await fixture(t);
    f.hooks.authorize = async ({ phase }) => {
      if (phase !== 'before-click') return;
      await f.page.evaluate(mutation => {
        if (mutation === 'video') document.querySelector('section').setAttribute('data-aweme-id', '67890');
        if (mutation === 'account') document.querySelector('.tab-user_self a').setAttribute('href', '/user/different-account');
        if (mutation === 'pressed') document.querySelector('button').setAttribute('aria-pressed', 'true');
      }, mutation);
    };
    const result = await f.run(); assert.equal(result.verified, false); assert.equal(result.deliveryUncertain, true);
    assert.equal(await f.page.evaluate(() => window.clicks), 0);
  }
});

test('私信面板、验证或账号不明时不操作；不会自己导航开新页', async t => {
  for (const mutation of ['private', 'verify', 'self']) {
    const f = await fixture(t);
    await f.page.evaluate(mutation => {
      if (mutation === 'private') window.fixtureState.privateChatVisible = true;
      if (mutation === 'verify') window.fixtureState.verificationRequired = true;
      if (mutation === 'self') document.querySelector('.tab-user_self').remove();
    }, mutation);
    await assert.rejects(f.run()); assert.equal(await f.page.evaluate(() => window.clicks), 0);
  }
});

test('反馈31：新版推荐流的点赞、收藏有明确状态才操作，回读已选中后不重复', async t => {
  for (const action of ['like', 'favorite']) {
    const f = await fixture(t, { action });
    await f.page.evaluate(action => {
      const root = document.querySelector('section');
      root.removeAttribute('data-aweme-id'); root.dataset.e2eAwemeId = '12345'; root.dataset.e2e = 'feed-active-video';
      root.innerHTML = '<div data-active="false">操作</div>';
      const node = root.firstChild;
      node.dataset.e2e = action === 'like' ? 'video-player-digg' : 'video-player-collect';
      node.onclick = () => { window.clicks++; node.dataset.active = 'true'; };
    }, action);
    assert.equal((await f.run()).verified, true);
    assert.equal((await f.run()).alreadyActive, true);
    assert.equal(await f.page.evaluate(() => window.clicks), 1);
  }
});

test('反馈31：新控件未标状态、作品冲突或点击前选中时不操作', async t => {
  const f = await fixture(t);
  await f.page.evaluate(() => {
    const root = document.querySelector('section');
    root.dataset.e2eAwemeId = '12345';
    root.innerHTML = '<div data-e2e="video-player-digg">点赞</div>';
    root.firstChild.onclick = () => window.clicks++;
  });
  assert.equal(await f.page.evaluate(readReactionTarget, f.input), null);
  await f.page.evaluate(() => { document.querySelector('section').dataset.e2eAwemeId = '999'; document.querySelector('section div').dataset.active = 'false'; });
  assert.equal(await f.page.evaluate(readReactionTarget, f.input), null);
  await f.page.evaluate(() => { document.querySelector('section').dataset.e2eAwemeId = '12345'; });
  f.hooks.authorize = async ({ phase }) => { if (phase === 'before-click') await f.page.evaluate(() => { document.querySelector('section div').dataset.active = 'true'; }); };
  assert.equal((await f.run()).verified, false);
  assert.equal(await f.page.evaluate(() => window.clicks), 0);
});

test('反馈31：实际页面解析支持推荐流新编号，播放器与卡片不一致时拒绝', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<section data-e2e="feed-active-video" data-e2e-aweme-id="123456789012345"><div data-e2e="player-container"><video></video></div></section>' }));
  await page.goto('https://www.douyin.com/?recommend=1');
  assert.equal((await page.evaluate(readPageState)).video.id, '123456789012345');
  await page.locator('section div').evaluate(node => node.className = 'video_999999999999999');
  assert.equal((await page.evaluate(readPageState)).videoSelection.identityConflict, true);
});

test('Edge 159 推荐卡使用 data-e2e-vid 和对应的点赞收藏状态，屏外预载不参与', async t => {
  for (const action of ['like', 'favorite']) {
    const f = await fixture(t, { action });
    await f.page.evaluate(action => {
      const root = document.querySelector('section');
      root.removeAttribute('data-aweme-id'); root.dataset.e2eVid = '12345'; root.dataset.e2e = 'feed-active-video';
      root.innerHTML = '<div>操作</div><div data-e2e="video-info" data-e2e-aweme-id="12345"></div>';
      const node = root.firstChild;
      node.dataset.e2e = action === 'like' ? 'video-player-digg' : 'video-player-collect';
      node.dataset.e2eState = action === 'like' ? 'video-player-no-digged' : 'video-player-no-collect';
      node.onclick = () => { window.clicks++; node.dataset.e2eState = action === 'like' ? 'video-player-is-digged' : 'video-player-is-collected'; };
      const next = root.cloneNode(true); next.style.transform = 'translateY(1200px)'; root.after(next);
    }, action);
    assert.equal((await f.run()).verified, true);
    assert.equal((await f.run()).alreadyActive, true);
    assert.equal(await f.page.evaluate(() => window.clicks), 1);
    await f.page.evaluate(() => document.querySelector('section div').dataset.e2eState = 'unknown');
    assert.equal(await f.page.evaluate(readReactionTarget, f.input), null);
  }
});

test('主页是 self 时使用本人登录资料核对，链接没变但账号切换也不能点击', async t => {
  for (const change of [false, true]) {
    const f = await fixture(t);
    await f.page.evaluate(() => {
      const link = document.querySelector('.tab-user_self a');
      link.href = '/user/self';
      link.__reactFiber$test = { memoizedProps: { userInfo: { isLogin: true, statusCode: 0, info: { secUid: 'fixture-account' } } } };
    });
    f.hooks.authorize = async ({phase}) => {
      if (change && phase === 'before-click') await f.page.evaluate(() => {
        document.querySelector('.tab-user_self a').__reactFiber$test.memoizedProps.userInfo.info.secUid = 'fixture-other';
      });
    };
    const result = await f.run();
    assert.equal(result.verified, !change);
    assert.equal(await f.page.evaluate(() => window.clicks), change ? 0 : 1);
  }
});
