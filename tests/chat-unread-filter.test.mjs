import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatService } from '../chat-service.mjs';

const contact = (suffix, binding, name) => ({
  id: `conv:${suffix.repeat(64)}`,
  name,
  followed: true,
  isGroup: false,
  identityVerified: true,
  identityBinding: `binding:${binding.repeat(64)}`,
  identityVersion: 2,
  identityKind: 'rendered-user',
  identityHash: suffix.repeat(64),
});
const first = contact('1', '2', '合成好友甲');
const second = contact('3', '4', '合成好友乙');

function fixture(t, unreadCounts) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-chat-unread-'));
  const reads = [];
  const browser = {
    listContacts: async () => ({ contacts: [first, second] }),
    readConversation: async (id, args) => {
      assert.equal(args.allowed, true);
      reads.push(id);
      return { conversation: { id }, contact: { ...(id === first.id ? first : second) }, messages: [] };
    },
    sendMessage: async () => { throw new Error('本测试禁止发送'); },
    unreadCounts,
  };
  const service = new ChatService({ browser, config: { apiKey: 'synthetic-unread-filter' }, agent: { reply: async () => { throw new Error('本测试禁止模型'); } }, stateDir: directory });
  t.after(async () => { await service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { service, reads };
}

async function prepare(f) {
  await f.service.configure({ recipientIds: [first.id, second.id] });
  await f.service.start({ schedule: false });
  f.reads.length = 0;
  f.service.lastFullScanAt = Date.now();
}

test('没有未读时不打开任何许可会话', async t => {
  const f = fixture(t, async () => ({ available: true, rows: 2, counts: {} }));
  await prepare(f);
  await f.service.poll();
  assert.deepEqual(f.reads, []);
});

test('只读取未读数大于零的许可会话', async t => {
  const f = fixture(t, async () => ({ available: true, rows: 2, counts: { [second.id]: 2 } }));
  await prepare(f);
  await f.service.poll();
  assert.deepEqual(f.reads, [second.id]);
});

test('未读检查不可用或失败时回退全量', async t => {
  for (const unread of [async () => ({ available: false, rows: 0, counts: {} }), async () => { throw new Error('合成未读读取失败'); }]) {
    const f = fixture(t, unread);
    await prepare(f);
    await f.service.poll();
    assert.deepEqual([...f.reads].sort(), [first.id, second.id].sort());
  }
});

test('全量兜底到期后重新读取所有许可会话', async t => {
  const f = fixture(t, async () => ({ available: true, rows: 2, counts: {} }));
  await prepare(f);
  f.service.lastFullScanAt = Date.now() - 61_000;
  await f.service.poll();
  assert.deepEqual([...f.reads].sort(), [first.id, second.id].sort());
});

test('未读检查持续不可用时不每轮全量，等待兜底', async t => {
  const f = fixture(t, async () => ({ available: false, rows: 0, counts: {} }));
  await prepare(f);
  await f.service.poll();
  assert.equal(f.reads.length, 2);
  f.reads.length = 0;
  await f.service.poll();
  assert.deepEqual(f.reads, []);
  f.service.lastFullScanAt = Date.now() - 61_000;
  await f.service.poll();
  assert.deepEqual([...f.reads].sort(), [first.id, second.id].sort());
});

test('已打开会话有新节点但未读为零，只重读这个许可会话', async t => {
  const f = fixture(t, async () => ({available:true, counts:{[second.id]:0}, activeChanged:second.id}));
  await prepare(f);
  await f.service.poll();
  assert.deepEqual(f.reads,[second.id]);
});

test('页面给出许可外的会话变化，不读取该会话', async t => {
  const other = contact('5','6','合成未许可会话');
  const f = fixture(t, async () => ({available:true,counts:{[other.id]:3},activeChanged:other.id}));
  await prepare(f);
  await f.service.poll();
  assert.deepEqual(f.reads,[]);
});

test('一个会话重绘时，其他会话仍能读取，下一轮只复核失败的会话', async t => {
  const f = fixture(t, async () => ({available:true,counts:{}}));
  await prepare(f);
  const original=f.service.browser.readConversation;
  let attempts=0;
  f.service.browser.readConversation=async (id,opts)=>{
    if (id===first.id && ++attempts===1) throw Object.assign(new Error('合成列表重绘'),{code:'CHAT_SNAPSHOT_CHANGED'});
    return original(id,opts);
  };
  f.service.lastFullScanAt=0;
  await f.service.poll();
  assert.deepEqual(f.reads,[second.id]);
  await f.service.poll();
  assert.deepEqual(f.reads,[second.id,first.id]);
  await f.service.poll();
  assert.equal(attempts,2);
});

const synthetic = (id, text) => ({id,text,sender:'incoming',eligibleForReply:true,arrivalClassification:'new-tail'});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

for (const source of ['模型','视频']) test(source+'慢时新来的另一会话先回，发送仍串行且不会串人',async t=>{
  const f=fixture(t,async()=>({available:true,counts:{}}));
  await prepare(f);
  const {service}=f, held=Promise.withResolvers(), entered=Promise.withResolvers(), done=Promise.withResolvers();
  const rows=new Map([[first.id,[synthetic('a','合成甲')]], [second.id,[]]]);
  const sends=[];
  service.browser.readConversation=async id=>({contact:id===first.id?first:second,conversation:{id},messages:structuredClone(rows.get(id))});
  if(source==='视频'){
    rows.get(first.id)[0].media={type:'shared-work'};
    service.collectReplyMedia=async c=>{if(c.id===first.id){entered.resolve();await held.promise;}return [];};
  }
  service.agent.reply=async ({replyToIds})=>{
    if(source==='模型'&&replyToIds.includes('a')){entered.resolve();await held.promise;}
    return {text:replyToIds.join('')};
  };
  service.browser.sendMessage=async(id,text)=>{
    sends.push([id,text]);if(id===second.id)done.resolve(true);
    return {confirmed:true,messageId:'receipt-'+text};
  };
  service.incomingPriority.add(first.id);
  const running=service.poll();
  try {
    assert.ok(await Promise.race([entered.promise.then(()=>true),pause(1200).then(()=>false)]));
    rows.get(second.id).push(synthetic('b','合成乙'));
    service.notifyIncoming(second.id);
    assert.ok(await Promise.race([done.promise,pause(1200).then(()=>false)]));
    assert.deepEqual(sends,[[second.id,'b']]);
  } finally {held.resolve();await running;}
  assert.deepEqual(sends,[[second.id,'b'],[first.id,'a']]);
});

test('同时完成两个模型时，发送前回读和实际发送不交叉',async t=>{
  const f=fixture(t,async()=>({available:true,counts:{}}));
  await prepare(f);
  const {service}=f;
  let active=0,peak=0,submitted=0,sending=0;
  service.browser.readConversation=async id=>({contact:id===first.id?first:second,conversation:{id},messages:[synthetic(id===first.id?'a':'b','合成消息')]});
  service.agent.reply=async ({replyToIds})=>{active++;peak=Math.max(peak,active);await pause(50);active--;return{text:replyToIds.join('')};};
  service.browser.sendMessage=async(id,text)=>{
    assert.equal(sending,0);sending++;await pause(50);sending--;
    assert.equal(id===first.id?'a':'b',text);
    submitted++;return {confirmed:true,messageId:'receipt-'+text};
  };
  service.lastFullScanAt=0;
  await service.poll();
  assert.equal(peak,2);
  assert.equal(submitted,2);
});

test('没有新消息且每个许可行都有监听时减少切换，通知与强制检查仍然优先', async t=>{
  let complete=true;
  const f=fixture(t,async()=>({available:true,observingAll:complete,counts:{[first.id]:0,[second.id]:0}}));
  await prepare(f);
  await f.service.poll();
  f.service.lastFullScanAt=Date.now()-61000;
  await f.service.poll();
  assert.deepEqual(f.reads,[]);
  f.service.incomingPriority.add(second.id);
  await f.service.poll();
  assert.deepEqual(f.reads,[second.id]);
  f.service.lastFullScanAt=Date.now()-181000;
  await f.service.poll();
  assert.equal(f.reads.length,3);
  complete=false;
  f.service.lastFullScanAt=Date.now()-61000;
  await f.service.poll();
  assert.equal(f.reads.length,5);
});
