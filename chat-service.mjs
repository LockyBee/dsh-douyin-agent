import { setTimeout as waitForBurst } from 'node:timers/promises';
import { bindMemoryContact } from './runtime-conversation-memory.mjs';
import { readFriendInteractionsEnabled, acquireFriendInteractionDispatch } from './friend-interactions-guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimePaths } from './runtime-paths.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { ChatAgent, normalizeChatReplyText } from './chat-agent.mjs?v=9';
import { loadApiConfig, redact } from './api-agent.mjs';
import { messageFingerprint, messageContent, messageWatermark, compareMessageWatermark, isOpenBacklogRecord, mapBacklogMessages, backlogOutgoingReadback, validBacklogQualification, qualifyNativeUnanswered } from './chat-message.mjs';
import { OutboundCoordinator } from './outbound-send.mjs';
import { canAuthorizeConversation, canSelectManualAuthorization, hasStableConversationIdentity, isStoredContactAuthorized, matchesAuthorizedContact, upgradeAuthorizedContact } from './contact-authorization.mjs';
import { groupMessageAddressesFish, normalizeMentionNames } from './group-reply-trigger.mjs';
import { isMetadataMessage, isReplyableMessage, grantPrivateVideoAccess, bindPrivateVideoAccess, releasePrivateVideoAccess } from './chat-message.mjs';
import { ChatOutputAssets } from './chat-output.mjs';
import { GroupVideoInbox } from './group-video-inbox.mjs';
import {prepareVideoFrames} from './video-storyboard.mjs';
import {atomicJsonWrite, withJsonControlGuard} from './atomic-file.mjs';

const basePolicy = () => ({ version: 1, enabled: false, allowlist: [], dailyReplyLimit: null });
const maxReplyMessages = 12;
const maxReplyFrames = 4;
const isIncomingReply = message => message?.sender === 'incoming' && isReplyableMessage(message);
const stableMember = value => /^member:[a-f0-9]{64}$/.test(value || '');
const sameMessage = (left, right) => Boolean(left && right && left.id === right.id
  && left.memberId === right.memberId && messageFingerprint(left) === messageFingerprint(right));
const chatError = (message, code) => Object.assign(new Error(message), { code });
const mediaUnavailable = message => chatError(message, 'CHAT_MEDIA_UNAVAILABLE');
const mediaChanged = message => chatError(message, 'CHAT_MEDIA_MESSAGE_CHANGED');
const accountActionRequired = () => Object.assign(
  chatError('抖音账号暂需登录或验证，回复队列继续保留。', 'CHAT_ACCOUNT_ACTION_REQUIRED'),
  { needsUserAction: true },
);
function recheckSupportedBacklog(queue, messages) {
  if (queue?.reason !== 'waiting-bounded-generation-evidence' || !Array.isArray(queue.targets) || !queue.targets.length || queue.targets.length > maxReplyMessages) return;
  const targets = queue.targets.map(target => messages.find(message => target?.id === message.id && target.fingerprint === messageFingerprint(message)));
  if (!targets.every(isIncomingReply)) return;
  queue.reason = 'waiting-reliable-conversation';
  queue.nextRetryAt = null;
}
const dayKey = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const load = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
const alive = (pid) => { if (!Number.isSafeInteger(pid) || pid < 1) return false; try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
function save(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); atomicJsonWrite(file,value); }
function initialize(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); let descriptor; try { descriptor = fs.openSync(file, 'wx', 0o600); } catch (error) { if (error.code === 'EEXIST') return; throw error; } try { fs.writeFileSync(descriptor, JSON.stringify(value, null, 2)); } finally { fs.closeSync(descriptor); } }
function recentEvents(file) {
  if (!fs.existsSync(file)) return [];
  const descriptor = fs.openSync(file, 'r');
  try { const size = fs.fstatSync(descriptor).size; const length = Math.min(size, 65_536); const buffer = Buffer.alloc(length); fs.readSync(descriptor, buffer, 0, length, size - length); const lines = buffer.toString('utf8').split('\n'); if (size > length) lines.shift(); return lines.filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).slice(-30); }
  finally { fs.closeSync(descriptor); }
}
function validatePolicy(policy) {
  if(!policy||policy.version!==1||typeof policy.enabled!=='boolean')throw new Error('私信许可记录损坏，已阻止自动回复。');
  if (!Array.isArray(policy.allowlist) || new Set(policy.allowlist.map((item) => item?.id)).size !== policy.allowlist.length) throw new Error('许可名单须为不同的个人或群聊会话，不能重复选择。');
  for (const item of policy.allowlist) if (!isStoredContactAuthorized(item)) throw new Error('许可名单必须有已核对的关注关系，或本人明确授权的个人、群聊会话身份。');
  return { ...policy, dailyReplyLimit: null, groupMentionNames: normalizeMentionNames(policy.groupMentionNames) };
}
function messagesOf(snapshot) {
  if (snapshot?.loginRequired || snapshot?.verificationRequired || snapshot?.blocked) throw accountActionRequired();
  if (!Array.isArray(snapshot?.messages)) throw new Error('没有读到可靠的私信消息列表。');
  const messages = snapshot.messages.map((message) => ({ ...structuredClone(message), sender: message.sender || message.direction }));
  if (messages.some((message) => typeof message.id !== 'string' || !message.id || !['incoming', 'outgoing', 'unknown'].includes(message.sender))) throw new Error('私信消息缺少稳定 ID 或方向，未回复。');
  return messages;
}
function assertConversationSnapshot(contact, snapshot) {
  if (!matchesAuthorizedContact(contact, snapshot?.contact) || snapshot?.conversation?.id !== contact.id) throw chatError('会话身份或许可绑定回读不一致，已暂停。', 'CHAT_CONVERSATION_IDENTITY_MISMATCH');
  if (typeof snapshot.conversation.isGroup === 'boolean' && snapshot.conversation.isGroup !== contact.isGroup) throw chatError('会话类型回读不一致，已暂停。', 'CHAT_CONVERSATION_IDENTITY_MISMATCH');
}
function verifiedAuthorizedContact(stored, current) {
  if (stored.authorizationKind === 'manual') {
    if (!matchesAuthorizedContact(stored, current)) throw chatError('人工授权会话的显示名或类型已变化，已暂停。', 'CHAT_CONVERSATION_IDENTITY_MISMATCH');
    return { ...stored, name: current.name || current.displayName || stored.name };
  }
  if (!hasStableConversationIdentity(current)) throw chatError('未读到许可会话可靠的稳定身份，未继续自动回复；请本人重新核对授权。', 'CHAT_CONVERSATION_IDENTITY_MISMATCH');
  const upgraded = upgradeAuthorizedContact(stored, current);
  if (!upgraded) throw chatError('许可会话的稳定身份尚未核对，旧关注名单不能自动迁移；请本人重新核对授权。', 'CHAT_CONVERSATION_IDENTITY_MISMATCH');
  return upgraded;
}
const contentOf=messages=>messages.map(message=>({id:message.id,fingerprint:messageFingerprint(message)}));
const unresolvedManual=mark=>mark.accountActionRequired===true?1:0;
function dispatchUncertain(item) {
  return item.legacyUncertain === true || item.recoveryEvidence?.beforeDispatch === false
    || ['sending','delivery-uncertain'].includes(item.phase)
    || ['reserved','uncertain'].includes(item.autoAttempt?.state);
}
// 仅归档明确未发的旧待答。发送结果不明的记录仍须保留回执核对与防重保护。
function archivedUnsent(item) {
  if (!isOpenBacklogRecord(item) || dispatchUncertain(item)) return false;
  const at = Date.parse(item.skippedAt || item.at);
  return Number.isFinite(at) && Date.now() - at >= 24 * 60 * 60_000;
}
const automaticRecord = item => isOpenBacklogRecord(item) && !archivedUnsent(item);
const waitingEvidenceCount = mark => mark.autoBacklog?.state === 'waiting-evidence' ? (mark.unanswered ?? []).filter(automaticRecord).length : 0;
const autoPendingCount=mark=>(mark.unanswered||[]).filter(automaticRecord).length-waitingEvidenceCount(mark)+(['inflight','delivery-uncertain'].includes(mark.status)&&mark.pending?.incoming?.length&&!mark.pending.backlogAuthorization?1:0);
const unansweredReason=item=>typeof item?.reason==='string'&&item.reason.trim()?item.reason.trim().slice(0,200):({
  unqualified:'新消息尚未取得可靠的新到达资格，未自动回复。',
  'unsupported-media':'消息附件未能可靠读取，未推断内容。',
  'not-sent':'发送前检查未通过，未发送。',
  'stopped-before-send':'维护或停止前未发送，保留待核对。',
  'delivery-uncertain':'上次发送结果未确认，未自动重发。',
}[item?.phase]||'这条消息没有完成自动回复，保留待核对。');
const messageKind=message=>message?.media?.type==='voice'?'语音':message?.media?.type==='image'?'图片':message?.media?.type==='emoji'?'表情':message?.media?.type==='shared-work'?'分享作品':message?.unsupported===true?'不支持的消息':typeof message?.text==='string'&&message.text.trim()?'文字':'未知类型';
const unansweredRecordId=(contactId,item)=>createHash('sha256').update(JSON.stringify([contactId,item?.archiveId?['archive',item.archiveId]:['legacy',item?.phase||'',item?.skippedAt||null,item?.at||null,(item?.incoming||[]).map(message=>({id:message?.id||'',kind:message?.kind||null,type:message?.type||null,media:message?.media?.type||null}))]])).digest('hex');
function unansweredItems(watermarks,policy){const items=[];for(const contact of policy.allowlist){const mark=watermarks.contacts?.[contact.id];for(const item of mark?.unanswered||[])items.push({contact,item,recordId:unansweredRecordId(contact.id,item)});}return items;}
function unansweredSnapshot(items){return createHash('sha256').update(items.filter(entry=>isOpenBacklogRecord(entry.item)).map(entry=>entry.recordId).sort().join('\n')).digest('hex');}
function unansweredPreview(item){const messages=Array.isArray(item?.incoming)?item.incoming:[];const text=messages.find(message=>typeof message?.text==='string'&&message.text.trim());if(text)return{preview:text.text.trim().slice(0,160),previewNote:'本地保留的文字预览，仅用于核对；不会自动补发。'};const kinds=[...new Set(messages.map(messageKind))];return{preview:null,previewNote:kinds.length?`${kinds.join('、')}消息没有可显示的文字正文，未做识别或猜测。`:'本地没有这条消息的可显示内容，未做识别或猜测。'};}

function maintenanceActive(stateDir){try{const value=load(path.join(stateDir,'friend-interactions-policy.json'),{version:1,enabled:true});return value?.version===1&&value.enabled===true&&fs.existsSync(path.join(stateDir,'friend-interactions-settings.guard'));}catch{return false;}}
function revokeError(stateDir,phase){const maintenance=maintenanceActive(stateDir);return Object.assign(new Error(maintenance?'正在维护好友名单，发送已暂缓。':'好友互动开关或回复许可已撤回，未继续发送。'),{code:maintenance?'CHAT_MAINTENANCE_REVOKED':'CHAT_INTERACTIONS_REVOKED',safeBeforeDispatch:phase==='prepare'});}
function allowMaintenanceRecovery(pending){if(pending?.recoveryEvidence?.beforeDispatch===true){pending.restartAllowed=true;pending.recoveryExpiresAt??=Date.now()+5*60_000;}}
function archivePending(mark,pending,reason,{handledByUserAt}={}) {
  if(!pending)return;
  mark.unanswered||=[];const archiveKey=JSON.stringify([pending.phase,pending.incoming||[]]);const existing=mark.unanswered.find(item=>item.archiveKey===archiveKey&&!item.handledByUserAt);if(existing){if(handledByUserAt)existing.handledByUserAt=handledByUserAt;return;}
  mark.unanswered.push({...structuredClone(pending),archiveId:randomUUID(),archiveKey,skippedAt:new Date().toISOString(),reason,...(handledByUserAt?{handledByUserAt}:{})});
}
function recoveryEvidence(contact,incoming,messages,prior,stopRequest) {
  if(!incoming.length)return null;
  const qualifiedIncoming=incoming.map(message=>{const qualified=message.eligibleForReply===true||prior?.qualifiedIncoming?.some(item=>item.qualified===true&&item.originalEligibleForReply===true&&item.message?.id===message.id&&item.fingerprint===messageFingerprint(message))===true;return{message:structuredClone(message),fingerprint:messageFingerprint(message),qualified,originalEligibleForReply:qualified};});
  if(qualifiedIncoming.some(item=>!item.qualified||item.message.sender!=='incoming'))return null;
  return{version:1,beforeDispatch:true,contact:structuredClone(contact),qualifiedIncoming,expectedContent:contentOf(messages),qualifiedAt:prior?.qualifiedAt||new Date().toISOString(),stopRequestId:prior?.stopRequestId??stopRequest?.requestId??null};
}
function recoverableIncoming(pending,contact,messages,stopRequest) {
  const evidence=pending?.recoveryEvidence;
  if(!pending?.restartAllowed||!Number.isFinite(pending.recoveryExpiresAt)||pending.recoveryExpiresAt<Date.now()||evidence?.version!==1||evidence.beforeDispatch!==true||!matchesAuthorizedContact(evidence.contact,contact)||!matchesAuthorizedContact(contact,evidence.contact)||!Array.isArray(evidence.qualifiedIncoming)||!evidence.qualifiedIncoming.length||JSON.stringify(evidence.expectedContent)!==JSON.stringify(contentOf(messages))||messages.some(item=>item.sender==='unknown'))return null;
  if(stopRequest&&stopRequest.preservePending!==true&&stopRequest.requestId!==evidence.stopRequestId)return null;
  const incoming=[];
  for(const item of evidence.qualifiedIncoming){const current=messages.find(value=>value.id===item.message?.id);if(item.qualified!==true||item.originalEligibleForReply!==true||!current||current.sender!=='incoming'||item.fingerprint!==messageFingerprint(current))return null;incoming.push(current);}
  const last=messages.findLastIndex(item=>incoming.some(value=>value.id===item.id));if(last<0||messages.slice(last+1).some(item=>item.sender==='outgoing'))return null;
  return incoming;
}

function referencedSharedWork(contact, incoming, context, messages) {
  if (incoming.some(message => message.media?.type === 'shared-work')) return [];
  const explicitReference = message => typeof message.text === 'string' && /上面|前面|刚才|这个|这条|那条|那个|别人发的|发给你|分享给你/u.test(message.text) && /视频|作品|看|评/u.test(message.text);
  const triggers = incoming.filter(message => explicitReference(message) || typeof message.text === 'string' && !/喜欢什么|看过什么|看什么|什么类型/u.test(message.text) && /(?:看|评).{0,12}(?:视频|作品)|(?:视频|作品).{0,12}(?:怎么|如何|评价)/u.test(message.text));
  if (!triggers.length) return [];
  const known = new Map(context.map(message => [message.id, message]));
  for (const trigger of triggers.slice().reverse()) {
    const index = messages.findIndex(message => message.id === trigger.id);
    for (let prior = index - 1; prior >= Math.max(0, index - 8); prior--) {
      const message = messages[prior];
      if (message.sender !== 'incoming') break;
      if (message.media?.type !== 'shared-work' || !isReplyableMessage(message) || known.has(message.id) && !sameMessage(message, known.get(message.id))) continue;
      if (contact.isGroup === true && (typeof trigger.memberId !== 'string' || !/^member:[a-f0-9]{64}$/.test(trigger.memberId) || typeof message.memberId !== 'string' || !/^member:[a-f0-9]{64}$/.test(message.memberId) || message.memberId !== trigger.memberId && !explicitReference(trigger))) continue;
      return [message];
    }
  }
  return [];
}

function referencedAttachments(contact, incoming, context, messages) {
  const known = new Map(context.map(message => [message.id, message]));
  const matches = new Map();
  for (const trigger of incoming.slice().reverse()) {
    const text = trigger.text || '';
    if (!/看|读|听|分析|总结|提取|评价|讲讲|是什么|什么意思/u.test(text)) continue;
    const types = [
      ...(/文件|文档|附件/u.test(text) ? ['file'] : []),
      ...(/视频|正片|附件/u.test(text) ? ['video-attachment'] : []),
      ...(/图片|照片|截图|这张图|那张图|上面的图|动图/u.test(text) ? ['image'] : []),
      ...(/表情|动图/u.test(text) ? ['emoji'] : []),
      ...(/语音|录音|音频/u.test(text) ? ['voice'] : []),
    ];
    const needed = new Set(types.filter(type => !incoming.some(message => message.media?.type === type)));
    if (!needed.size) continue;
    const index = messages.findIndex(message => message.id === trigger.id);
    if (index <= 0) continue;
    for (const message of messages.slice(Math.max(0,index-8),index).reverse()) {
      if (message.sender !== 'incoming') break;
      const type = message.media?.type;
      if (!needed.has(type) || !isReplyableMessage(message) || known.has(message.id) && !sameMessage(message, known.get(message.id))) continue;
      if (contact.isGroup && (!stableMember(trigger.memberId) || message.memberId !== trigger.memberId)) continue;
      matches.set(message.id, message);
      needed.delete(type);
      if (!needed.size) break;
    }
  }
  return [...matches.values()];
}

function relatedGroupMedia(incoming, context, messages, fresh) {
  const known = new Map(context.map(message => [message.id, message]));
  const recent = new Set(fresh.map(message => message.id));
  const nativeTime = message => message.nativeServerMessageBound ? Date.parse(message.nativeCreatedAt)
    : message.serverConfirmed === true && Number.isFinite(message.timestampMs) ? message.timestampMs : NaN;
  const related = new Map();
  for (const trigger of incoming) {
    if (!stableMember(trigger.memberId)) continue;
    const index = messages.findIndex(message => message.id === trigger.id);
    if (index < 0) continue;
    for (const step of [-1, 1]) {
      for (let i = index + step; i >= 0 && i < messages.length && Math.abs(i-index) <= 8; i += step) {
        const message = messages[i];
        if (message.sender !== 'incoming') break;
        if (!message.media || !isReplyableMessage(message) || message.memberId !== trigger.memberId) continue;
        const knownMessage = known.get(message.id);
        if (knownMessage && !sameMessage(message, knownMessage)) continue;
        const samePoll = recent.has(trigger.id) && recent.has(message.id) && message.eligibleForReply === true;
        const nearInTime = knownMessage && Math.abs(nativeTime(message) - nativeTime(trigger)) <= 5000;
        if (samePoll || nearInTime) related.set(message.id, message);
      }
    }
  }
  return [...related.values()];
}

function unreadMedia(message, budget = false) {
  const type = message.media.type;
  return {
    messageId: message.id, media: { type, title: message.media.title, label: message.media.label }, frames: [],
    understandingScope: budget ? 'message-not-observed-budget' : ['image', 'emoji'].includes(type)
      ? 'single-message-visual-unavailable' : 'single-message-media-unavailable',
    note: '这条附件只提供可见资料，未取得可用的正文、画面或语音转写。结合其他来信接话，需要这条附件才能回答时简短说明。',
  };
}

function limitReplyFrames(observation, remaining) {
  if (observation.frames.length <= remaining) return observation;
  const id = observation.sharedWork?.videoId;
  const video = id ? observation.frames.filter(frame => frame.videoId === id) : [];
  const frames = (video.length ? video : observation.frames).slice(0, remaining);
  return { ...observation, frames,
    note: (observation.note || '') + ' 本轮只附上部分画面。' };
}

function verifiedSharedVideoSample(value, videoId) {
  const observation = value?.observation;
  const frames = (value?.frames ?? []).filter(frame => frame.videoId === videoId && Number.isFinite(frame.time) && frame.time >= observation?.beforeTime - 0.25 && frame.time <= observation?.afterTime + 0.25);
  return value?.state?.video?.id === videoId && observation?.videoId === videoId && observation.beforePaused === false && observation.paused === false
    && Number.isFinite(observation.beforeTime) && Number.isFinite(observation.afterTime) && observation.afterTime > observation.beforeTime + 0.1
    && frames.length >= 2 && frames.some(frame => frame.time > frames[0].time + 0.1);
}

// 沿用视频工具的本机配置与直接 API 请求；私信状态及正文只写本机 state。
export class ChatService {
  constructor({ browser, config = loadApiConfig(), agent = new ChatAgent({ config }), stateDir = resolveRuntimePaths().stateDir, pollIntervalMs = 2_000, fullScanIntervalMs = 60_000, outboundCoordinator, mediaAdapter, observeSharedWork, videoLimits, onPrepared, outputAssets, groupVideoInbox } = {}) {
    if (!browser?.listContacts || !browser?.readConversation || !browser?.sendMessage) throw new Error('缺少私信浏览器控制器。');
    if (observeSharedWork !== undefined && typeof observeSharedWork !== 'function') throw new TypeError('分享作品观察器须为本机函数。');
    if(onPrepared!==undefined&&typeof onPrepared!=='function')throw new TypeError('准备完成回调必须是本机函数。');
    if (videoLimits !== undefined && typeof videoLimits?.state !== 'function') throw new TypeError('分享作品时限须使用本机视频用量服务。');
    Object.assign(this, { browser, config, agent, stateDir, pollIntervalMs, fullScanIntervalMs, mediaAdapter, observeSharedWork, videoLimits, onPrepared });
    this.outputAssets = outputAssets ?? (typeof browser?.sendImageMessage === 'function' ? new ChatOutputAssets() : null);
    this.outbound = outboundCoordinator ?? new OutboundCoordinator({ stateDir, source: browser.controller?.source === 'dsh-chat' ? 'dsh' : 'api' });
    this.policyFile = path.join(stateDir, 'chat-policy.json');
    this.watermarkFile = path.join(stateDir, 'chat-watermarks.json');
    this.logFile = path.join(stateDir, 'chat-events.jsonl');
    this.lockFile = path.join(stateDir, 'chat-loop.lock'); this.stopFile = path.join(stateDir, 'chat-stop.request.json'); this.guardFile = path.join(stateDir, 'chat-control.guard');
    this.policy = validatePolicy(load(this.policyFile, basePolicy()));
    this.watermarks = load(this.watermarkFile, { version: 1, contacts: {}, days: {} });
    this.running = false; this.busy = false; this.timer = null; this.abort = null; this.starting = null; this.runId = null; this.heartbeat = null; this.ownershipLost = false;
    this.pollRequested = false; this.pollScheduled = null; this.incomingPriority = new Set(); this.readRetries = new Map(); this.incomingUnsubscribe = null; this.notificationsTask = null; this.notificationCleanup = null; this.lastFullScanAt = 0; this.unreadProbeUnavailable = false;
    this.browserWaitError = null;
    this.events = [];
    this.activeGenerations = new Map(); this.burstUntil = new Map();
    this.replyQualifications = new Map(); this.supersededQualifications = new Map();
    this.groupVideos = groupVideoInbox ?? (typeof observeSharedWork === 'function' && videoLimits && typeof agent.inspectSharedVideo === 'function' ? new GroupVideoInbox({ stateDir }) : null);
    if (!fs.existsSync(this.watermarkFile)) initialize(this.watermarkFile, this.watermarks);
    if (!fs.existsSync(this.policyFile)) initialize(this.policyFile, this.policy);
  }


  clearReplyQualifications() { this.replyQualifications.clear(); this.supersededQualifications.clear(); }
  qualificationValid(entry, contact, message) {
    return Boolean(entry && entry.runId === this.runId && Number.isFinite(entry.expiresAt) && entry.expiresAt >= Date.now()
      && matchesAuthorizedContact(entry.contact, contact) && matchesAuthorizedContact(contact, entry.contact)
      && entry.message?.id === message?.id && message?.sender === 'incoming' && entry.fingerprint === messageFingerprint(message));
  }
  rememberReplyQualifications(contact, messages) {
    if (!this.running || !this.runId || this.abort?.signal.aborted) return;
    this.assertOwned();
    const policy = validatePolicy(load(this.policyFile, this.policy));
    const authorized = policy.allowlist.find(item => item.id === contact.id);
    if (!readFriendInteractionsEnabled(this.stateDir) || !policy.enabled || !matchesAuthorizedContact(contact, authorized) || !matchesAuthorizedContact(authorized, contact)) {
      this.clearReplyQualifications(); return;
    }
    const now = Date.now(), seen = new Set(this.watermarks.contacts[contact.id]?.seen || []);
    for (const [key, entry] of this.replyQualifications) if (entry.runId !== this.runId || entry.expiresAt < now) this.replyQualifications.delete(key);
    for (const message of messages) {
      if (message.sender !== 'incoming' || message.arrivalClassification !== 'new-tail' || message.eligibleForReply !== true || seen.has(message.id)) continue;
      const key = contact.id + '\0' + message.id, existing = this.replyQualifications.get(key);
      if (existing) {
        if (!this.qualificationValid(existing, contact, message)) this.replyQualifications.delete(key);
        continue;
      }
      this.replyQualifications.set(key, { runId: this.runId, contact: structuredClone(contact), message: structuredClone(message), fingerprint: messageFingerprint(message), qualifiedAt: now, expiresAt: now + 5 * 60_000 });
    }
    const own = [...this.replyQualifications].filter(([, entry]) => entry.contact.id === contact.id);
    while (own.length > 200) this.replyQualifications.delete(own.shift()[0]);
    while (this.replyQualifications.size > 2000) this.replyQualifications.delete(this.replyQualifications.keys().next().value);
  }
  qualifiedEvidence(contact, messages, { includeSeen = false } = {}) {
    const seen = new Set(this.watermarks.contacts[contact.id]?.seen || []), result = [];
    for (const message of messages) {
      if (!includeSeen && seen.has(message.id)) continue;
      const key = contact.id + '\0' + message.id, entry = this.replyQualifications.get(key);
      if (!entry) continue;
      if (!this.qualificationValid(entry, contact, message)) { this.replyQualifications.delete(key); continue; }
      result.push({ message: structuredClone(message), fingerprint: entry.fingerprint, qualified: true, originalEligibleForReply: true });
    }
    return result;
  }
  queueSuperseded(contact, mark, incoming, messages, reason = '生成期间到达新消息或人工回复，本次未发送。') {
    this.rememberReplyQualifications(contact, messages);
    const prior = mark.pending?.recoveryEvidence;
    const qualified = this.qualifiedEvidence(contact, messages), ids = new Set([...incoming.map(item => item.id), ...qualified.map(item => item.message.id)]);
    const selected = messages.filter(item => ids.has(item.id) && item.sender === 'incoming');
    if (incoming.some(item => !selected.some(current => current.id === item.id && messageFingerprint(current) === messageFingerprint(item)))) throw new Error('待答内容或方向已变化，未保留自动重答资格。');
    const evidence = recoveryEvidence(contact, selected, messages, { ...prior, qualifiedIncoming: [...(prior?.qualifiedIncoming || []), ...qualified] }, load(this.stopFile, null));
    if (!evidence) throw new Error('待答没有完整原始资格证据，未保留自动重答资格。');
    this.supersededQualifications.set(contact.id, { runId: this.runId, contact: structuredClone(contact), expiresAt: Date.now() + 5 * 60_000, qualifiedIncoming: structuredClone(evidence.qualifiedIncoming) });
    mark.pending = { ...mark.pending, phase: 'superseded', incoming: structuredClone(selected), recoveryEvidence: evidence, reason };
    delete mark.retry;
  }
  takeSuperseded(contact, messages) {
    const queued = this.supersededQualifications.get(contact.id); this.supersededQualifications.delete(contact.id);
    if (!queued) return { incoming: [], qualifiedIncoming: [] };
    if (queued.runId !== this.runId || queued.expiresAt < Date.now() || !matchesAuthorizedContact(queued.contact, contact) || !matchesAuthorizedContact(contact, queued.contact)) throw new Error('待答资格已过期或许可身份改变，未自动重答。');
    const incoming = [];
    for (const item of queued.qualifiedIncoming) {
      const current = messages.find(message => message.id === item.message?.id);
      if (item.qualified !== true || item.originalEligibleForReply !== true || !current || current.sender !== 'incoming' || item.fingerprint !== messageFingerprint(current)) throw new Error('待答内容已改变、撤回或方向不明，未自动重答。');
      incoming.push(current);
    }
    return { incoming, qualifiedIncoming: queued.qualifiedIncoming };
  }

  log(type, value = {}) {
    const event = redact({ at: new Date().toISOString(), type, ...value }, [this.config?.apiKey]);
    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.appendFileSync(this.logFile, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    this.events.push(event); if (this.events.length > 100) this.events.shift();
  }
  persist() { if (this.ownershipLost) throw new Error('回复进程已失去锁，未覆盖其他入口的水位。'); if (this.runId) this.assertOwned(); save(this.watermarkFile, this.watermarks); }
  refreshAuthorizedContact(stored, verified) {
    if (JSON.stringify(stored) === JSON.stringify(verified)) return stored;
    return this.control(() => {
      this.assertOwned();
      const policy = validatePolicy(load(this.policyFile, this.policy));
      const index = policy.allowlist.findIndex(item => item.id === stored.id);
      if (index < 0 || JSON.stringify(policy.allowlist[index]) !== JSON.stringify(stored)) throw new Error('核对期间许可名单已变化，未覆盖新设置或继续回复。');
      policy.allowlist[index] = verified;
      this.policy = policy; save(this.policyFile, policy);
      return verified;
    });
  }
  control(action) {
    fs.mkdirSync(this.stateDir, { recursive: true });
    return withJsonControlGuard(this.guardFile, action, Object.assign(new Error('回复通道控制锁暂时无法取得。'), { code: 'CHAT_CONTROL_BUSY', status: 409 }));
  }
  loseOwnership() {
    if (this.ownershipLost) return;
    this.clearReplyQualifications();
    this.ownershipLost = true; this.running = false;
    this.stopPolling(); clearInterval(this.heartbeat); this.heartbeat = null;
    this.abort?.abort(new Error('回复进程已失去 worker 锁，已停止操作。'));
    this.runId = null;
    this.log('worker.ownership_lost', { message: '已停止旧入口，不改新入口的锁、配置或水位。' });
  }
  assertOwned() { const worker = this.worker(); if (!this.runId || worker?.owned !== true || worker.pid !== process.pid) { this.loseOwnership(); throw new Error('回复进程已失去 worker 锁，未继续操作。'); } return worker; }
  worker() {
    try { const worker = load(this.lockFile, null); return worker ? { ...worker, alive: alive(worker.pid), heartbeatFresh: Date.now() - Date.parse(worker.heartbeatAt) < 10_000, owned: worker.runId === this.runId } : null; }
    catch { return fs.existsSync(this.lockFile) ? { alive: Date.now() - fs.statSync(this.lockFile).mtimeMs < 30_000, owned: false, status: 'starting', note: '锁文件尚未写完，暂不启动第二个回复进程。' } : null; }
  }
  acquire() {
    this.control(() => {
      const existing = this.worker();
      if (existing?.alive) throw new Error('另一个入口已经运行私信自动回复；请使用状态或停止工具。');
      if (existing) fs.unlinkSync(this.lockFile);
      const descriptor = fs.openSync(this.lockFile, 'wx', 0o600);
      this.runId = randomUUID(); this.ownershipLost = false;
      try { fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, runId: this.runId, heartbeatAt: new Date().toISOString(), status: 'starting' })); }
      finally { fs.closeSync(descriptor); }
      this.watermarks = load(this.watermarkFile, { version: 1, contacts: {}, days: {} });
      for (const mark of Object.values(this.watermarks.contacts)) if (mark.status === 'inflight') { mark.status = 'delivery-uncertain'; mark.reason = '上次进程在发送确认前结束，请人工核对。'; }
      this.persist();
    });
    this.heartbeat = setInterval(() => {
      try {
        this.assertOwned();
        const request = load(this.stopFile, null);
        if (request?.targetRunId === this.runId && (this.running || this.starting)) this.stop({preservePending:request.preservePending===true,reason:request.reason});
        if (this.runId) this.control(() => { this.assertOwned(); save(this.lockFile, { pid: process.pid, runId: this.runId, heartbeatAt: new Date().toISOString(), status: this.running ? 'running' : this.starting ? 'starting' : 'stopping' }); });
        if (!this.running && !this.busy && !this.starting) this.release();
      } catch (error) { if (error.code !== 'CHAT_CONTROL_BUSY') this.log('worker.control_error', { message: error.message }); }
    }, 1000); this.heartbeat.unref?.();
  }
  release() {
    if (!this.runId || this.busy || this.starting || this.groupVideos?.running) return;
    try { this.control(() => { this.assertOwned(); const policy = validatePolicy(load(this.policyFile, this.policy)); policy.enabled = false; save(this.policyFile, policy); fs.unlinkSync(this.lockFile); }); }
    catch (error) { if (error.code === 'CHAT_CONTROL_BUSY') return; if (this.ownershipLost) return; throw error; }
    clearInterval(this.heartbeat); this.heartbeat = null; this.runId = null;
  }
  state() {
    const worker = this.worker();
    const sharedVideos = this.groupVideos?.state() || (fs.existsSync(path.join(this.stateDir, 'group-video-inbox.json')) ? new GroupVideoInbox({ stateDir: this.stateDir }).state() : undefined);
    if (!worker?.owned) { this.policy = validatePolicy(load(this.policyFile, this.policy)); this.watermarks = load(this.watermarkFile, this.watermarks); this.events = recentEvents(this.logFile); }
    const contacts=Object.entries(this.watermarks.contacts).filter(([id])=>this.policy.allowlist.some(item=>item.id===id)).map(([id,mark])=>({id,status:mark.status==='inflight'&&worker?.alive?'inflight':['inflight','delivery-uncertain'].includes(mark.status)?'auto-readback':mark.status,reason:mark.accountActionRequired?mark.reason||'':mark.identityReviewRequired?'会话身份暂未重新核实，正在等待。':autoPendingCount(mark)?'正在自动整理待答。':mark.reason||'',...(mark.identityReviewRequired?{identityReviewRequired:true}:{}),pending:mark.pending||null,unanswered:mark.unanswered||[],lastCheckedAt:mark.lastCheckedAt,recovery:{pendingManualCount:unresolvedManual(mark),requiresUserAction:mark.accountActionRequired===true,autoPendingCount:autoPendingCount(mark),waitingEvidenceCount:waitingEvidenceCount(mark),autoRetryCount:autoPendingCount(mark)?mark.autoBacklog?.retryCount||0:0,recoverableCount:mark.recoveryQueue||mark.pending?.restartAllowed?1:0}}));
    return { running: this.running || Boolean(worker?.alive && worker.status === 'running'), starting: Boolean(this.starting || worker?.alive && worker.status === 'starting'), busy: this.busy || sharedVideos?.running === true, worker, coordination: { protocol: 'guard-v1', guardPresent: fs.existsSync(this.guardFile) }, pollSeconds: this.pollIntervalMs / 1000, fullScanSeconds: this.fullScanIntervalMs / 1000, replyTokens: this.agent.replyTokens ?? 512, policy: this.policy, daily: { date: dayKey(), requests: this.watermarks.days[dayKey()] ?? 0, limit: null, remaining: null },contacts,recovery:{pendingManualCount:contacts.reduce((sum,item)=>sum+item.recovery.pendingManualCount,0),requiresUserAction:contacts.some(item=>item.recovery.requiresUserAction),autoPendingCount:contacts.reduce((sum,item)=>sum+item.recovery.autoPendingCount,0),waitingEvidenceCount:contacts.reduce((sum,item)=>sum+item.recovery.waitingEvidenceCount,0),autoRetryCount:contacts.reduce((sum,item)=>sum+item.recovery.autoRetryCount,0),recoverableCount:contacts.reduce((sum,item)=>sum+item.recovery.recoverableCount,0)}, ...(sharedVideos ? { sharedVideos } : {}), events: this.events.slice(-30) };
  }
  isMemoryScopeAuthorized(contact) {
    const policy=validatePolicy(load(this.policyFile,this.policy));
    return policy.enabled===true&&readFriendInteractionsEnabled(this.stateDir)&&matchesAuthorizedContact(contact,policy.allowlist.find(item=>item.id===contact.id));
  }
  unanswered() {
    const policy=validatePolicy(load(this.policyFile,this.policy)),watermarks=load(this.watermarkFile,this.watermarks),records=unansweredItems(watermarks,policy).filter(entry=>isOpenBacklogRecord(entry.item));
    records.sort((left,right)=>(Date.parse(left.item.at||left.item.skippedAt)||0)-(Date.parse(right.item.at||right.item.skippedAt)||0)||left.recordId.localeCompare(right.recordId));
    const items=records.map(({contact,item,recordId})=>{const preview=unansweredPreview(item),types=[...new Set((item.incoming||[]).map(messageKind))];return{recordId,contactId:contact.id,contactName:contact.name||'许可会话',at:Number.isFinite(Date.parse(item.at||item.skippedAt))?new Date(item.at||item.skippedAt).toISOString():null,reason:redact((archivedUnsent(item) ? "超过 24 小时，已归档，不再自动补发。" : "") + unansweredReason(item),[this.config?.apiKey]).slice(0,200),phase:item.phase||'unknown',messageCount:Array.isArray(item.incoming)?item.incoming.length:0,types,...preview,canResolve:true};});
    return{protocol:'chat-unanswered-v1',checkedAt:new Date().toISOString(),count:items.length,snapshot:unansweredSnapshot(records),items};
  }
  markUnansweredHandled({recordIds,snapshot}={}) {
    if(this.running||this.starting||this.busy||this.worker()?.alive)throw Object.assign(new Error('请先停止自动回复，再标记待处理消息。'),{status:409});
    if(!Array.isArray(recordIds)||!recordIds.length||recordIds.length>200||recordIds.some(id=>typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))||new Set(recordIds).size!==recordIds.length)throw Object.assign(new Error('待处理消息标识无效。'),{status:400});
    if(snapshot!==undefined&&(typeof snapshot!=='string'||!/^[a-f0-9]{64}$/.test(snapshot)))throw Object.assign(new Error('待处理消息快照无效。'),{status:400});
    if(recordIds.length>1&&snapshot===undefined)throw Object.assign(new Error('批量处理必须核对当前列表快照。'),{status:400});
    return this.control(()=>{
      this.policy=validatePolicy(load(this.policyFile,this.policy));this.watermarks=load(this.watermarkFile,this.watermarks);
      const all=unansweredItems(this.watermarks,this.policy),byId=new Map(all.map(entry=>[entry.recordId,entry])),targets=recordIds.map(id=>byId.get(id));
      if(targets.some(entry=>!entry))throw Object.assign(new Error('待处理消息不存在或已更新，请刷新列表。'),{status:404});
      const unresolved=targets.filter(entry=>isOpenBacklogRecord(entry.item));
      if(!unresolved.length)return{resolved:0,alreadyHandled:true,checkedAt:new Date().toISOString()};
      if(snapshot!==undefined&&snapshot!==unansweredSnapshot(all))throw Object.assign(new Error('待处理列表已变化，请刷新后确认；新到达的消息不会被本次处理。'),{status:409});
      const at=new Date().toISOString();
      for(const {item} of unresolved){item.handledByUserAt=at;item.handledBy='user';item.handledMethod='mark-handled-no-resend';item.handledNote='用户在当前界面标为已处理，不补发。';}
      save(this.watermarkFile,this.watermarks);
      this.log('unanswered.marked_handled',{recipientIds:[...new Set(unresolved.map(entry=>entry.contact.id))],recordIds,count:unresolved.length,method:'mark-handled-no-resend'});
      return{resolved:unresolved.length,alreadyHandled:false,checkedAt:at};
    });
  }
  async listContacts({ signal } = {}) {
    const result = await this.browser.listContacts({ signal });
    if (!Array.isArray(result?.contacts)) return result;
    return { ...result, contacts: result.contacts.map(contact => ({
      ...contact,
      manualAuthorizationEligible: canSelectManualAuthorization(contact),
    })) };
  }
  canStartBackgroundBrowser() { return this.browser.canStartBackgroundBrowser?.() === true; }
  getBrowserWaitError() {
    if (this.browser.isDisconnected?.()) return Object.assign(new Error('专用浏览器连接已断开。'), { code: 'BROWSER_NOT_RUNNING' });
    return this.browserWaitError;
  }
  async prepareChat({ signal, automatic = false, authorizePrepare, allowForegroundBrowsing = false, startBackgroundBrowser = false } = {}) {
    if (automatic && (typeof this.browser.prepareChat !== 'function' || typeof authorizePrepare !== 'function')) throw Object.assign(new Error('自动准备入口不支持可信准备保护，未读取或新建页面。'), { code: 'CHAT_PREPARE_UNSUPPORTED' });
    const policy = validatePolicy(load(this.policyFile, this.policy));
    if (!policy.allowlist.length) throw new Error('请先保存已核对的许可名单，再准备回复通道。');
    const result = typeof this.browser.prepareChat === 'function'
      ? await this.browser.prepareChat({ signal, ...(automatic ? { automatic: true, authorizePrepare, allowForegroundBrowsing, startBackgroundBrowser } : {}) })
      : await this.browser.listContacts({ signal, backgroundOnly: false, verifyFollowing: false });
    if (result?.blocked || result?.loginRequired || result?.verificationRequired) return { prepared: false, blocked: result.blocked === true, loginRequired: result.loginRequired === true, verificationRequired: result.verificationRequired === true };
    if (result?.prepared === false) throw new Error('回复通道准备未完成，未读取或改动其他页面。');
    const count = Number.isSafeInteger(result?.count) ? result.count : Array.isArray(result?.contacts) ? result.contacts.length : 0;
    let prepareCleanup;
    if(automatic&&!allowForegroundBrowsing&&result?.prepared===true&&count>0&&this.onPrepared){
      signal?.throwIfAborted();await authorizePrepare();signal?.throwIfAborted();
      try{const cleanup=await this.onPrepared({signal,authorizePrepare});prepareCleanup={closed:cleanup?.closed===true,reasonCode:typeof cleanup?.reasonCode==='string'&&/^[A-Z_]{3,64}$/.test(cleanup.reasonCode)?cleanup.reasonCode:'PREPARE_RECLAIM_SKIPPED'};}
      catch(error){signal?.throwIfAborted();await authorizePrepare();prepareCleanup={closed:false,reasonCode:'PREPARE_RECLAIM_UNAVAILABLE'};}
    }
    this.log('chat.prepared', { count });
    return { prepared: true, count, ...(prepareCleanup?{prepareCleanup}:{}) };
  }
  async readConversation(id, { signal } = {}) {
    const policy = validatePolicy(load(this.policyFile, this.policy));
    const contact=policy.allowlist.find((item) => item.id === id);
    if (!contact) throw new Error('联系人不在已核对白名单，未读取私信。');
    const snapshot=await this.browser.readConversation(id, { allowed: true, signal, weak: ['manual', 'existing-conversation', 'existing-group'].includes(contact.authorizationKind), backgroundOnly: true });
    const messages = messagesOf(snapshot);
    assertConversationSnapshot(contact,snapshot); this.rememberReplyQualifications(contact, messages); return snapshot;
  }
  startGroupVideos() {
    if (!this.groupVideos || !this.running || this.busy || this.starting || this.groupVideos.running || this.groupVideoDrain || this.abort?.signal.aborted) return;
    const authorize = () => {
      this.abort?.signal.throwIfAborted(); this.assertOwned();
      if (!this.running || !readFriendInteractionsEnabled(this.stateDir) || !validatePolicy(load(this.policyFile, this.policy)).enabled) throw Object.assign(new Error('群视频许可已撤回。'), { code: 'GROUP_VIDEO_REVOKED' });
    };
    const resolve = async (item, signal) => {
      authorize(); const policy=validatePolicy(load(this.policyFile,this.policy)),contact=policy.allowlist.find(contact=>contact.id===item.recipientId&&contact.isGroup===true);
      if (!contact) throw Object.assign(new Error('群视频的会话许可已撤回。'), { code:'GROUP_VIDEO_REVOKED' });
      const snapshot=await this.readConversation(contact.id,{signal});authorize();
      const message=messagesOf(snapshot).find(message=>message.id===item.messageId);
      if(!message)throw Object.assign(new Error('群视频卡片已经变化或不在当前可核对窗口。'),{code:'GROUP_VIDEO_SOURCE_CHANGED'});
      return {contact,message};
    };
    const task=this.groupVideos.drain({signal:this.abort.signal,authorize,canPersist:()=>this.worker()?.owned===true,
      canRun:()=>this.videoLimits.state(),resolve,
      observe:(contact,message,signal,{onObservation}={})=>this.observeMessage(contact.id,message.id,{signal,includeWork:true,onVideoObservation:onObservation}),
      reserve:()=>this.videoLimits.reserveRequest({source:this.browser.controller?.source==='dsh-chat'?'dsh':'api'}),
      inspect:(message,observation,signal,watching)=>this.agent.inspectSharedVideo({message,observation,signal,watching}),
      log:(type,fields)=>this.log(type,{recipientId:this.groupVideos.active?.recipientId,...fields}),
    });
    this.groupVideoDrain=task;
    void task.catch(()=>{if(this.runId&&!this.ownershipLost)this.log('group_video.worker_deferred',{code:'GROUP_VIDEO_WORKER_UNAVAILABLE'});}).finally(()=>{if(this.groupVideoDrain===task)this.groupVideoDrain=null;if(!this.running)this.release();});
  }
  async videoInspector() {
    this.inspectorPromise??=import('./core.mjs?v=9').then(({BrowserController})=>new BrowserController({source:this.browser.controller?.source==='dsh-chat'?'dsh':'api'}));
    return this.inspectorPromise;
  }
  async chatMediaAdapter() {
    if(this.mediaAdapter) return this.mediaAdapter;
    this.mediaAdapterPromise??=import('./media/index.mjs').then(({MediaAdapter})=>new MediaAdapter());
    return this.mediaAdapterPromise;
  }
  async transcribeMessage(id,message,{signal}={}) {
    const adapter=await this.chatMediaAdapter(), settings=await adapter.settings(); signal?.throwIfAborted();
    if(settings?.enabled!==true || settings.backend!=='local-whisper') throw mediaUnavailable('未开启本地 Whisper 转写。');
    const status=await adapter.status(); signal?.throwIfAborted();
    if(status?.enabled!==true || status.backend!=='local-whisper' || status.backends?.['local-whisper']?.available!==true) throw mediaUnavailable('本地 Whisper 暂不可用。');
    if(typeof this.browser.captureVoiceMessage!=='function'||typeof this.browser.releaseVoiceCapture!=='function') throw mediaUnavailable('指定语音消息暂不可采集。');
    let captured;
    try {
      captured=await this.browser.captureVoiceMessage(id,message.id,{allowed:true,signal}); signal?.throwIfAborted();
      const audio=captured?.audio, seconds=captured?.media?.durationSeconds;
      const mime=audio?.mimeType?.split(';')[0].trim().toLowerCase();
      if(captured?.conversation?.id!==id || captured.messageId!==message.id || !/^voice:[a-f0-9]{64}$/.test(captured.captureId||'') || captured.understandingScope!=='single-message-audio' || captured.media?.type!=='voice' || captured.interval?.scope!=='single-message-audio' || captured.interval.startSeconds!==0 || !Number.isFinite(seconds) || seconds<=0 || seconds>120 || captured.interval.durationSeconds!==seconds || !audio || !path.isAbsolute(audio.path||'') || !Number.isSafeInteger(audio.bytes) || audio.bytes<1 || audio.bytes>25*1024*1024 || !['audio/wav','audio/x-wav','audio/wave','audio/mpeg','audio/mp3','audio/mp4','audio/x-m4a','audio/ogg','audio/webm','audio/aac','audio/amr'].includes(mime)) throw new Error('指定语音消息的身份、时长或采集范围未核实，当前会话已暂停。');
      const stat=fs.lstatSync(audio.path);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==audio.bytes) throw new Error('指定语音的临时文件未通过核对，当前会话已暂停。');
      let result;
      try { result=await adapter.transcribeAudio({source:audio.path,startSeconds:0,durationSeconds:seconds,backend:'local-whisper',language:'auto'},{signal}); }
      catch { signal?.throwIfAborted(); throw mediaUnavailable('本地语音转写未完成。'); }
      signal?.throwIfAborted();
      if (result?.ok === false && result.status === 'failed' && result.backend === 'local-whisper' && result.kind === 'transcription') {
        throw mediaUnavailable('本地语音转写未完成。');
      }
      const intervalValid=result?.interval?.startSeconds===0 && Number.isFinite(result.interval.durationSeconds) && result.interval.durationSeconds>0 && result.interval.durationSeconds<=Math.min(120,seconds+1/16000);
      if(result?.ok===false && result.status==='no-speech' && result.backend==='local-whisper' && result.kind==='transcription' && typeof result.text==='string' && !result.text.trim() && Array.isArray(result.segments) && result.segments.length===0 && intervalValid) return {messageId:message.id,media:{type:'voice',durationSeconds:seconds},frames:[],audioStatus:'no-recognized-speech',understandingScope:'single-message-audio-no-speech',backend:'local-whisper',interval:{startSeconds:0,durationSeconds:result.interval.durationSeconds},note:'本地识别未识别到对白，不能据此确定是否静音、声音太轻或听不清；没有推断说话内容或环境声。'};
      if(result?.ok!==true || result.backend!=='local-whisper' || result.kind!=='transcription' || typeof result.text!=='string' || !result.text.trim() || result.text.length>16_000 || !intervalValid) throw new Error('语音转写失败或未返回有效文字和有界时长，当前会话已暂停，请本人查看，未猜测内容。');
      return {messageId:message.id,media:{type:'voice',durationSeconds:seconds},frames:[],transcription:{text:result.text.trim(),backend:'local-whisper',interval:{startSeconds:0,durationSeconds:result.interval.durationSeconds}},understandingScope:'single-message-audio-transcription',note:'仅转写这条许可会话中的语音消息，未写入全局视频记忆。'};
    } finally { if(/^voice:[a-f0-9]{64}$/.test(captured?.captureId||'')) await this.browser.releaseVoiceCapture(captured.captureId); }
  }
  async observeMessage(id,messageId,{signal,includeWork=true,onVideoObservation,includeComments=false,expectedMessage}={}) {
    if(onVideoObservation!==undefined&&typeof onVideoObservation!=='function')throw new TypeError('分享视频续看须由本机队列提供。');
    const snapshot=await this.readConversation(id,{signal});
    const message=messagesOf(snapshot).find(item=>item.id===messageId);
    if (expectedMessage && !sameMessage(message, expectedMessage)) throw mediaChanged('开始读取前指定消息已变化。');
    if(!message?.media || message.unsupported) throw new Error('指定消息没有可核对的媒体或附件。');
    const privateShare = includeWork && message.media.type === 'shared-work' && this.observeSharedWork &&
      snapshot.conversation.isGroup === false && message.sender === 'incoming';
    if(message.media.type==='voice') {
      const result=await this.transcribeMessage(id,message,{signal});
      const after=messagesOf(await this.readConversation(id,{signal})).find(item=>item.id===messageId);
      if(!sameMessage(after,message)) throw mediaChanged('语音采集或转写期间消息已变化，未采用本次转写。');
      return result;
    }
    if(typeof this.browser.captureMessage!=='function') throw mediaUnavailable('私信画面适配尚未加载。');
    let captured;
    const coverSignal = privateShare ? AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]) : signal;
    try { captured=await this.browser.captureMessage(id,messageId,{allowed:true,signal:coverSignal}); }
    catch(error) {
      signal?.throwIfAborted();
      if(message.media.type!=='shared-work' || !['CHAT_MEDIA_UNAVAILABLE', 'CHAT_MEDIA_CAPTURE_TIMEOUT'].includes(error.code) && error.name !== 'TimeoutError') throw error;
      captured={messageId,frames:[],imageStatus:'分享卡片没有可截取画面，继续核对作品链接。'};
    }
    if(captured.loginRequired||captured.verificationRequired||captured.blocked) throw accountActionRequired();
    if(captured.messageId!==messageId || captured.conversation?.id && captured.conversation.id!==id) throw mediaChanged('指定消息的画面身份未通过核对。');
    const after=messagesOf(await this.readConversation(id,{signal})).find(item=>item.id===messageId);
    if(!sameMessage(after,message)) throw mediaChanged('读取期间指定消息已变化。');
    const frameLimit = message.media.type === 'video-attachment' ? 3 : message.media.animatedHint === true ? 2 : 1;
    const result={...captured,messageId,frames:(captured.frames??[]).slice(0,frameLimit)};
    if(includeWork && message.media.type==='shared-work') {
      const hoursAbort = privateShare && typeof this.videoLimits?.privateVideoSchedule === 'function' ? new AbortController() : null;
      const playbackSignal = hoursAbort && signal ? AbortSignal.any([signal, hoursAbort.signal]) : hoursAbort?.signal ?? signal;
      const checkPrivateVideoHours = () => {
        const timing = this.videoLimits?.privateVideoSchedule?.();
        if (timing?.allowed === false) {
          throw Object.assign(new Error(timing.reason), { code: 'CHAT_PRIVATE_VIDEO_HOURS' });
        }
      };
      const privateAccess = privateShare
        ? grantPrivateVideoAccess(message, () => {
          playbackSignal?.throwIfAborted();
          const contact = validatePolicy(load(this.policyFile, this.policy)).allowlist.find(item => item.id === id);
          if (!contact || contact.isGroup || !matchesAuthorizedContact(contact, snapshot.contact)) {
            throw new Error('私信作品所属会话的许可已改变。');
          }
          checkPrivateVideoHours();
        }) : undefined;
      if (!privateAccess) {
        const limits = (this.videoLimits ?? (await this.videoInspector()).limits()).state();
        if (!limits.allowed) { result.note = `当前只读取分享卡片封面和网页元数据，未播放作品：${limits.reason}`; return result; }
      }
      let inspector, openedByInspector = false, hoursTimer;
      try {
        if (hoursAbort) {
          checkPrivateVideoHours();
          hoursTimer = setInterval(() => {
            if (playbackSignal.aborted) return;
            try { checkPrivateVideoHours(); } catch (error) { hoursAbort.abort(error); }
          }, 1000);
          hoursTimer.unref?.();
        }
        const resolved=await this.browser.openSharedVideo(id,messageId,{allowed:true,signal:playbackSignal,...(privateAccess ? { privateVideoAccess: privateAccess } : {})});
        result.sharedWork=resolved;
        if(!resolved.url) {result.note=resolved.reason||'分享作品链接未核实，只读取卡片。';return result;}
        if(resolved.isPhotoGallery===true) {result.note='分享的是图文作品；本次只读取卡片封面及核实公开链接，没有播放视频。';return result;}
        bindPrivateVideoAccess(privateAccess, resolved.videoId);
        const acceptObserved=async observed=>{
          playbackSignal?.throwIfAborted();
          const nativeProof=observed?.frameProof!==undefined&&(await import('./core.mjs')).verifySharedVideoFrameProof(observed,resolved.videoId);
          if(observed?.frameProof!==undefined?!nativeProof:!verifiedSharedVideoSample(observed,resolved.videoId))throw new Error('未确认同一分享作品的实际视频帧和播放时间推进，只保留卡片信息。');
          const afterSampling=messagesOf(await this.readConversation(id,{signal:playbackSignal})).find(item=>item.id===messageId);
          if(!sameMessage(afterSampling,message))throw mediaChanged('作品采样期间分享消息已经变化，未采用这次视频画面。');
          if (privateAccess) checkPrivateVideoHours();
          const frames=nativeProof?observed.frames:observed.frames.filter(frame=>frame.videoId===resolved.videoId&&Number.isFinite(frame.time)&&frame.time>=observed.observation.beforeTime-0.25&&frame.time<=observed.observation.afterTime+0.25);
          const decoder = observed.state?.playbackBackend === 'local-decoder';
          const packed = decoder ? prepareVideoFrames(frames, { signal }) : null;
          const storyboard = packed?.manifest.status === 'storyboard';
          const cover = result.frames.slice(0, 1);
          return { ...result, frames: storyboard ? [...packed.frames, ...cover] : [...cover, ...frames.slice(0, 3)],
            ...(storyboard ? { visualPacking: packed.manifest } : {}),
            sharedWork: { ...resolved, state: observed.state, observation: observed.observation },
            ...(includeComments && observed.comments?.videoId === resolved.videoId ? { comments: observed.comments } : {}),
            understandingScope: nativeProof || decoder ? 'card-cover-and-timed-video-sampling' : 'card-cover-and-three-second-video-sampling',
            ...(observed.watchOutcome ? { watchOutcome: observed.watchOutcome } : {}),
            note: nativeProof || decoder ? `以下是本批实际视频分时画面，采集历时${observed.observation.actualWallSeconds.toFixed(2)}秒。整条是否播放到末尾由连续观看回执说明。` : '以下是实际作品的有限采样，没有音频，不能据此判断整条内容。' };
        };
        let observed;
        if (this.observeSharedWork) observed = await this.observeSharedWork({ url: resolved.url, videoId: resolved.videoId, signal: playbackSignal,
          ...(privateAccess ? { privateVideoAccess: privateAccess } : {}),
          ...(includeComments ? { includeComments: true } : {}),
          ...(onVideoObservation?{onObservation:async(raw,progress)=>onVideoObservation(await acceptObserved(raw),progress)}:{}) });
        else {
          inspector = await this.videoInspector();
          await inspector.execute('douyin_open_video',{url:resolved.url},{signal});
          openedByInspector = true;
          await inspector.execute('douyin_play', {}, {signal});
          observed=await inspector.execute('douyin_observe',{seconds:3},{signal});
          if (includeComments) {
            try { observed.comments = await inspector.readPublicComments({ videoId: resolved.videoId, signal }); }
            catch { signal?.throwIfAborted(); observed.comments = { videoId: resolved.videoId, status: 'unavailable', rows: [] }; }
          }
        }
        Object.assign(result,await acceptObserved(observed));
        if (privateAccess) {
          const sample = observed.observation;
          const seconds = observed.watchOutcome?.playbackProgressSeconds ?? sample.playbackProgressSeconds ?? sample.afterTime - sample.beforeTime;
          this.videoLimits?.recordPrivateVideo?.(seconds);
        }
      }catch(error) {
        signal?.throwIfAborted();
        const reason = hoursAbort?.signal.reason ?? error;
        if (reason?.code === 'CHAT_PRIVATE_VIDEO_HOURS') {
          result.note = `${reason.message} 本次只读取分享卡片。`;
          return result;
        }
        if(onVideoObservation || error.needsUserAction || ['CHAT_MEDIA_MESSAGE_CHANGED', 'CHAT_ACCOUNT_ACTION_REQUIRED', 'CHAT_CONVERSATION_IDENTITY_MISMATCH'].includes(error.code)) throw error;
        result.note='作品观察未完成，只取得分享卡片资料。';
      }
      finally {
        clearInterval(hoursTimer);
        releasePrivateVideoAccess(privateAccess);
        if (openedByInspector) await inspector.execute('douyin_pause', {}, { signal }).catch(() => {});
      }
    }
    return result;
  }

  replyBatch(contact, incoming, context, messages, fresh = []) {
    const references = new Set([
      ...referencedSharedWork(contact, incoming, context, messages),
      ...referencedAttachments(contact, incoming, context, messages),
      ...(contact.isGroup ? relatedGroupMedia(incoming, context, messages, fresh) : []),
    ].map(message => message.id));
    const targets = new Set(incoming.map(message => message.id));
    const recent = new Set(context.map(message => message.id));
    const lastTarget = messages.findLastIndex(message => targets.has(message.id));
    const lastRelated = messages.findLastIndex(message => references.has(message.id));
    const current = messages.slice(0, Math.max(lastTarget, lastRelated) + 1);
    const selectedTargets = current.filter(message => targets.has(message.id)).slice(-maxReplyMessages);
    const referenceRoom = maxReplyMessages - selectedTargets.length;
    const selectedReferences = referenceRoom
      ? current.filter(message => references.has(message.id) && !targets.has(message.id)).slice(-referenceRoom) : [];
    const selected = new Set([...selectedTargets, ...selectedReferences].map(message => message.id));
    const free = maxReplyMessages - selected.size;
    if (free) {
      const history = current.slice(0, lastTarget).filter(message => recent.has(message.id) && !selected.has(message.id) && isReplyableMessage(message));
      history.slice(-free).forEach(message => selected.add(message.id));
    }
    const replyContext = current.filter(message => selected.has(message.id));
    const mediaMessages = replyContext.filter(message => message.media && (targets.has(message.id) || references.has(message.id))
      && (!isMetadataMessage(message) || this.browser.canCaptureAttachment?.(message) === true));
    return { replyContext, mediaMessages, replyToIds: selectedTargets.map(message => message.id) };
  }

  async collectReplyMedia(contact, mediaMessages, signal) {
    const observations = [];
    let remaining = maxReplyFrames, fileReads = 0;
    const recentVisuals = new Set(mediaMessages.filter(message => !['voice', 'file'].includes(message.media.type))
      .slice(-maxReplyFrames).map(message => message.id));
    let visualSlots = recentVisuals.size;
    for (const message of mediaMessages) {
      signal.throwIfAborted();
      const type = message.media.type;
      const visual = !['voice', 'file'].includes(type);
      if (visual && !recentVisuals.has(message.id) || type === 'file' && ++fileReads > 2) {
        observations.push(unreadMedia(message, true));
        continue;
      }
      const frameAllowance = visual ? remaining - --visualSlots : 0;
      try {
        const observed = this.groupVideos?.previousObservation(contact,message)
          || await this.observeMessage(contact.id,message.id,{signal,expectedMessage:message});
        if (observed.messageId !== message.id || !Array.isArray(observed.frames)) throw mediaChanged('媒体观察结果未绑定到指定消息。');
        const limited = limitReplyFrames(observed,frameAllowance);
        remaining -= limited.frames.length;
        observations.push(limited);
      } catch (error) {
        signal.throwIfAborted();
        if (!['CHAT_MEDIA_UNAVAILABLE', 'CHAT_MEDIA_CAPTURE_TIMEOUT'].includes(error.code) && error.name !== 'TimeoutError') throw error;
        this.log('message.media_skipped', { recipientId: contact.id, messageIds: [message.id], code: 'CHAT_MEDIA_UNAVAILABLE' });
        observations.push(unreadMedia(message));
      }
    }
    return observations;
  }

  async configure({ recipientIds, dailyReplyLimit: _legacyDailyReplyLimit, allowConversationOnly = false, groupMentionNames = this.policy.groupMentionNames } = {}) {
    if (this.running || this.starting || this.busy || this.worker()?.alive) throw new Error('请先停止私信自动回复，再修改白名单或预算。');
    if (!Array.isArray(recipientIds) || recipientIds.some((id) => typeof id !== 'string') || new Set(recipientIds).size!==recipientIds.length) throw new Error('请选择已核对的个人或群聊会话，不能重复选择。');
    if (typeof allowConversationOnly !== 'boolean') throw new Error('已有会话授权必须由本人明确勾选。');
    const result = await this.browser.listContacts({});
    if (result.blocked || result.loginRequired || result.verificationRequired) throw new Error('请在专用 Edge 完成登录或验证。');
    const allowlist = recipientIds.map((id) => {
      const contact = result.contacts?.find((item) => item.id === id);
      if (['identityVersion', 'identityKind', 'identityHash'].some(key => contact?.[key] !== undefined) && !hasStableConversationIdentity(contact)) throw new Error('所选会话的稳定身份信息不完整或冲突，请重新核对。');
      const following = contact?.followed === true && contact.isGroup === false;
      const manual = allowConversationOnly === true && canSelectManualAuthorization(contact);
      if (!following && !manual) throw new Error('所选会话尚未核对。请勾选“我已核对所选会话”，再选择个人或群聊会话。');
      const verifiedManual = manual && canAuthorizeConversation(contact);
      return { id, name: contact.name || contact.displayName || '联系人', followed: following ? true : null, isGroup: contact.isGroup, verifiedAt: new Date().toISOString(), authorizationKind: following ? 'following' : verifiedManual ? (contact.isGroup ? 'existing-group' : 'existing-conversation') : 'manual', ...(contact.identityVerified === true && contact.identityBinding ? { identityVerified: true, identityBinding: contact.identityBinding } : {}), ...(hasStableConversationIdentity(contact) ? { identityVersion: 2, identityKind: contact.identityKind, identityHash: contact.identityHash } : {}), ...(manual ? { relationshipStatus: 'unavailable' } : {}), relationshipEvidence: following ? contact.relationshipEvidence || '浏览器关系回读' : verifiedManual ? (contact.isGroup ? '本人核对群聊稳定身份并明确授权。' : '本人核对稳定会话身份后明确授权，关注关系尚未核实。') : '本人勾选现有会话并确认按' + (contact.isGroup ? '群聊' : '个人') + '处理；未取得稳定身份时发送前仍核对显示名和类型。' };
    });
    const policy = validatePolicy({ version: 1, enabled: false, allowlist, dailyReplyLimit: null, groupMentionNames });
    this.acquire();
    try { this.control(() => { this.assertOwned(); this.policy = policy; save(this.policyFile, this.policy); }); this.log('policy.updated', { recipientIds, dailyReplyLimit: null }); }
    finally { this.release(); }
    return this.state();
  }

  async start({ schedule = true, signal } = {}) {
    signal?.throwIfAborted();
    if (this.running) return this.state();
    if (this.starting) return this.starting;
    this.starting = this.begin(schedule, signal);
    try { return await this.starting; } finally { this.starting = null; if (!this.running) this.release(); }
  }
  async resumeAfterMaintenance() {
    this.clearReplyQualifications();
    if (!readFriendInteractionsEnabled(this.stateDir)) return this.state();
    const policy = validatePolicy(load(this.policyFile, this.policy));
    if (!policy.allowlist.length) return this.state();
    this.acquire();
    try {
      this.abort = new AbortController();
      this.stopContext = null;
      this.starting = null;
      this.busy = false;
      this.control(() => {
        this.assertOwned();
        const next = validatePolicy(load(this.policyFile, this.policy));
        next.enabled = true;
        this.policy = next;
        save(this.policyFile, next);
        save(this.lockFile, { pid: process.pid, runId: this.runId, heartbeatAt: new Date().toISOString(), status: 'running' });
      });
      this.running = true;
      this.startPolling({ immediate: false });
      this.log('service.resumed_without_baseline', { message: '待处理消息处理完成后恢复检查，没有重建基线或读取会话。' });
      return this.state();
    } catch (error) {
      this.running = false;
      this.stopPolling();
      try { this.release(); } catch { /* 保留原错误和文件锁，交给下一入口核对。 */ }
      throw error;
    }
  }
  setReplyProvider(provider) {
    if (provider !== undefined && typeof provider !== 'function') throw new TypeError('私信回复提供器必须是本机函数。');
    if (this.running || this.starting || this.busy) throw new Error('请先停止私信自动回复，再修改回复提供器。');
    this.agent.replyProvider = provider;
  }
  notifyIncoming(recipientId) {
    if (recipientId !== undefined && !this.policy.allowlist.some(contact => contact.id === recipientId)) return false;
    if (!this.running || this.abort?.signal.aborted) return false;
    if (recipientId !== undefined) {
      this.incomingPriority.add(recipientId);
      if (!this.burstUntil.has(recipientId)) this.burstUntil.set(recipientId, Date.now() + 160);
      const generation = this.activeGenerations.get(recipientId);
      if (generation && !generation.signal.aborted) {
        generation.abort(Object.assign(new Error('收到同一会话的新消息，重新读取后一起回复。'), { code: 'CHAT_MODEL_NEW_INCOMING' }));
      }
    }
    return this.requestPoll();
  }
  requestPoll() {
    if (!this.running || this.abort?.signal.aborted || !this.runId) return false;
    this.pollRequested = true;
    // 新通知与定时检查合并；生成或发送中到达的消息只留下一个补扫请求。
    if (this.busy) { this.wakePoll?.(); return true; }
    if (this.pollScheduled) return true;
    const scheduled = { runId: this.runId };
    this.pollScheduled = scheduled;
    queueMicrotask(() => {
      if (this.pollScheduled !== scheduled) return;
      this.pollScheduled = null;
      if (!this.running || this.runId !== scheduled.runId || this.abort?.signal.aborted) return;
      this.pollRequested = false;
      void this.poll().catch(() => {});
    });
    return true;
  }
  startPolling({ immediate = true } = {}) {
    this.stopPolling();
    this.browserWaitError = null;
    this.lastFullScanAt = 0;
    this.coveredAt = 0;
    this.lastHintProbeAt = Date.now();
    this.unreadProbeUnavailable = false;
    this.timer = setInterval(() => this.requestPoll(), this.pollIntervalMs); this.timer.unref?.();
    this.subscribeNotifications();
    if (immediate) this.requestPoll();
  }
  subscribeNotifications() {
    if (typeof this.browser.subscribeIncoming !== 'function' || !this.running || !this.timer || this.subscription) return;
    const token = new AbortController(), runId = this.runId;
    this.subscription = token;
    this.notificationRetryAt = null;
    const signal = AbortSignal.any([this.abort.signal, token.signal]);
    const current = () => this.subscription === token && this.running && this.runId === runId && !signal.aborted;
    this.notificationsTask = (async () => {
      try {
        const unsubscribe = await this.browser.subscribeIncoming(event => {
          if (current()) this.notifyIncoming(typeof event === 'string' ? event : event?.recipientId);
        }, {
          recipientIds: this.policy.allowlist.map(contact => contact.id), signal,
          assertOwner: () => current() && this.assertOwned().owned === true
        });
        if (typeof unsubscribe !== 'function') return;
        if (current()) this.incomingUnsubscribe = unsubscribe;
        else await unsubscribe();
      } catch {
        if (!current()) return;
        this.subscription = null;
        token.abort();
        this.notificationRetryAt = Date.now() + 10_000;
        this.log('service.notifications_unavailable', { message: '消息通知暂不可用，继续使用定时检查。' });
      }
    })();
  }
  stopPolling() {
    this.subscription?.abort();
    this.subscription = null;
    this.notificationRetryAt = null;
    clearInterval(this.timer); this.timer = null;
    this.incomingPriority.clear(); this.readRetries.clear(); this.burstUntil.clear();
    this.pollRequested = false; this.pollScheduled = null;
    const unsubscribe = this.incomingUnsubscribe; this.incomingUnsubscribe = null;
    if (typeof unsubscribe === 'function') {
      try { this.notificationCleanup = Promise.resolve(unsubscribe()).catch(() => {}); } catch { /* 关闭订阅失败不恢复服务或重复发送。 */ }
    }
  }
  conversationBaseline(contact, old, snapshot, messages) {
    this.qualifyNativeBacklog(contact, old, snapshot, messages);
    const now = new Date().toISOString();
    const next = {
      status: 'ready', seen: messages.map(item => item.id).slice(-2000), context: [],
      unanswered: structuredClone(old?.unanswered || []), autoBacklog: structuredClone(old?.autoBacklog || null),
      startedAt: now, lastCheckedAt: now,
    };
    recheckSupportedBacklog(next.autoBacklog, messages);
    const pending = old?.recoveryQueue || old?.pending;
    if (['inflight', 'delivery-uncertain'].includes(old?.statusBeforeIdentityPause ?? old?.status) && !pending?.incoming?.length) {
      archivePending(next, { ...(pending || {}), phase: 'delivery-uncertain', incoming: pending?.incoming || [], legacyUncertain: true }, '原发送不明证据不完整，保留自动读回，不重发。');
    }
    if (Array.isArray(old?.retry) && old.retry.length && !pending?.incoming?.length) {
      archivePending(next, { phase: 'superseded', incoming: structuredClone(old.retry) }, '旧重答队列缺少完整恢复证据，仅留人工待答，不自动补发。');
    }
    if (pending?.incoming?.length && pending.phase !== 'handled-by-user' && !pending.backlogAuthorization) {
      const restored = recoverableIncoming(pending, contact, messages, load(this.stopFile, null));
      if (restored) {
        next.recoveryQueue = structuredClone(pending);
        this.log('recovery.queued', { recipientId: contact.id, messageIds: restored.map(item => item.id), message: '维护中断前已核对且未开始发送的消息进入恢复队列，未修改旧消息水位。' });
      } else {
        archivePending(next, pending, '重启时缺少完整未发送与消息资格证据，或消息/会话已变化；仅留人工待答，不自动补发。');
        this.log('baseline.skipped_pending', { recipientId: contact.id, message: '未答消息保留在本机清单，不自动补发。' });
      }
    }
    return next;
  }
  async begin(schedule, externalSignal) {
    this.clearReplyQualifications();
    if(!readFriendInteractionsEnabled(this.stateDir))throw new Error('好友互动总开关已关闭，未启动私信回复。');
    if (!this.config?.apiKey && typeof this.agent.replyProvider !== 'function') throw new Error('没有找到 DeepSeek API Key。');
    this.acquire();
    this.policy = validatePolicy(load(this.policyFile, this.policy));
    const authorizedBefore = JSON.stringify(this.policy.allowlist);
    if (!this.policy.allowlist.length) throw new Error('请先保存核对后的白名单。');
    this.abort = new AbortController();
    this.stopContext=null;
    const externalAbort = () => this.abort.abort(externalSignal.reason || new Error('启动任务已停止。'));
    if (externalSignal?.aborted) externalAbort(); else externalSignal?.addEventListener('abort', externalAbort, { once: true });
    const signal = this.abort.signal;
    try {
      const contacts = await this.browser.listContacts({ signal, backgroundOnly: true }); signal.throwIfAborted();
      if (contacts.blocked || contacts.loginRequired || contacts.verificationRequired) throw Object.assign(new Error('专用聊天页需要登录或验证。'), { code: 'CHAT_LOGIN_REQUIRED' });
      const verifiedAllowlist = [], identityFailures = [];
      let canStart = false;
      for (const stored of this.policy.allowlist) {
        const current = contacts.contacts?.find((item) => item.id === stored.id);
        const old = this.watermarks.contacts[stored.id];
        let reading = false;
        try {
          let contact = verifiedAuthorizedContact(stored, current);
          if (old?.identityReviewRequired) { verifiedAllowlist.push(contact); canStart = true; continue; }
          reading = true;
          const snapshot = await this.browser.readConversation(contact.id, { allowed: true, signal, weak: ['manual', 'existing-conversation', 'existing-group'].includes(contact.authorizationKind), backgroundOnly: true });
          reading = false;
          signal.throwIfAborted();
          const messages = messagesOf(snapshot);
          assertConversationSnapshot(contact, snapshot);
          contact = verifiedAuthorizedContact(contact, snapshot.contact);
          this.watermarks.contacts[contact.id] = this.conversationBaseline(contact, old, snapshot, messages);
          verifiedAllowlist.push(contact);
          canStart = true;
        } catch (error) {
          signal.throwIfAborted();
          if (error.code !== 'CHAT_CONVERSATION_IDENTITY_MISMATCH') throw error;
          identityFailures.push({ id: stored.id, old, error });
          verifiedAllowlist.push(stored);
          // 列表已核实而打开会话时身份变动，保留原有的定时复查。
          canStart ||= reading;
        }
      }
      if (!canStart) throw identityFailures[0].error;
      signal.throwIfAborted();
      this.control(() => {
        this.assertOwned();
        const policy = validatePolicy(load(this.policyFile, this.policy));
        if (JSON.stringify(policy.allowlist) !== authorizedBefore) throw new Error('启动核对期间许可名单已变化，未覆盖新设置或启动回复。');
        for (const { id, old, error } of identityFailures) {
          const now = Date.now();
          const autoBacklog = old?.autoBacklog ?? { version: 1, source: 'authorized-unsent-backlog-v1', retryCount: 1, state: 'waiting' };
          this.watermarks.contacts[id] = {
            seen: [], context: [], unanswered: [], ...old,
            status: 'paused', identityReviewRequired: true, baselinePending: true,
            statusBeforeIdentityPause: old?.statusBeforeIdentityPause ?? old?.status,
            reason: '这条会话的身份暂时无法核对，稍后自动复查。',
            autoBacklog: { ...autoBacklog, nextRetryAt: new Date(Math.max(now + 30_000, Date.parse(autoBacklog.nextRetryAt) || 0)).toISOString() },
            lastCheckedAt: new Date(now).toISOString(),
          };
          this.log('contact.identity_review_required', { recipientId: id, code: error.code });
        }
        this.policy = { ...policy, allowlist: verifiedAllowlist, enabled: true };
        this.persist(); save(this.policyFile, this.policy); save(this.lockFile, { pid: process.pid, runId: this.runId, heartbeatAt: new Date().toISOString(), status: 'running' });
      }); this.running = true;
      this.log('service.started', { message: '已建立现有消息基线，只回复此后新收到的私信。' });
      if (schedule) this.startPolling();
      return this.state();
    } catch (error) {
      this.running = false; this.stopPolling(); this.policy.enabled = false;
      const deferred = ['CHAT_FOREGROUND', 'BROWSER_NOT_RUNNING', 'CHAT_PAGE_NOT_OPEN', 'CHAT_PAGE_LEFT_DOUYIN'].includes(error.code);
      this.log(deferred ? 'service.deferred' : 'service.start_failed', { code: error.code || '', message: error.message });
      throw error;
    }
    finally { externalSignal?.removeEventListener('abort', externalAbort); }
  }
  stop({preservePending=false,reason='user-stop'}={}) {
    this.clearReplyQualifications();
    if(preservePending){try{const master=load(path.join(this.stateDir,'friend-interactions-policy.json'),{version:1,enabled:true});if(master?.version!==1||master.enabled!==true)preservePending=false;}catch{preservePending=false;}}
    if (this.ownershipLost) return this.state();
    const worker = this.worker();
    if (this.runId && worker?.owned !== true) { this.loseOwnership(); return this.state(); }
    if (worker?.alive && !worker.owned) {
      if (!worker.runId) throw new Error('另一个入口正在取得锁，请稍后停止。');
      save(this.stopFile, { targetRunId: worker.runId, requestId: randomUUID(), requestedAt: new Date().toISOString(),preservePending:preservePending===true,reason });
      return { ...this.state(), stopping: true, message: '已向当前回复进程发送停止请求。' };
    }
    if(!this.runId&&!preservePending)this.acquire();
    this.stopContext={preservePending:preservePending===true,reason};if(this.runId){for(const mark of Object.values(this.watermarks.contacts)){delete mark.retry;if(!preservePending){if(mark.pending)mark.pending.restartAllowed=false;if(mark.recoveryQueue)mark.recoveryQueue.restartAllowed=false;}else if(mark.pending?.recoveryEvidence?.beforeDispatch===true&&['model','observing','superseded','outbound-wait','stopped-before-send'].includes(mark.pending.phase))allowMaintenanceRecovery(mark.pending);}this.persist();}this.running = false; this.stopPolling(); this.groupVideos?.interrupt();this.abort?.abort(new Error('用户停止私信自动回复。')); this.policy.enabled = false; this.log('service.stopped',{preservePending:preservePending===true,reason}); this.release(); return this.state();
  }
  resumeContact(id) {
    if (this.running || this.starting || this.busy || this.worker()?.alive) throw new Error('请先停止自动回复，再人工解除联系人暂停。');
    this.acquire();
    try { this.control(() => { this.assertOwned(); this.policy = validatePolicy(load(this.policyFile, this.policy)); this.watermarks = load(this.watermarkFile, this.watermarks);
      if (!this.policy.allowlist.some((item) => item.id === id)) throw new Error('联系人不在白名单。');
      const mark = this.watermarks.contacts[id]; if (mark) {const at=new Date().toISOString();for(const item of mark.unanswered||[])if(!item.handledByUserAt)item.handledByUserAt=at;if(mark.pending)archivePending(mark,mark.pending,'用户明确核对后解除暂停，保留审计，不重发旧消息。',{handledByUserAt:at});if(mark.recoveryQueue)archivePending(mark,mark.recoveryQueue,'用户明确核对后结束恢复队列，不自动补发。',{handledByUserAt:at});delete mark.pending;delete mark.recoveryQueue;delete mark.retry;this.clearReplyQualifications();delete mark.identityReviewRequired;mark.status = 'ready'; mark.reason = ''; this.persist(); }
    }); this.log('contact.manually_resolved', { recipientId: id, message: '用户确认已核对发送结果；下次启动将重新建立基线，不重发旧消息。' }); }
    finally { this.release(); }
    return this.state();
  }

  autoRecords(mark) { return (mark.unanswered || []).filter(automaticRecord); }
  qualifyNativeBacklog(contact, mark, snapshot, messages) {
    if (!mark || !hasStableConversationIdentity(contact) || !hasStableConversationIdentity(snapshot.contact) || !matchesAuthorizedContact(contact, snapshot.contact) || snapshot.conversation?.id !== contact.id) return;
    const stopRequest = load(this.stopFile, null);
    for (const record of this.autoRecords(mark)) {
      const evidence = qualifyNativeUnanswered(record, mark, messages, snapshot, contact, stopRequest);
      if (evidence) { record.recoveryEvidence = evidence; mark.autoBacklog = null; this.log('backlog.native_arrival_qualified', { recipientId: contact.id, count: 1 }); }
    }
  }
  autoDue(mark) { return Boolean(mark && mark.autoBacklog?.state !== 'waiting-evidence' && (this.autoRecords(mark).length || ['inflight', 'delivery-uncertain'].includes(mark.status) && mark.pending?.incoming?.length) && Date.now() >= (Date.parse(mark.autoBacklog?.nextRetryAt) || 0)); }
  backlogPause(mark, reason) {
    const queue = mark.autoBacklog ??= { version: 1, source: 'authorized-unsent-backlog-v1', retryCount: 0 };
    queue.retryCount = Math.min(20, (queue.retryCount || 0) + 1); queue.state = 'waiting'; queue.reason = reason;
    queue.nextRetryAt = new Date(Date.now() + Math.min(300_000, 5_000 * 2 ** Math.min(queue.retryCount - 1, 6))).toISOString();
    this.persist();
  }
  settleBacklog(record, messageId, method) {
    record.autoHandled = true; record.autoHandledAt = new Date().toISOString(); record.autoHandledBy = 'dafeiyu';
    record.autoHandledProof = { version: 1, source: 'authorized-unsent-backlog-v1', method, messageId, confirmed: true };
    if (record.autoAttempt) record.autoAttempt.state = 'confirmed';
  }
  restoreBacklogReceipt(contact, mark) {
    const queue = mark.autoBacklog, receipt = queue?.receipt;
    if (receipt?.confirmed !== true || receipt.key !== queue.key || !Array.isArray(receipt.archiveIds) || !Array.isArray(receipt.targets) || !matchesAuthorizedContact(queue.authorizationContact, contact) || !matchesAuthorizedContact(contact, queue.authorizationContact)) return false;
    const key = createHash('sha256').update(JSON.stringify([contact.id, receipt.archiveIds.slice().sort(), receipt.targets.map(item => [item.id, item.fingerprint])])).digest('hex');
    if (key !== receipt.key || !this.outbound.history(contact.id).some(item => item.confirmed === true && item.kind === 'reply' && item.messageId === receipt.messageId)) return false;
    let settled = false;
    for (const id of receipt.archiveIds) {
      const record = this.autoRecords(mark).find(item => item.archiveId === id);
      const source = record?.recoveryEvidence?.qualifiedIncoming;
      if (!Array.isArray(source) || !source.length || source.some(item => !validBacklogQualification(record, item))) continue;
      const sourceHash = createHash('sha256').update(JSON.stringify(source.map(item => [item.message.id, item.fingerprint]))).digest('hex');
      if (record.autoAttempt?.queueKey === key && record.autoAttempt.sourceHash === sourceHash && JSON.stringify(record.autoAttempt.targets) === JSON.stringify(receipt.targets) && matchesAuthorizedContact(record.recoveryEvidence.contact, contact) && matchesAuthorizedContact(contact, record.recoveryEvidence.contact)) { this.settleBacklog(record, receipt.messageId, 'persisted-platform-and-outbound-receipt'); settled = true; }
    }
    if (settled) this.persist(); return settled;
  }
  reserveBacklogDispatch(mark) {
    const queue = mark.autoBacklog;
    if (!queue || queue.source !== 'authorized-unsent-backlog-v1' || !queue.text || !Array.isArray(queue.archiveIds)) throw new Error('自动补答缺少独立来源记录，未输入。');
    for (const id of queue.archiveIds) {
      const record = this.autoRecords(mark).find(item => item.archiveId === id);
      if (!record || ['reserved', 'uncertain'].includes(record.autoAttempt?.state)) throw new Error('自动补答记录已有未确认输入，未重复输入。');
      const sourceHash = createHash('sha256').update(JSON.stringify(record.recoveryEvidence?.qualifiedIncoming?.map(item => [item.message?.id, item.fingerprint]))).digest('hex');
      record.autoAttempt = { version: 1, source: 'authorized-unsent-backlog-v1', queueKey: queue.key, sourceHash, targets: queue.targets, state: 'reserved', text: queue.text, at: new Date().toISOString() };
    }
    queue.state = 'sending'; this.persist();
  }
  async processAutoBacklog(contact, mark, snapshot, messages, signal) {
    signal.throwIfAborted(); if (!this.running || !this.runId) return; this.assertOwned();
    const previous = mark.autoBacklog;
    if (!this.autoRecords(mark).length) return;
    if (!this.autoDue(mark) && previous?.state !== 'waiting-evidence') return;
    const evidence = snapshot.dayEvidence ?? snapshot;
    const evidenceKey = () => createHash('sha256').update(JSON.stringify([
      snapshot.conversation?.id, snapshot.contact?.identityBinding, evidence.chronology, evidence.latestEndVerified,
      this.autoRecords(mark).map(record => [record.archiveId, record.phase, record.recoveryEvidence?.qualifiedAt, record.autoAttempt?.state]),
      contentOf(messages), messages.map(message => [message.sender, message.latestEndVerified, message.pending, message.failed, message.sent]),
    ])).digest('hex');
    if (previous?.state === 'waiting-evidence' && previous.evidenceKey === evidenceKey()) return;
    const waitForEvidence = reason => {
      const queue = mark.autoBacklog ??= { version: 1, source: 'authorized-unsent-backlog-v1', retryCount: 0 };
      Object.assign(queue, { state: 'waiting-evidence', reason, evidenceKey: evidenceKey(), nextRetryAt: null });
      this.persist();
    };
    let migratedArchiveIds = false;
    const archiveIdsInUse = new Set(this.autoRecords(mark).map(record => record.archiveId).filter(id => typeof id === 'string' && id.trim()));
    for (const record of this.autoRecords(mark)) if (typeof record.archiveId !== 'string' || !record.archiveId.trim()) {
      let id; do { id = randomUUID(); } while (archiveIdsInUse.has(id));
      record.archiveId = id; archiveIdsInUse.add(id); migratedArchiveIds = true;
    }
    if (migratedArchiveIds) this.persist();
    if (hasStableConversationIdentity(contact) && matchesAuthorizedContact(contact,snapshot.contact)) this.restoreBacklogReceipt(contact,mark);
    const allRecords = this.autoRecords(mark); if (!allRecords.length) return;
    const start = (mark.autoBacklogScanCursor || 0) % allRecords.length, records = [...allRecords.slice(start),...allRecords.slice(0,start)].slice(0,32);
    mark.autoBacklogScanCursor = (start + records.length) % allRecords.length;
    if (!hasStableConversationIdentity(contact) || !matchesAuthorizedContact(contact, snapshot.contact) || !hasStableConversationIdentity(snapshot.contact) || snapshot.conversation?.id !== contact.id || evidence.chronology !== 'oldest-first' || evidence.latestEndVerified !== true || !messages.length || messages.some(message => message.latestEndVerified !== true || message.sender === 'unknown')) { waitForEvidence('waiting-reliable-conversation'); return; }
    let ready = [], unmappedUncertain = allRecords.some(record => !records.includes(record) && dispatchUncertain(record));
    const uncertainTargets = new Set(), uncertainSources = new Set();
    for (const record of records) {
      const isUncertain = dispatchUncertain(record);
      const savedContact = record.recoveryEvidence?.contact;
      if (!matchesAuthorizedContact(savedContact, contact) || !matchesAuthorizedContact(contact, savedContact)) {if(isUncertain)unmappedUncertain=true;continue;}
      if (isUncertain) for (const item of record.recoveryEvidence.qualifiedIncoming || []) uncertainSources.add(item.message?.id + '\0' + item.fingerprint);
      const mapped = mapBacklogMessages(record, messages); if (!mapped.ready) { if(isUncertain)unmappedUncertain=true;continue; }
      if (mapped.uncertain) { mapped.targets.forEach(item => uncertainTargets.add(item.message.id)); for (const item of record.recoveryEvidence.qualifiedIncoming) uncertainSources.add(item.message.id + '\0' + item.fingerprint); }
      if (contact.isGroup) { mapped.targets = mapped.targets.filter(item => groupMessageAddressesFish(item.message,this.policy.groupMentionNames)); if(!mapped.targets.length)continue; if(messages.slice(Math.max(...mapped.targets.map(item=>item.index))+1).some(message=>message.sender==='outgoing'))mapped.canSend=false; }
      let expectedText; try { expectedText = normalizeChatReplyText(record.autoAttempt?.text ?? record.generatedText ?? record.text); } catch {}
      const outgoing = backlogOutgoingReadback(record, mapped, messages, expectedText);
      if (outgoing) { this.settleBacklog(record, outgoing.id, mapped.uncertain ? 'uncertain-matching-native-outgoing' : 'observed-native-outgoing'); continue; }
      if (mapped.canSend) ready.push({ record, mapped });
    }
    ready = unmappedUncertain ? [] : ready.filter(item => item.mapped.targets.every(target => !uncertainTargets.has(target.message.id)) && item.record.recoveryEvidence.qualifiedIncoming.every(target => !uncertainSources.has(target.message.id + '\0' + target.fingerprint)));
    if (!ready.length) {
      if (this.autoRecords(mark).length) waitForEvidence('waiting-backlog-evidence-or-outgoing');
      else { mark.autoBacklog = null; this.persist(); }
      return;
    }
    const archiveIds = ready.map(item => item.record.archiveId);
    if (archiveIds.some(id => typeof id !== 'string' || !id) || new Set(archiveIds).size !== archiveIds.length) { this.backlogPause(mark, 'waiting-archive-identity'); return; }
    const targets = [...new Map(ready.flatMap(item => item.mapped.targets).map(item => [item.message.id, item])).values()].sort((left, right) => left.index - right.index);
    const key = createHash('sha256').update(JSON.stringify([contact.id, archiveIds.slice().sort(), targets.map(item => [item.message.id, item.fingerprint])])).digest('hex');
    let queue = mark.autoBacklog;
    if (queue?.key !== key) queue = mark.autoBacklog = { version: 1, source: 'authorized-unsent-backlog-v1', key, archiveIds, generationAttempts: 0, retryCount: 0 };
    queue.targets = targets.map(item=>({id:item.message.id,fingerprint:item.fingerprint})); queue.authorizationContact = structuredClone(contact);
    const cachedMatches = queue.text && queue.watermark && compareMessageWatermark(queue.watermark, messages, snapshot).matches;
    if (!cachedMatches) {
      queue.text = null;
      const lastIncoming = messages.findLastIndex(message => message.sender === 'incoming');
      if (targets.length === 1 && targets.at(-1).index === lastIncoming && !queue.generationAttempts) {
        try { queue.text = normalizeChatReplyText(ready[0].record.generatedText ?? ready[0].record.text); queue.replySource = 'existing-matching-generated-text'; } catch {}
      }
      if (!queue.text) {
        const beforeReply = messages.slice(0, targets.at(-1).index + 1);
        const incoming = targets.map(item => item.message);
        if (incoming.length > maxReplyMessages || !incoming.every(isIncomingReply)) {
          this.backlogPause(mark, 'waiting-bounded-generation-evidence'); return;
        }
        const { replyContext, mediaMessages, replyToIds } = this.replyBatch(contact, incoming, beforeReply, beforeReply);
        const contextKey = createHash('sha256').update(JSON.stringify(messageContent(replyContext))).digest('hex');
        queue.generationContexts ??= {};
        const budget = queue.generationContexts[contextKey] ??= { attempts: 0, windowStartedAt: Date.now() };
        if (!Number.isFinite(budget.windowStartedAt)) budget.windowStartedAt = Date.now();
        if (Number.isFinite(budget.windowStartedAt) && Date.now() - budget.windowStartedAt >= 30 * 60_000) { budget.attempts = 0; budget.windowStartedAt = Date.now(); }
        if (budget.attempts >= 3) { this.backlogPause(mark, 'waiting-context-after-bounded-generation'); return; }
        budget.attempts++; queue.generationAttempts = (queue.generationAttempts || 0) + 1; queue.state = 'model';
        while (Object.keys(queue.generationContexts).length > 32) delete queue.generationContexts[Object.keys(queue.generationContexts)[0]];
        this.persist();
        this.groupVideos?.interrupt();
        const mediaObservations = await this.collectReplyMedia(contact, mediaMessages, signal);
        this.watermarks.days[dayKey()] = (this.watermarks.days[dayKey()] || 0) + 1; this.persist();
        const modelStarted = performance.now();
        try {
          const reply = await this.agent.reply({ messages: replyContext, replyToIds, mediaObservations, conversation: { displayName: contact.name, isGroup: contact.isGroup }, memoryScopeToken: bindMemoryContact(contact), signal });
          signal.throwIfAborted();
          queue.text = normalizeChatReplyText(reply.text); queue.usage = reply.usage;
          queue.modelMs = Math.round(performance.now() - modelStarted); queue.replySource = 'one-current-context-regeneration';
        }
        catch (error) { if (signal.aborted) throw error; this.backlogPause(mark, 'bounded-generation-failed'); return; }
      }
      queue.watermark = messageWatermark(messages, snapshot); this.persist();
    }
    if (typeof queue.text !== 'string' || !queue.text || [...queue.text].length > 1000) { this.backlogPause(mark, 'waiting-generated-text'); return; }
    mark.pending = { phase: 'auto-backlog', incoming: targets.map(item => structuredClone(item.message)), generatedText: queue.text, modelMs: queue.modelMs, at: new Date().toISOString(), backlogAuthorization: { version: 1, source: 'authorized-unsent-backlog-v1', contact: structuredClone(contact), archiveIds, targets: targets.map(item => ({ id: item.message.id, fingerprint: item.fingerprint })) } };
    queue.state = 'ready'; this.persist();
    let delivery;
    try { delivery = await this.deliverReply(contact, mark, { text: queue.text, usage: queue.usage }, messages, signal, snapshot, { backlog: true }); }
    catch (error) { if (signal.aborted) throw error; delivery = { confirmed: false, deliveryUncertain: ready.some(item => ['reserved', 'uncertain'].includes(item.record.autoAttempt?.state)) }; }
    if (delivery?.confirmed === true && delivery.messageId) {
      queue.receipt = { confirmed: true, messageId: delivery.messageId, key, at: new Date().toISOString(), archiveIds, targets: targets.map(item => ({ id: item.message.id, fingerprint: item.fingerprint })) }; this.persist();
      ready.forEach(item => this.settleBacklog(item.record, delivery.messageId, 'confirmed-platform-reply'));
      queue.state = 'complete'; queue.nextRetryAt = null; queue.retryCount = 0;
    } else {
      for (const item of ready) if (item.record.autoAttempt || delivery?.deliveryUncertain === true) item.record.autoAttempt = { ...(item.record.autoAttempt || { version: 1, source: 'authorized-unsent-backlog-v1', text: queue.text, at: new Date().toISOString() }), state: delivery?.deliveryUncertain === true ? 'uncertain' : 'zero-click' };
      this.backlogPause(mark, delivery?.deliveryUncertain === true ? 'waiting-native-outgoing-readback' : 'waiting-zero-click-retry');
    }
    if (mark.pending?.backlogAuthorization) delete mark.pending;
    mark.status = 'ready'; mark.reason = ''; this.persist();
  }

  async deliverReply(contact, mark, reply, latest, signal, evidence = {}, { backlog = false } = {}) {
    const deliveryStarted = performance.now();
    const modelMs = mark.pending?.modelMs;
    reply={...reply,text:normalizeChatReplyText(reply?.text)};
    const expectedWatermark = messageWatermark(latest, evidence), expectedContent = expectedWatermark.content;
    let entered = false, delivery, imageAsset = null, imageActive = false, imageDelivered = false;
    try {
      delivery = await this.outbound.run({ recipientId: contact.id, purpose: 'reply', signal }, async () => {
        signal.throwIfAborted(); this.assertOwned();
        const currentPolicy = validatePolicy(load(this.policyFile, this.policy));
        const authorized = currentPolicy.allowlist.find(item => item.id === contact.id);
        if(!readFriendInteractionsEnabled(this.stateDir))throw revokeError(this.stateDir);
        if (!currentPolicy.enabled || !matchesAuthorizedContact(contact, authorized)) throw new Error('回复许可或会话绑定已变化，未发送。');
        if(backlog){const disk=load(this.watermarkFile,this.watermarks).contacts?.[contact.id];if(disk?.autoBacklog?.key!==mark.autoBacklog?.key||mark.autoBacklog.archiveIds.some(id=>!disk.unanswered?.some(item=>item.archiveId===id&&isOpenBacklogRecord(item)&&!['reserved','uncertain'].includes(item.autoAttempt?.state))))return {confirmed:false,deliveryUncertain:false,superseded:true};}
        const current = await this.browser.readConversation(contact.id, { allowed: true, signal, weak: ['manual', 'existing-conversation', 'existing-group'].includes(contact.authorizationKind), backgroundOnly: true });
        const messages = messagesOf(current);
        assertConversationSnapshot(contact, current);
        const incoming = mark.pending?.incoming || [];
        if (!backlog && incoming.some(item => !messages.some(message => message.id === item.id && message.sender === 'incoming' && messageFingerprint(message) === messageFingerprint(item)))) {
          mark.pending.phase = 'superseded';
          mark.pending.readback = messages.filter(item => incoming.some(before => before.id === item.id)).map(item => ({ id: item.id, sender: item.sender, kind: item.kind, text: item.text }));
          throw new Error('待回复消息在生成期间被撤回、改动或方向不明，未发送。');
        }
        const compared = compareMessageWatermark(expectedWatermark, messages, current);
        if (!compared.matches && compared.diagnostic.unknownDirectionCount && !backlog) {
          mark.pending = { ...mark.pending, phase: 'snapshot-wait', generatedText: reply.text, ...(reply.stickerId ? { stickerId: reply.stickerId } : {}), expectedWatermark, usage: reply.usage, snapshotExpiresAt: Date.now() + 5 * 60_000 };
          mark.reason = '回复已生成，等待核实新出现的未知消息；暂不发送或重复生成。'; this.persist();
          return { confirmed: false, deliveryUncertain: false, superseded: true, waitingForSnapshot: true };
        }
        if (!compared.matches) {
          if (!backlog) this.queueSuperseded(contact, mark, mark.pending?.incoming || [], messages); this.persist();
          return { confirmed: false, deliveryUncertain: false, superseded: true };
        }
        const checkAuthorization=phase=>{signal.throwIfAborted();this.assertOwned();const policy=validatePolicy(load(this.policyFile,this.policy));if(!readFriendInteractionsEnabled(this.stateDir))throw revokeError(this.stateDir,phase);if(!policy.enabled||!matchesAuthorizedContact(contact,policy.allowlist.find(item=>item.id===contact.id)))throw new Error('回复许可或会话绑定已撤回，未继续发送。');if(imageActive&&phase==='before-click'&&this.outputAssets?.read(reply.stickerId)?.sha256!==imageAsset?.sha256)throw new Error('表情公开许可或内容已变化。');return true;};
        const authorize=({recipientId,phase}={})=>{if(recipientId!==contact.id||!['prepare','monitor','before-click'].includes(phase))throw new Error('回复发送核对的会话或阶段无效。');return checkAuthorization(phase);};
        authorize.beginDispatch=()=>{const release=acquireFriendInteractionDispatch(this.stateDir);try{checkAuthorization();if(backlog)this.reserveBacklogDispatch(mark);}catch(error){release();throw error;}return release;};
        checkAuthorization();entered = true; mark.status = 'inflight'; mark.pending = { ...mark.pending,phase:'sending',text:reply.text,recoveryEvidence:mark.pending.recoveryEvidence?{...mark.pending.recoveryEvidence,beforeDispatch:false}:null,at:new Date().toISOString() }; this.persist();
        const args = { allowed: true, signal, expectedContact: contact, expectedMessageIds: latest.map(item => item.id), expectedMessageContent: expectedContent, expectedMessageEvidence: { chronology: expectedWatermark.chronology, latestEndVerified: expectedWatermark.latestEndVerified, ...(expectedWatermark.unknownPrefix ? { unknownPrefix: expectedWatermark.unknownPrefix } : {}) }, authorize, weak: ['manual', 'existing-conversation', 'existing-group'].includes(contact.authorizationKind), backgroundOnly: true };
        if (!backlog && /^sticker:[a-f0-9]{64}$/.test(reply.stickerId || '') && this.outputAssets && typeof this.browser.sendImageMessage === 'function') {
          try { imageAsset = this.outputAssets.read(reply.stickerId); } catch { this.log('reply.sticker_unavailable', { recipientId: contact.id }); }
          if (imageAsset) {
            imageActive = true;
            const image = await this.browser.sendImageMessage(contact.id, imageAsset, args);
            imageActive = false;
            if (image?.confirmed === true) { imageDelivered = true; return image; }
            if (this.browser.canFallbackFromImage?.(image, contact.id) !== true) return image;
            this.log('reply.sticker_zero_input_fallback', { recipientId: contact.id, failureCode: image.failureCode });
          }
        }
        checkAuthorization();
        return this.browser.sendMessage(contact.id, reply.text, args);
      });
    } catch (error) {
      if (!entered && !backlog && !signal.aborted && ['CHAT_SNAPSHOT_CHANGED', 'CHAT_FOREGROUND', 'CHAT_PAGE_NOT_OPEN', 'BROWSER_NOT_RUNNING'].includes(error.code)) {
        // 发送前回读失败时，保留原回复。重读通过后才允许进入发送流程。
        mark.status = 'ready';
        mark.pending = { ...mark.pending, phase: 'snapshot-wait', generatedText: reply.text, expectedWatermark,
          usage: reply.usage, snapshotExpiresAt: mark.pending.snapshotExpiresAt ?? Date.now() + 5 * 60_000 };
        mark.reason = '回复已生成，等待重新核对会话。';
        if (['CHAT_PAGE_NOT_OPEN', 'BROWSER_NOT_RUNNING'].includes(error.code)) this.browserWaitError = error;
        this.persist();
        this.log('reply.waiting_for_snapshot', { recipientId: contact.id, stage: 'before-send', code: error.code });
        return { confirmed: false, deliveryUncertain: false, waitingForSnapshot: true };
      }
      if (!entered && error.beforeDelivery && error.code === 'OUTBOUND_BUSY') {
        mark.status = 'ready'; mark.pending = { ...mark.pending, phase: 'outbound-wait', generatedText: reply.text, ...(reply.stickerId?{stickerId:reply.stickerId}:{}), expectedContent, expectedWatermark, usage: reply.usage, at: new Date().toISOString() }; this.persist(); this.log('reply.waiting_for_sender', { recipientId: contact.id }); return {confirmed:false,deliveryUncertain:false,waiting:true};
      }
      if (!entered) throw error;
      if(error.code==='CHAT_MAINTENANCE_REVOKED'&&error.safeBeforeDispatch&&mark.pending?.recoveryEvidence){mark.pending.recoveryEvidence.beforeDispatch=true;mark.pending.phase='stopped-before-send';allowMaintenanceRecovery(mark.pending);mark.status='ready';mark.reason='维护前未开始发送，待核对消息恢复。';this.persist();return;}
      mark.status = 'delivery-uncertain'; mark.reason = '发送中断或失败，需人工核对；不会自动重发。'; this.persist(); this.log('delivery.uncertain', { recipientId: contact.id, message: error.message }); return {confirmed:false,deliveryUncertain:true};
    }
    if (delivery?.superseded) {
      if (delivery.waitingForSnapshot) this.log('reply.waiting_for_snapshot', { recipientId: contact.id, stage: 'before-send' });
      else this.log('reply.superseded', { recipientId: contact.id });
      return delivery;
    }
    if (delivery?.confirmed !== true || typeof delivery.messageId !== 'string' || !delivery.messageId.trim()) {
      const notSent = delivery?.confirmed === false && delivery.deliveryUncertain === false;
      mark.status = notSent ? 'paused' : 'delivery-uncertain';
      mark.reason = notSent
        ? delivery.failureCode === 'CHAT_USER_DRAFT_PRESENT' ? '输入框留有草稿，已保留草稿并暂停发送。' : '发送前检查未通过，未点击发送。请核对会话与输入框状态。'
        : '未取得发送确认，需人工核对；不会自动重发。';
      if (notSent) {mark.pending.phase = 'not-sent';if(mark.pending.recoveryEvidence)mark.pending.recoveryEvidence.beforeDispatch=true;}
      this.persist(); this.log(notSent ? 'reply.not_sent' : 'delivery.uncertain', { recipientId: contact.id, failureCode: delivery?.failureCode || null, failureStage: delivery?.failureStage || null }); return delivery;
    }
    mark.status = 'ready'; mark.reason = ''; mark.context.push(imageDelivered ? { id: delivery.messageId, sender: 'outgoing', text: '', kind: 'image', media: { type: 'image', label: imageAsset.remark, understandingScope: 'confirmed-outgoing-public-sticker' } } : { id: delivery.messageId, sender: 'outgoing', text: reply.text }); mark.context = mark.context.slice(-12);
    mark.seen.push(delivery.messageId); delete mark.pending; this.persist();
    this.log('reply.sent', { recipientId: contact.id, text: imageDelivered ? '' : reply.text, ...(imageDelivered?{mediaType:'image'}:{}), messageId: delivery.messageId, usage: reply.usage, timing: { ...(Number.isFinite(modelMs) ? { modelMs } : {}), deliveryMs: Math.round(performance.now() - deliveryStarted) } }); return delivery;
  }
  async pollPlan(signal) {
    const contacts = this.policy.allowlist, now = Date.now();
    const urgent = new Set(this.incomingPriority);
    const due = new Set(contacts.filter(({id}) => this.autoDue(this.watermarks.contacts[id])).map(c => c.id));
    for (const [id, retry] of this.readRetries) if (retry.at <= now) urgent.add(id);
    const scanDue = now - this.lastFullScanAt >= this.fullScanIntervalMs;
    // 监听正常且许可行齐全时仍每两秒核对变化，减少空闲时切换会话。
    const recentlyCovered = this.coveredAt > 0 && now - this.coveredAt <= this.pollIntervalMs * 3;
    let all = !this.lastFullScanAt || typeof this.browser.unreadCounts !== 'function'
      || (scanDue && (!recentlyCovered || now - this.lastFullScanAt >= 3 * this.fullScanIntervalMs));
    if (all) {
      this.lastFullScanAt = now;
      this.lastHintProbeAt = now;
      this.unreadProbeUnavailable = false;
    } else if (scanDue || !this.incomingPriority.size || now - (this.lastHintProbeAt ?? this.lastFullScanAt) >= 6000) {
      let hints;
      try {
        this.lastHintProbeAt = now;
        hints = await this.browser.unreadCounts(contacts.map(c => c.id), { signal });
      } catch (error) {
        signal.throwIfAborted();
        if (['BROWSER_NOT_RUNNING','CHAT_PAGE_NOT_OPEN'].includes(error.code)) this.browserWaitError = error;
      }
      if (hints?.available === true && hints.counts && typeof hints.counts === 'object') {
        this.unreadProbeUnavailable = false;
        this.browserWaitError = null;
        if (this.notificationRetryAt && Date.now() >= this.notificationRetryAt) this.subscribeNotifications();
        for (const [id, count] of Object.entries(hints.counts)) if (Number(count) > 0) urgent.add(id);
        if (hints.activeChanged) urgent.add(hints.activeChanged);
        this.coveredAt = hints.observingAll === true ? now : 0;
        if (scanDue && !this.coveredAt) { all = true; this.lastFullScanAt = now; }
      } else if (!this.unreadProbeUnavailable) {
        this.lastFullScanAt = now;
        this.unreadProbeUnavailable = true;
        all = true;
      }
    }
    for (const id of this.incomingPriority) urgent.add(id);
    return contacts.filter(c => all || urgent.has(c.id) || due.has(c.id))
      .sort((a, b) => Number(urgent.has(b.id)) - Number(urgent.has(a.id)));
  }
  scheduleReadRetry(id, mark, transient) {
    const phase = mark.pending?.phase;
    const waiting = ['outbound-wait','snapshot-wait','direction-wait'].includes(phase)
      || phase === 'superseded' && this.supersededQualifications.has(id);
    const attempt = (this.readRetries.get(id)?.attempt ?? 0) + 1;
    if (!this.running || mark.status !== 'ready' || !waiting && (!transient || attempt > 3)) {
      this.readRetries.delete(id);
      return;
    }
    const delay = attempt === 1 ? 0 : Math.min(16_000, 2_000 * 2 ** Math.min(3, attempt - 2));
    this.readRetries.set(id, { attempt, at: Date.now() + delay });
  }
  async poll() {
    if (!this.running) return;
    if (!readFriendInteractionsEnabled(this.stateDir)) {
      const maintenance = maintenanceActive(this.stateDir);
      this.stop({preservePending:maintenance, reason:maintenance?'settings-update':'master-off'});
      return;
    }
    if (this.busy) { this.requestPoll(); return; }
    this.assertOwned();
    this.busy = true;
    const signal = this.abort.signal;
    const pending = new Map(), active = new Map();
    let failure, planNeeded = true;
    try {
      while (this.running && !signal.aborted) {
        if (failure) throw failure;
        if (planNeeded || this.pollRequested) {
          planNeeded = false;
          const until = Math.max(0, ...[...this.incomingPriority].filter(id => !active.has(id)).map(id => this.burstUntil.get(id) ?? 0));
          if (until > Date.now()) {
            await waitForBurst(until - Date.now(), undefined, {signal}).catch(error => { if (!signal.aborted) throw error; });
            if (signal.aborted) break;
          }
          this.pollRequested = false;
          for (const contact of await this.pollPlan(signal)) {
            if (!active.has(contact.id)) pending.set(contact.id, contact);
          }
        }
        // 同一会话始终串行。浏览器操作和发送分别沿用原有的页面队列与发送锁。
        while (pending.size && active.size < 3 && !signal.aborted) {
          const id = [...pending.keys()].find(key => this.incomingPriority.has(key)) ?? pending.keys().next().value;
          const contact = pending.get(id);
          pending.delete(id);
          const task = this.pollContact(contact, signal).catch(error => { failure ??= error; }).finally(() => {
            active.delete(id);
            if (this.incomingPriority.has(id)) this.pollRequested = true;
            this.wakePoll?.();
          });
          active.set(id, task);
        }
        if (!active.size || failure) break;
        if (!this.pollRequested) await new Promise(resolve => { this.wakePoll = resolve; });
        this.wakePoll = null;
      }
      if (failure) throw failure;
    } finally {
      this.wakePoll = null;
      await Promise.allSettled(active.values());
      this.busy = false;
      if (!this.running) this.release();
      else {
        if (this.pollRequested) this.requestPoll();
        this.startGroupVideos();
      }
    }
  }
  async pollContact(contact, signal) {
    this.burstUntil.delete(contact.id);
    let transient = false;
    this.incomingPriority.delete(contact.id);
    signal.throwIfAborted(); this.assertOwned(); const mark = this.watermarks.contacts[contact.id];
    if(!mark)return;
    if(['inflight','delivery-uncertain'].includes(mark.status)&&mark.pending){archivePending(mark,mark.pending,'发送不明保留原审计，自动读回，不重复发送。');delete mark.pending;mark.status='ready';this.persist();}
    if(mark.status==='paused'){
      if(mark.identityReviewRequired&&Date.now()<(Date.parse(mark.autoBacklog?.nextRetryAt)||0))return;
      if(mark.pending?.phase==='sending'||mark.pending?.recoveryEvidence?.beforeDispatch===false)return;
      if(mark.pending&&!mark.identityReviewRequired){archivePending(mark,mark.pending,'先前未完成的待答进入自动整理，继续接收可靠新消息。');delete mark.pending;}
      mark.status='ready';mark.reason='';this.persist();
    }
    if(mark.status!=='ready')return;
    try {
      const snapshot = await this.browser.readConversation(contact.id, { allowed: true, signal, weak: ['manual', 'existing-conversation', 'existing-group'].includes(contact.authorizationKind), backgroundOnly: true }); signal.throwIfAborted();
      this.browserWaitError = null;
      const messages = messagesOf(snapshot);
      const verified = verifiedAuthorizedContact(contact, snapshot.contact);
      assertConversationSnapshot(verified, snapshot);
      contact = this.refreshAuthorizedContact(contact, verified);
      if (mark.baselinePending) {
        this.watermarks.contacts[contact.id] = this.conversationBaseline(contact, mark, snapshot, messages);
        this.persist();
        return;
      }
      delete mark.identityReviewRequired;delete mark.accountActionRequired;
      this.rememberReplyQualifications(contact, messages);let restored=[],restoreEvidence;
      this.qualifyNativeBacklog(contact, mark, snapshot, messages);
      if(mark.recoveryQueue){restoreEvidence=mark.recoveryQueue.recoveryEvidence;restored=recoverableIncoming(mark.recoveryQueue,contact,messages,load(this.stopFile,null))||[];if(!restored.length)archivePending(mark,mark.recoveryQueue,'维护恢复前消息、会话或停止许可已经变化，未补发旧待答。');delete mark.recoveryQueue;this.persist();}
      if (hasStableConversationIdentity(contact) && mark.pending && mark.pending.phase !== 'handled-by-user' && (!matchesAuthorizedContact(mark.pending.recoveryEvidence?.contact, contact) || !matchesAuthorizedContact(contact, mark.pending.recoveryEvidence?.contact))) {
        archivePending(mark, mark.pending, '待答记录的旧身份凭据无法与当前稳定身份双向核对，仅留人工待答。'); delete mark.pending; this.persist();
      }
      if (mark.pending?.phase === 'direction-wait') {
        if (!compareMessageWatermark(messageWatermark(messages, snapshot), messages, snapshot).matches) { mark.lastCheckedAt = new Date().toISOString(); this.persist(); return; }
        mark.pending.phase = 'superseded';
      }
      if (mark.pending?.phase === 'snapshot-wait') {
        if (Date.now() > mark.pending.snapshotExpiresAt) {
          archivePending(mark, mark.pending, '快照核对等待已过期，保留原记录，不发送过期回复。'); delete mark.pending; this.persist(); return;
        }
        const compared = compareMessageWatermark(mark.pending.expectedWatermark, messages, snapshot);
        if (compared.matches) { await this.deliverReply(contact, mark, { text: mark.pending.generatedText, usage: mark.pending.usage, stickerId: mark.pending.stickerId }, messages, signal, snapshot); return; }
        if (compared.diagnostic.unknownDirectionCount) { mark.lastCheckedAt = new Date().toISOString(); this.persist(); return; }
        this.queueSuperseded(contact, mark, mark.pending.incoming || [], messages); this.persist();
      }
      if (mark.pending?.phase === 'outbound-wait') {
        const latest = messagesOf(snapshot);
        if (compareMessageWatermark(mark.pending.expectedWatermark ?? { content: mark.pending.expectedContent, chronology: 'unknown', latestEndVerified: false }, latest, snapshot).matches) {
          await this.deliverReply(contact, mark, { text: mark.pending.generatedText, usage: mark.pending.usage, stickerId: mark.pending.stickerId }, latest, signal, snapshot); return;
        }
        this.queueSuperseded(contact, mark, mark.pending?.incoming || [], messages); this.persist();
      }
      const seen = new Set(mark.seen);
      const retry = this.takeSuperseded(contact, messages), retried = retry.incoming; delete mark.retry;
      const qualified = this.qualifiedEvidence(contact, messages), qualifiedIds = new Set([...qualified.map(item => item.message.id), ...retry.qualifiedIncoming.map(item => item.message.id)]);
      restoreEvidence = { ...restoreEvidence, qualifiedIncoming: [...(restoreEvidence?.qualifiedIncoming || []), ...qualified, ...retry.qualifiedIncoming] };
      const discovered = messages.filter((item) => !seen.has(item.id));
      const oldHistory = discovered.filter((item) => ['baseline', 'known-old-window', 'old-history'].includes(item.arrivalClassification) && !qualifiedIds.has(item.id));
      const restoredIds=new Set(restored.map(item=>item.id));const fresh=[...new Map([...restored,...retried,...discovered.filter(item=>!oldHistory.includes(item)&&!restoredIds.has(item.id))].map(item=>[item.id,item])).values()];
      if (fresh.some((item) => item.sender === 'unknown')) { mark.pending = { phase: 'unclassified', incoming: fresh.map((item) => ({ id: item.id, sender: item.sender, text: item.text || '' })), at: new Date().toISOString() }; throw new Error('新消息方向未确认，联系人已暂停，消息未计入已处理水位。'); }
      mark.seen = [...seen, ...discovered.map((item) => item.id)].slice(-2000); mark.lastCheckedAt = new Date().toISOString(); this.persist();
      if (oldHistory.length) this.log('message.old_history_skipped', { recipientId: contact.id, messageIds: oldHistory.map((item) => item.id), message: '已知旧窗口或加载的历史行只更新水位，不回复。' });
      if (!fresh.length) {await this.processAutoBacklog(contact,mark,snapshot,messages,signal);return;}
      const supported=isReplyableMessage;
      const unsupported = fresh.filter((item) => item.sender === 'incoming' && !supported(item));
      if (unsupported.length) this.log('message.unsupported', { recipientId: contact.id, messageIds: unsupported.map((item) => item.id), message: '没有可靠消息采集证据的附件、撤回或未知消息已跳过。' });
      const needsManual=unsupported.filter(item=>item.nonReplyableNotice!==true&&!['recalled','withdrawn','system','system-notice'].includes(item.kind)&&!['recalled','withdrawn','system','system-notice'].includes(item.type)&&(contact.isGroup!==true||groupMessageAddressesFish(item,this.policy.groupMentionNames)));
      if(needsManual.length){archivePending(mark,{phase:'unsupported-media',incoming:needsManual.map(item=>({id:item.id,kind:item.kind||null,type:item.type||null,mediaType:item.media?.type||null,unsupported:true}))},'新消息包含尚未可靠采集的附件，未编造内容或假装已理解，请人工查看。');this.persist();}
      mark.context = [...mark.context, ...fresh.filter((item) => ['incoming', 'outgoing'].includes(item.sender) && !unsupported.includes(item) && supported(item) && !mark.context.some(previous => previous.id === item.id))].slice(-12); this.persist();
      const addressed = fresh.filter((item) => item.sender === 'incoming' && !unsupported.includes(item) && (contact.isGroup !== true || groupMessageAddressesFish(item, this.policy.groupMentionNames)));
      if (this.groupVideos && contact.isGroup === true) { try { const added=this.groupVideos.enqueue(contact,fresh.filter(item=>!unsupported.includes(item)));if(added)this.log('group_video.queued',{recipientId:contact.id,count:added}); } catch { this.log('group_video.queue_unavailable',{recipientId:contact.id,code:'GROUP_VIDEO_JOURNAL_UNAVAILABLE'}); } }
      if (!addressed.length) { if (fresh.some((item) => item.sender === 'outgoing') && mark.pending?.phase === 'superseded') { mark.pending.phase = 'handled-by-user'; this.persist(); this.log('reply.handled_by_user', { recipientId: contact.id }); } await this.processAutoBacklog(contact,mark,snapshot,messages,signal);return; }
      this.groupVideos?.interrupt();
      const canReply = item => item.eligibleForReply === true || restoredIds.has(item.id) || qualifiedIds.has(item.id);
      const incoming = addressed.filter(canReply);
      if (incoming.length !== addressed.length) {
        const unqualified = { phase: 'unqualified', at: new Date().toISOString(), incoming: addressed.filter(item => !canReply(item))
          .map(item => ({ id: item.id, text: item.text, fingerprint: messageFingerprint(item) })) };
        const arrival = qualifyNativeUnanswered(unqualified, mark, messages, snapshot, contact, load(this.stopFile, null));
        if (arrival) { unqualified.recoveryEvidence = arrival; mark.autoBacklog = null; }
        if (!incoming.length) {
          mark.pending = unqualified;
          throw new Error('新消息尚未取得可靠的新到达资格，联系人已暂停。');
        }
        archivePending(mark, unqualified, '本轮有来信尚未取得可靠的新到达资格。');
        this.persist();
      }
      const lastIncoming = messages.findLastIndex((item) => incoming.some((freshItem) => freshItem.id === item.id));
      if (messages.slice(lastIncoming + 1).some((item) => item.sender === 'outgoing')) { this.log('message.handled_by_user', { recipientId: contact.id, messageIds: incoming.map((item) => item.id) }); mark.pending = { phase: 'handled-by-user', incoming: incoming.map((item) => ({ id: item.id, text: item.text })), at: new Date().toISOString() }; this.persist(); return; }
      const date = dayKey();
      const evidence=recoveryEvidence(contact,incoming,messages,restoreEvidence,load(this.stopFile,null));const pendingIncoming=structuredClone(incoming);
      if (!compareMessageWatermark(messageWatermark(messages, snapshot), messages, snapshot).matches) {
        mark.pending = { phase: 'model', incoming: pendingIncoming, recoveryEvidence: evidence, at: new Date().toISOString() };
        this.queueSuperseded(contact, mark, incoming, messages); mark.pending.phase = 'direction-wait';
        mark.reason = '会话含尚未核实的消息方向，等待重新读取后再生成。'; this.persist();
        this.log('reply.waiting_for_snapshot', { recipientId: contact.id, stage: 'before-model' }); return;
      }
      const generationKey = createHash('sha256').update(JSON.stringify(incoming.map(item => [item.id, messageFingerprint(item)]))).digest('hex');
      const generation = mark.replyGeneration?.key === generationKey ? mark.replyGeneration : { key: generationKey, attempts: 0 };
      if (generation.attempts >= 3) { mark.reason = '同一批待答已连续生成三次，等待新消息或可靠回读，不再重复请求模型。'; this.persist(); this.log('reply.generation_deferred', { recipientId: contact.id }); return; }
      mark.replyGeneration = generation;
      const { replyContext, mediaMessages, replyToIds } = this.replyBatch(contact, incoming, mark.context, messages, fresh);
      if(mediaMessages.length) {mark.pending={phase:'observing',incoming:pendingIncoming,recoveryEvidence:evidence,at:new Date().toISOString()};this.persist();}
      const mediaObservations = await this.collectReplyMedia(contact, mediaMessages, signal);
      generation.attempts++; this.watermarks.days[date] = (this.watermarks.days[date] ?? 0) + 1;
      mark.pending = { phase: 'model', incoming:pendingIncoming,recoveryEvidence:evidence, at: new Date().toISOString() }; this.persist();
      this.log('message.received', { recipientId: contact.id, messages: incoming.map((item) => ({ id: item.id, text: item.text })) });
      const outputCatalog = this.outputAssets?.catalog() ?? [];
      const modelStarted = performance.now();
      const interrupt = new AbortController(), generationSignal = AbortSignal.any([signal, interrupt.signal]);
      // 同一批原文最多因通知中断一次。新快照仍要核对来源和消息顺序。
      if (generation.attempts === 1 && evidence) this.activeGenerations.set(contact.id, interrupt);
      let reply;
      try {
        reply = await this.agent.reply({ messages: replyContext, replyToIds, mediaObservations, outputCatalog, conversation: { displayName: contact.name, isGroup: contact.isGroup }, memoryScopeToken: bindMemoryContact(contact), signal: generationSignal });
        generationSignal.throwIfAborted();
      } catch (error) {
        const interrupted = interrupt.signal.aborted;
        if (signal.aborted || !interrupted && !['CHAT_MODEL_TIMEOUT', 'CHAT_MODEL_TEMPORARY'].includes(error.code) || generation.attempts !== 1 || !evidence) throw error;
        const retryCode = interrupted ? interrupt.signal.reason.code : error.code;
        const reason = interrupted ? interrupt.signal.reason.message : '模型暂未响应，重新核对收到的消息后再试。';
        this.queueSuperseded(contact, mark, incoming, messages, reason);
        this.persist();
        this.log('reply.model_retry', { recipientId: contact.id, code: retryCode, modelMs: Math.round(performance.now() - modelStarted) });
        this.incomingPriority.add(contact.id);
        this.requestPoll();
        return;
      } finally { this.activeGenerations.delete(contact.id); }
      if (reply.visualsUnavailable) this.log('message.visual_model_unavailable', { recipientId: contact.id });
      if(!reply.visualsUnavailable&&this.groupVideos&&contact.isGroup===true)for(const item of mediaMessages){const observed=mediaObservations.find(value=>value.messageId===item.id);if(observed)try{this.groupVideos.adoptReplyObservation(contact,item,observed,reply.text);}catch{this.log('group_video.note_unavailable',{recipientId:contact.id,code:'GROUP_VIDEO_JOURNAL_UNAVAILABLE'});}}
      mark.pending.generatedText = reply.text;
      mark.pending.modelMs = Math.round(performance.now() - modelStarted);
      if(reply.stickerId)mark.pending.stickerId=reply.stickerId;
      this.persist();
      await this.deliverReply(contact, mark, reply, messages, signal, snapshot);
    } catch (error) {
      if (error.code === 'CHAT_SNAPSHOT_CHANGED' && mark.status === 'ready') {
        transient = true;
        mark.status = 'ready'; mark.reason = '消息列表正在更新，等待下一次可靠快照。'; this.persist();
        this.log('message.snapshot_changed', { recipientId: contact.id, message: mark.reason });
        return;
      }
      if (['CHAT_PAGE_NOT_OPEN', 'CHAT_FOREGROUND', 'BROWSER_NOT_RUNNING'].includes(error.code)) transient = true;
      if (error.code === 'CHAT_PAGE_NOT_OPEN') {
        this.browserWaitError = error;
        mark.status = 'ready'; mark.reason = '消息页未打开；打开抖音消息页后继续检查。'; this.persist();
        this.log('message.page_closed', { recipientId: contact.id, message: '消息页未打开，未切换页面，等待本人打开消息页。' });
        return;
      }
      if (error.code === 'CHAT_FOREGROUND') {
        mark.status = 'ready'; mark.reason = '专用浏览器在前台；切到后台或最小化后继续检查。'; this.persist();
        this.log('message.foreground', { recipientId: contact.id, message: '专用浏览器在前台，未切换私信页。' });
        return;
      }
      if (error.code === 'BROWSER_NOT_RUNNING') {
        this.browserWaitError = error;
        mark.status = 'ready'; mark.reason = '专用浏览器未运行；打开抖音后继续检查。'; this.persist();
        this.log('message.browser_closed', { recipientId: contact.id, message: '专用浏览器未运行，未自动打开。' });
        return;
      }
      if (mark.status === 'inflight') { mark.status = 'delivery-uncertain'; mark.reason = '发送被中断，需要人工核对。'; }
      else if(signal.aborted||error.code==='CHAT_MAINTENANCE_REVOKED'){mark.status='ready';mark.reason='';if(mark.pending){mark.pending.phase='stopped-before-send';mark.pending.restartAllowed=(this.stopContext?.preservePending===true||error.code==='CHAT_MAINTENANCE_REVOKED')&&mark.pending.recoveryEvidence?.beforeDispatch===true;if(mark.pending.restartAllowed)allowMaintenanceRecovery(mark.pending);mark.reason=mark.pending.restartAllowed?'维护前未开始发送，待核对消息恢复。':'停止前的未答消息已保留，默认不补发。';}}
      else { mark.status='paused';mark.reason=redact(error.message,[this.config?.apiKey]);mark.accountActionRequired=error.needsUserAction===true; if(error.code==='CHAT_CONVERSATION_IDENTITY_MISMATCH')mark.identityReviewRequired=true;this.backlogPause(mark,'waiting-contact-recheck'); }
      this.persist(); if (!signal.aborted) this.log('contact.paused', { recipientId: contact.id, message: mark.reason });
    } finally {
      this.scheduleReadRetry(contact.id, mark, transient);
    }
  }
  async close() { this.stopPolling(); if (this.runId) this.stop(); while (this.busy || this.starting || this.groupVideos?.running) await new Promise((resolve) => setTimeout(resolve, 20));await this.groupVideoDrain?.catch(()=>{}); await Promise.allSettled([this.notificationsTask, this.notificationCleanup]); await this.browser.close?.(); if(this.inspectorPromise) await this.inspectorPromise.then(inspector=>inspector.close()).catch(()=>{}); }
}
