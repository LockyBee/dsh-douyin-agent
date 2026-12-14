import fs from 'node:fs';
import {atomicJsonWrite} from './atomic-file.mjs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiAgent, redact, watchDecisionMessages, playbackWatchDecision } from './api-agent.mjs?v=13';
import { resolveRuntimePaths } from './runtime-paths.mjs';
import { AutonomousShare, isSharePreflightNotSent } from './autonomous-share.mjs?v=9';
import { AutonomousComments } from './autonomous-comments.mjs?v=9';
import { PublicCommentAgent } from './public-comment-agent.mjs?v=9';
import { DailyReport } from './daily-report.mjs?v=9';

import { WatchOptions } from './watch-options.mjs';
import { UsageLedger } from './usage-ledger.mjs';
import { BEHAVIOR_THRESHOLDS } from './persona-memory.mjs';
import { isLiveRoom, readyImagePost } from './video-limits.mjs';
import { isRecommendationAddress } from './browser-pages.mjs';

export const WATCH_LIMITS = Object.freeze({ sampleSeconds: 3 });
const alive = pid => { if (!Number.isSafeInteger(pid) || pid < 1) return false; try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const exited = pid => { if (!Number.isSafeInteger(pid) || pid < 1) return false; try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
const read = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return fallback; throw new Error('自主观看状态文件损坏，未重置预算或运行锁。'); } };
const write = atomicJsonWrite;
const day = now => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
const failure = (message, watchStatus = 'failed', code) => Object.assign(new Error(message), { watchStatus, code });
const stopActions = new Map([
  ['WATCH_LOGIN_REQUIRED', 'verify'],
  ['WATCH_VERIFICATION_REQUIRED', 'verify'],
  ['WATCH_CHAT_BLOCKING', 'browser'],
  ['WATCH_PAGE_UNAVAILABLE', 'browser'],
  ['WATCH_PLAYBACK_PAUSED', 'resume'],
  ['WATCH_WORK_UNAVAILABLE', 'resume'],
  ['WATCH_SWITCH_UNCONFIRMED', 'resume'],
  ['BROWSER_HOST_IDENTITY_UNVERIFIED', 'resume'],
  ['WATCH_COMMENT_UNCERTAIN', 'review-comments'],
]);
const previousStopActions = new Map([
  ['观看页需要抖音安全验证。', 'verify'],
  ['观看页需要登录抖音。', 'verify'],
  ['私信面板挡住了观看页。', 'browser'],
  ['未确认切换到另一条就绪作品，已停止自主观看。', 'resume'],
  ['评论发布结果未确认，请在抖音核对，已停止自主观看。', 'review-comments'],
  ['没有确认公开评论发布成功。', 'review-comments'],
]);
const previousStayErrors = new Set([
  '停留前作品或播放状态已变化，已停止自主观看，没有学习本次停留。',
  '停留期间作品或播放状态已变化，已停止自主观看，没有学习本次停留。',
]);
function watchRecovery({ status, lastError, lastErrorCode }) {
  if (!lastError || !['failed', 'needs_user'].includes(status)) return null;
  if (lastError.startsWith('专用浏览器宿主启动时间暂时无法核实')) return { action: 'resume', message: '暂时连不上专用浏览器，稍后可点「继续观看」。' };
  if (previousStayErrors.has(lastError)) return { action: 'resume', message: '播放状态发生变化，观看已暂停。' };
  return { action: stopActions.get(lastErrorCode) || previousStopActions.get(lastError) || 'diagnostics', message: lastError };
}

function watchPageBlocker(state, allowLoading = false) {
  if (state?.verificationRequired) return failure('观看页需要抖音安全验证。', 'needs_user', 'WATCH_VERIFICATION_REQUIRED');
  if (state?.loginRequired) return failure('观看页需要登录抖音。', 'needs_user', 'WATCH_LOGIN_REQUIRED');
  if (state?.privateChatVisible) return failure('私信面板挡住了观看页。', 'needs_user', 'WATCH_CHAT_BLOCKING');
  if (state?.blocked || state?.unsupportedPage && !allowLoading) return failure('当前页面无法继续自主观看。', 'needs_user', 'WATCH_PAGE_UNAVAILABLE');
  return null;
}

export function readShareProgress(value) {
  const keys=['total','currentIndex','completed','confirmed','notSent','skipped'];
  if(!value||!keys.every(key=>Number.isSafeInteger(value[key])&&value[key]>=0)||value.total<1||value.currentIndex>value.total||value.completed>value.currentIndex||value.confirmed+value.notSent+value.skipped>value.completed||!['sharing','completed','paused'].includes(value.status))return null;
  return Object.fromEntries([...keys.map(key=>[key,value[key]]),['status',value.status]]);
}
const isLivePreview = state => state?.pageKind === 'live-preview' && state.livePreview?.recognized === true && state.livePreview.scope === 'recommend-feed' && (['active-feed-live-link','active-feed-live-room'].includes(state.livePreview.source)&&/^\d{4,30}$/.test(state.livePreview.roomId || '')||state.livePreview.source==='active-feed-live-status'&&state.livePreview.roomId===null&&/^[a-f0-9]{16}$/.test(state.livePreview.previewKey||''));
const readyVideo = state => !isLivePreview(state) && /^\d{10,30}$/.test(state?.video?.id || '') && state.video.readyState >= 2;
const readyWork = state => readyVideo(state)||readyImagePost(state);
const currentWorkId = state => readyImagePost(state)?state.imagePost.id:state?.video?.id;
function playingWork(state) {
  if (readyImagePost(state)) return `image:${state.imagePost.id}`;
  if (isLivePreview(state)) return `preview:${state.livePreview.roomId || state.livePreview.previewKey}`;
  if (isLiveRoom(state)) return `live:${state.liveRoom.roomId}`;
  if (readyVideo(state) && state.video.paused === false && state.video.ended !== true && !state.videoSelection?.identityConflict) return `video:${state.video.id}`;
  return null;
}

function switchFailureDiagnostic({ name, output, error, source, runId, now, startedAt, expectedVideoId, stage }) {
  const hash = value => typeof value === 'string' && value.length > 0 && value.length <= 128 ? createHash('sha256').update(value).digest('hex') : null;
  const idHash = value => typeof value === 'string' && /^\d{1,64}$/.test(value) ? hash(value) : null;
  const number = (value, min = 0, max = 1_000_000_000) => Number.isFinite(value) && value >= min && value <= max ? value : null;
  const geometry = value => value && typeof value === 'object' ? Object.fromEntries(['x','y','width','height'].map(key => [key,number(value[key],key === 'x' || key === 'y' ? -1_000_000 : 0,1_000_000)])) : null;
  const video = value => value && typeof value === 'object' ? { idHash:idHash(value.id),readyState:Number.isInteger(value.readyState) ? number(value.readyState,0,4) : null,paused:typeof value.paused === 'boolean' ? value.paused : null,time:number(value.time),duration:number(value.duration),viewport:geometry(value.viewport) } : null;
  const code = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value) ? value : null;
  const state = output?.state || output || {},selection = state.videoSelection;
  return { version:1,kind:'video-switch-failure',at:new Date(now).toISOString(),source:['api','dsh'].includes(source)?source:null,runIdHash:hash(runId),tool:name,stage:stage==='autonomous-verification'?stage:error?'controller-exception':'controller-result',elapsedMs:number(now-startedAt,0,600_000),expectedVideoIdHash:idHash(expectedVideoId),changed:typeof output?.changed === 'boolean'?output.changed:null,reasonCode:code(output?.reasonCode)||code(error?.code),switchConfirm:['stable','id-seen'].includes(output?.switchConfirm)?output.switchConfirm:null,staleObservation:output?.staleObservation===true,before:video(output?.before),after:video(output?.after||state.video),selection:selection&&typeof selection==='object'?{candidateCount:Number.isSafeInteger(selection.candidateCount)?number(selection.candidateCount,0,512):null,ambiguous:selection.ambiguous===true,identityConflict:selection.identityConflict===true}:null,pageKind:['video','live-preview','search','unknown'].includes(state.pageKind)?state.pageKind:null,blocked:{loginRequired:state.loginRequired===true,verificationRequired:state.verificationRequired===true,privateChatVisible:state.privateChatVisible===true,unsupportedPage:state.unsupportedPage===true} };
}


function readSwitchDiagnostic(value) {
  if (!value || value.version !== 1 || value.kind !== 'video-switch-failure' || !['douyin_next','douyin_previous'].includes(value.tool)) return null;
  const number=(v,min=0,max=1_000_000_000)=>Number.isFinite(v)&&v>=min&&v<=max?v:null,hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)?v:null;
  const geometry=v=>v&&typeof v==='object'?Object.fromEntries(['x','y','width','height'].map(key=>[key,number(v[key],key==='x'||key==='y'?-1_000_000:0,1_000_000)])):null;
  const video=v=>v&&typeof v==='object'?{idHash:hash(v.idHash),readyState:Number.isInteger(v.readyState)?number(v.readyState,0,4):null,paused:typeof v.paused==='boolean'?v.paused:null,time:number(v.time),duration:number(v.duration),viewport:geometry(v.viewport)}:null;
  const at=typeof value.at==='string'&&value.at.length<=40&&Number.isFinite(Date.parse(value.at))?new Date(value.at).toISOString():null,selection=value.selection;
  return{version:1,kind:'video-switch-failure',at,source:['api','dsh'].includes(value.source)?value.source:null,runIdHash:hash(value.runIdHash),tool:value.tool,stage:['controller-result','controller-exception','autonomous-verification'].includes(value.stage)?value.stage:null,elapsedMs:number(value.elapsedMs,0,600_000),expectedVideoIdHash:hash(value.expectedVideoIdHash),changed:typeof value.changed==='boolean'?value.changed:null,reasonCode:typeof value.reasonCode==='string'&&/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value.reasonCode)?value.reasonCode:null,switchConfirm:['stable','id-seen'].includes(value.switchConfirm)?value.switchConfirm:null,staleObservation:value.staleObservation===true,before:video(value.before),after:video(value.after),selection:selection&&typeof selection==='object'?{candidateCount:Number.isSafeInteger(selection.candidateCount)?number(selection.candidateCount,0,512):null,ambiguous:selection.ambiguous===true,identityConflict:selection.identityConflict===true}:null,pageKind:['video','live-preview','search','unknown'].includes(value.pageKind)?value.pageKind:null,blocked:Object.fromEntries(['loginRequired','verificationRequired','privateChatVisible','unsupportedPage'].map(key=>[key,value.blocked?.[key]===true]))};
}
// API 与原生入口通过同一锁、有限视频轮次和持久预算协调，不在重启时恢复循环。
export class AutonomousWatch {
  constructor({ controller, config = {}, videoLimits, personaMemory, agent, shareService, commentService, reactionService, commentAgent, reportService, decisionProvider, stateDir = resolveRuntimePaths().stateDir, source = 'api', fetchImpl = fetch, now = Date.now, delayImpl = (ms, signal) => delay(ms, undefined, { signal }), onEvent = () => {} } = {}) {
    if (!controller?.execute || !videoLimits?.state || !personaMemory?.context || !['api', 'dsh'].includes(source)) throw new Error('自主观看缺少浏览器、时限或共同人格接口。');
    Object.assign(this, { controller, config, videoLimits, personaMemory, shareService, decisionProvider, stateDir, source, now, delayImpl, onEvent });
    this.optionsService = new WatchOptions({ stateDir });
    this.usageLedger = new UsageLedger({ stateDir, now });
    this.agent = agent || new ApiAgent({ controller, config, personaMemory, fetchImpl });
    Object.assign(this, { commentService, reactionService, reportService });
    this.agent.usageLedger = this.usageLedger; this.agent.source = source;
    this.commentAgent = commentAgent || new PublicCommentAgent({ config, fetchImpl });
    this.commentAgent.usageLedger = this.usageLedger; this.commentAgent.source = source;
    fs.mkdirSync(stateDir, { recursive: true });
    this.files = Object.fromEntries(['lock', 'guard', 'budget', 'state', 'stop'].map(name => [name, path.join(stateDir, `watch-${name === 'lock' ? 'loop.lock' : name === 'guard' ? 'control.guard' : name === 'stop' ? 'stop.request.json' : name + '.json'}`)]));
    this.files.manual = path.join(stateDir, 'watch-manual.lock');
    this.files.recovery = path.join(stateDir, 'watch-recovered-runs.json');
    this.running = false; this.completion = null; this.abort = null; this.runId = null; this.sessionId = null;
  }
  control(action) {
    let descriptor; const token = randomUUID();
    try { descriptor = fs.openSync(this.files.guard, 'wx', 0o600); } catch (error) { if (error.code === 'EEXIST') throw Object.assign(new Error('自主观看控制记录正被使用，请稍后重试。'), { status: 409, code: 'WATCH_CONTROL_BUSY' }); throw error; }
    try { fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token })); } finally { fs.closeSync(descriptor); }
    try { return action(); } finally { const current = read(this.files.guard, null); if (current?.token === token && current.pid === process.pid) fs.unlinkSync(this.files.guard); }
  }
  worker() {
    const worker = read(this.files.lock, null);
    if (!worker) return null;
    if (worker.version !== 1 || typeof worker.runId !== 'string' || typeof worker.sessionId !== 'string' || !['api', 'dsh'].includes(worker.source) || !Number.isSafeInteger(worker.pid)) throw new Error('自主观看锁格式无效，请核对原记录。');
    return { ...worker, alive: alive(worker.pid), owned: worker.runId === this.runId && worker.pid === process.pid };
  }
  recoverExitedWorkerUnderControl() {
    const worker=this.worker();
    if(!worker||worker.owned||!exited(worker.pid))return{recovered:false};
    const raw=fs.readFileSync(this.files.lock),original=JSON.parse(raw),state=read(this.files.state,{}),request=read(this.files.stop,null);
    if(original.runId!==worker.runId||original.sessionId!==worker.sessionId||original.pid!==worker.pid||original.source!==worker.source)throw Object.assign(new Error('观看锁在恢复前已改变，保留新锁。'),{code:'WATCH_WORKER_CHANGED'});
    const journal=read(this.files.recovery,{version:1,runs:[]});
    if(journal?.version!==1||!Array.isArray(journal.runs)||journal.runs.some(row=>!row||typeof row.id!=='string'))throw new Error('退出观看的恢复记录损坏，未删除运行锁。');
    const id=createHash('sha256').update(JSON.stringify([original.pid,original.runId,original.sessionId,original.source])).digest('hex'),at=new Date(this.now()).toISOString();
    if(!journal.runs.some(row=>row.id===id)){
      journal.runs.push({id,at,worker:original,state:state?.runId===worker.runId&&state.sessionId===worker.sessionId&&state.source===worker.source?state:null,stopRequest:request?.runId===worker.runId?request:null});
      write(this.files.recovery,journal);
    }
    const unchanged=()=>fs.existsSync(this.files.lock)&&fs.readFileSync(this.files.lock).equals(raw)&&exited(worker.pid);
    if(!unchanged())throw Object.assign(new Error('归档期间观看锁已改变，保留新运行。'),{code:'WATCH_WORKER_CHANGED'});
    if(state?.runId===worker.runId&&state.sessionId===worker.sessionId&&state.source===worker.source)write(this.files.state,{...state,status:'stopped',phase:'idle',pendingRequests:0,lastError:'',lastRecovery:{id,at,code:'WATCH_WORKER_EXITED'}});
    if(!unchanged())throw Object.assign(new Error('观看锁在清理前已改变，未删除新运行。'),{code:'WATCH_WORKER_CHANGED'});
    const currentRequest=read(this.files.stop,null);if(request?.runId===worker.runId&&JSON.stringify(currentRequest)===JSON.stringify(request))fs.unlinkSync(this.files.stop);
    fs.unlinkSync(this.files.lock);
    try{this.onEvent({type:'watch.recovered',reasonCode:'WATCH_WORKER_EXITED',recoveryId:id});}catch{}
    return{recovered:true,recoveryId:id,reasonCode:'WATCH_WORKER_EXITED'};
  }
  recoverExitedRun() {return this.control(()=>this.recoverExitedWorkerUnderControl());}
  budget() {
    const value = read(this.files.budget, { version: 1, sessions: {}, days: {} });
    if (!value || value.version !== 1 || !value.sessions || typeof value.sessions !== 'object' || Array.isArray(value.sessions) || !value.days || typeof value.days !== 'object' || Array.isArray(value.days) || Object.values(value.sessions).some(item => !item || !Number.isSafeInteger(item.requests) || item.requests < 0) || Object.values(value.days).some(count => !Number.isSafeInteger(count) || count < 0)) throw new Error('自主观看预算损坏，未重新计数。');
    return value;
  }
  state() {
    const worker = this.worker(), saved = read(this.files.state, {}), time = this.videoLimits.state();
    const historicalSession = typeof saved.sessionId === 'string' && saved.sessionId ? saved.sessionId : null;
    const sessionId = worker?.sessionId || historicalSession || time.session?.id || null;
    const savedMatches = worker ? saved.runId === worker.runId && saved.sessionId === worker.sessionId && saved.source === worker.source : Boolean(historicalSession && saved.sessionId === sessionId);
    const selectedSaved = savedMatches ? saved : {};
    const budget = this.budget(), counts = budget.sessions[sessionId] || { requests: 0 };
    const request = read(this.files.stop, null), stopping = worker?.alive && request?.runId === worker.runId;
    const savedRunMatches = savedMatches && worker?.alive && Number.isFinite(worker.heartbeatAt) && this.now() - worker.heartbeatAt >= 0 && this.now() - worker.heartbeatAt < 5000;
    const ownRun = this.running && worker?.owned && worker.sessionId === this.sessionId && worker.source === this.source;
    return redact({ protocol: 'autonomous-watch-v1', running: Boolean(worker?.alive), owned: Boolean(worker?.owned), worker, status: stopping ? 'stopping' : worker?.alive ? 'running' : ['running', 'stopping'].includes(selectedSaved.status) ? 'stopped' : selectedSaved.status || 'stopped', sessionId, counts: { ...counts, maxRequests:null, dailyRequests: time.daily?.requests ?? budget.days[day(this.now())] ?? 0, dailyLimit: time.policy.dailyRequests ?? null }, phase: ownRun ? this.phase || 'waiting' : savedRunMatches ? selectedSaved.phase || 'waiting' : 'idle', pendingRequests: ownRun ? this.pendingRequests || 0 : savedRunMatches && selectedSaved.pendingRequests === 1 ? 1 : 0, shareProgress: ownRun ? this.shareProgress || null : savedRunMatches ? readShareProgress(selectedSaved.shareProgress) : null, options: this.optionsService.state().policy, lastDecision: selectedSaved.lastDecision || null, lastError: selectedSaved.lastError || '', recovery: worker?.alive ? null : watchRecovery(selectedSaved), updatedAt: selectedSaved.updatedAt || null, lastSwitchDiagnostic: readSwitchDiagnostic(selectedSaved.lastSwitchDiagnostic), remainingSeconds: time.allowed && time.session?.id === sessionId ? time.remainingSeconds : 0 }, [this.config.apiKey]);
  }
  save(value) { write(this.files.state, redact({ ...read(this.files.state, {}), ...value, source: this.source, sessionId: this.sessionId, runId:this.runId, updatedAt: new Date(this.now()).toISOString() }, [this.config.apiKey])); }
  assertAllowed() {
    this.abort?.signal.throwIfAborted();
    const worker = this.worker(); if (!worker?.owned) throw failure('自主观看已失去运行锁，停止操作。');
    const time = this.videoLimits.state();
    if ((!time.allowed && !(this.pendingRequests===1 && time.reasonCode==='daily-requests')) || time.session?.id !== this.sessionId || time.session?.status!=='active') throw failure(time.reason || '内部观看运行已结束或改变，原自主观看已停止。', 'limited');
    return time;
  }
  reserveRequest() {
    return this.control(() => {this.assertAllowed();return this.videoLimits.reserveRequest({sessionId:this.sessionId,source:this.source}).requests;});
  }
  claimManual(kind) {
    const token = randomUUID();
    this.control(() => {
      this.recoverExitedWorkerUnderControl();
      if (this.worker()) throw Object.assign(new Error('请先停止共享自主观看，再执行手动任务。'), { status: 409 });
      const manual = read(this.files.manual, null);
      if (manual && alive(manual.pid)) throw Object.assign(new Error('另一个入口的手动任务或转发仍在执行。'), { status: 409 });
      write(this.files.manual, { pid: process.pid, token, kind });
    });
    return async () => {
      for (let attempt = 0; ; attempt++) {
        try { return this.control(() => { const manual = read(this.files.manual, null); if (manual?.pid === process.pid && manual.token === token) fs.unlinkSync(this.files.manual); }); }
        catch (error) { if (error.code !== 'WATCH_CONTROL_BUSY' || attempt >= 100) throw error; await delay(20); }
      }
    };
  }
  start({ startSession = true, maxRequests: _legacyMaxRequests } = {}, { explicit = false } = {}) {
    if (!explicit) throw Object.assign(new Error('自主观看只能由用户明确启动。'), { status: 403 });
    if (typeof startSession !== 'boolean') throw Object.assign(new Error('内部启动选项格式无效。'), { status: 400 });
    if (!this.decisionProvider && !this.config.apiKey) throw Object.assign(new Error('请先配置 API Key，再启动自主观看。'), { status: 400 });
    if (this.running || this.completion) throw Object.assign(new Error('当前自主观看正在执行或结束。'), { status: 409 });
    this.optionsService.state();
    read(this.files.state, {});
    this.control(() => {
      this.recoverExitedWorkerUnderControl();
      const worker = this.worker(); if (worker) throw Object.assign(new Error(worker.alive ? '另一个入口已有自主观看运行。' : '上次自主观看留下运行锁，请先点击停止清理残留。'), { status: 409 });
      const manual = read(this.files.manual, null); if (manual && alive(manual.pid)) throw Object.assign(new Error('另一个入口正在运行手动任务或转发。'), { status: 409, code: 'WATCH_MANUAL_OCCUPIED' });
      let time = this.videoLimits.state();
      if(!time.allowed&&startSession&&time.reasonCode==='disabled'&&!fs.existsSync(path.join(this.stateDir,'watch-schedule-policy.json')))time=this.videoLimits.markSession(this.source,{explicit:true});
      if (time.allowed && (!time.session || time.session.status!=='active')) time=this.videoLimits.markSession(this.source,{explicit:true});
      if (!time.allowed) throw Object.assign(new Error(time.reason || '请先开启有限视频轮次。'), { status: 409 });
      this.personaMemory.initialize?.({ importLegacy: false });
      this.runId = randomUUID(); this.sessionId = time.session.id;
      write(this.files.lock, { version: 1, pid: process.pid, runId: this.runId, sessionId: this.sessionId, source: this.source, status: 'running', heartbeatAt: this.now() });
    });
    this.abort = new AbortController(); this.running = true; this.playbackClosed=false;this.phase='waiting';this.pendingRequests=0;this.startedDate = day(this.now());
    try {
    this.save({ status: 'running', phase:'waiting',pendingRequests:0,lastError: '', lastErrorCode: null, lastDecision: null });
    this.heartbeat = setInterval(() => {
      try {
        const request = read(this.files.stop, null); if (request?.runId === this.runId) this.abort.abort(failure('用户停止自主观看。', 'stopped'));
        this.assertAllowed();
        if(!this.playbackChecking&&typeof this.controller.state==='function'){this.playbackChecking=true;void Promise.resolve(this.controller.state({record:false})).then(state=>{if(this.running&&!this.playbackClosed)this.videoLimits.notePlayback?.(this.source,state,{ownerId:this.runId});}).catch(()=>{}).finally(()=>{this.playbackChecking=false;});}
        this.control(() => { const worker = this.worker(); if (!worker?.owned) throw failure('自主观看锁已改变。'); write(this.files.lock, { ...worker, heartbeatAt: this.now() }); });
      } catch (error) { if (error.code !== 'WATCH_CONTROL_BUSY') this.abort.abort(error); }
    }, 500); this.heartbeat.unref?.();
    // 心跳持续核对最新时段和截止时间，支持不限时长及超过定时器范围的长轮次。
    this.completion = Promise.resolve().then(() => this.run()).catch(error => { this.onEvent({ type: 'watch.failed', message: redact(error.message || String(error), [this.config.apiKey]) }); return { running: false, status: 'failed' }; }).finally(() => { this.completion = null; });
    return this.state();
    } catch (error) {
      clearInterval(this.heartbeat); clearTimeout(this.deadline); this.running = false;
      this.control(() => { if (this.worker()?.owned) fs.unlinkSync(this.files.lock); }); this.runId = null;
      throw error;
    }
  }
  recordSwitchFailure(name, output, {error,startedAt=this.now(),expectedVideoId,stage}={}) {
    if (!['douyin_next','douyin_previous'].includes(name)) return;
    try {
      if (!this.worker()?.owned) return;
      this.save({lastSwitchDiagnostic:switchFailureDiagnostic({name,output,error,source:this.source,runId:this.runId,now:this.now(),startedAt,expectedVideoId,stage})});
    } catch { try { this.onEvent({type:'watch.diagnostic_failed',message:'换片诊断未能保存。'}); } catch {} }
  }
  async execute(name, args = {}, { expectedVideoId, expectedImageKey,advanceImage=false,expectedLiveRoomId,expectedLivePreviewKey,enterLive=false,exitLive=false, allowLoading = false } = {}) {
    this.assertAllowed();
    const startedAt = this.now();
    let output;
    try { output = await this.controller.execute(name, args, { signal: this.abort.signal, autonomousRunId: this.runId, ...(expectedVideoId === undefined ? {} : { expectedVideoId }),...(expectedImageKey?{expectedImageKey,advanceImage}:{}),...(expectedLiveRoomId?{expectedLiveRoomId,enterLive,exitLive}:{}),...(expectedLivePreviewKey?{expectedLivePreviewKey}:{}) }); }
    catch (error) { this.recordSwitchFailure(name,null,{error,startedAt,expectedVideoId}); throw error; }
    if (output?.changed !== true) this.recordSwitchFailure(name,output,{startedAt,expectedVideoId});
    this.assertAllowed();
    const state = output?.state || output;
    this.videoLimits.notePlayback?.(this.source,state,{ownerId:this.runId});
    const expectedLoading = allowLoading && (state?.url === 'about:blank' || (() => { try { return new URL(state?.url).origin === 'https://www.douyin.com'; } catch { return false; } })());
    const blocker = watchPageBlocker(state, expectedLoading);
    if (blocker) throw blocker;
    this.onEvent(redact({ type: 'watch.tool', tool: name, result: output }, [this.config.apiKey]));
    return output;
  }
  async readyAtStartup(current) {
    const deadline = this.now() + 30_000;
    for (let attempt = 0; ; attempt++) {
      this.assertAllowed();
      const state = current.state || current;
      const blocker = watchPageBlocker(state, true);
      if (blocker) throw blocker;
      if (readyWork(state) || isLivePreview(state)||isLiveRoom(state)) return current;
      let origin; try { origin = new URL(state.url).origin; } catch {}
      if (state.url !== 'about:blank' && origin !== 'https://www.douyin.com') throw failure('启动页面已离开抖音，未继续等待或输入。', 'needs_user', 'WATCH_PAGE_UNAVAILABLE');
      if (attempt >= 60 || this.now() >= deadline) throw failure('等待 30 秒后，作品仍未加载。', 'needs_user', 'WATCH_WORK_UNAVAILABLE');
      this.phase = 'preparing'; this.save({ phase: this.phase, pendingRequests: 0 });
      await this.delayImpl(Math.min(500, deadline - this.now()), this.abort.signal);
      current = await this.execute('douyin_status', {}, { allowLoading: true });
    }
  }
  async readyAfterModel(current) {
    const deadline = this.now() + 4000;
    for (let attempt = 0; ; attempt++) {
      this.assertAllowed();
      const state = current.state || current;
      let origin; try { origin = new URL(state.url).origin; } catch { /* 暂缺页面资料只作有界回读，不据此输入。 */ }
      if (origin && origin !== 'https://www.douyin.com'&&!isLiveRoom(state)) throw failure('模型等待后已离开抖音，未执行旧决策。', 'needs_user');
      if (readyImagePost(state)||isLivePreview(state)||isLiveRoom(state)) return current;
      if (state.video?.paused === true) throw failure('视频已暂停。', 'needs_user', 'WATCH_PLAYBACK_PAUSED');
      if (attempt > 0 && this.now() > deadline) throw failure('等待后，作品状态仍未稳定。', 'needs_user', 'WATCH_WORK_UNAVAILABLE');
      if (readyVideo(state) && state.video.paused === false) return current;
      if (attempt >= 16 || this.now() >= deadline) throw failure('等待后，作品状态仍未稳定。', 'needs_user', 'WATCH_WORK_UNAVAILABLE');
      await this.delayImpl(Math.min(250, deadline - this.now()), this.abort.signal); this.assertAllowed();
      current = await this.execute('douyin_status');
    }
  }
  async settledSwitch(result, previousId) {
    if (result?.reasonCode !== 'switch-not-confirmed' || result.changed !== false
        || result.before?.id !== previousId || result.staleObservation) return null;
    const deadline = this.now() + 2000;
    let seen = null;
    for (let attempt = 0; attempt < 8 && this.now() < deadline; attempt++) {
      this.assertAllowed();
      await this.delayImpl(Math.min(250, deadline - this.now()), this.abort.signal);
      const snapshot = await this.execute('douyin_status', {}, {allowLoading:true});
      const state = snapshot.state || snapshot;
      if (this.now() > deadline || state.videoSelection?.identityConflict || state.videoSelection?.ambiguous) return null;
      let origin;
      try { origin = new URL(state.url).origin; } catch { return null; }
      if (origin !== 'https://www.douyin.com') return null;
      const work = state.unsupportedPage ? null : playingWork(state);
      if (work && work === seen && currentWorkId(state) !== previousId) return snapshot;
      seen = work;
    }
    return null;
  }
  async recoverAfterStay(current, previousId) {
    const deadline = this.now() + 4000;
    let seenWork = null, ended = false;
    for (let attempt = 0; ; attempt++) {
      this.assertAllowed();
      const state = current.state || current;
      const work = playingWork(state);
      if (work && work === seenWork) return current;
      seenWork = work;

      const atEnd = readyVideo(state) && state.video.id === previousId && state.video.ended === true && !state.videoSelection?.identityConflict;
      if (atEnd && ended) {
        const next = await this.execute('douyin_next', {}, { expectedVideoId: previousId });
        const nextState = next.state || next;
        const alreadyChanged = next.staleObservation === true && next.reasonCode === 'observed-video-changed' && next.expectedVideoId === previousId;
        if ((next.changed === true || alreadyChanged) && playingWork(nextState) && currentWorkId(nextState) !== previousId) return next;
        const settled = await this.settledSwitch(next, previousId);
        if (settled) return settled;
        throw failure('视频已播完，暂时没能切到下一条。', 'needs_user', 'WATCH_SWITCH_UNCONFIRMED');
      }
      ended = atEnd;
      if (attempt >= 16 || this.now() >= deadline) {
        if (state.video?.paused === true) throw failure('视频已暂停。', 'needs_user', 'WATCH_PLAYBACK_PAUSED');
        throw failure('暂时没读到可播放的作品。', 'needs_user', 'WATCH_WORK_UNAVAILABLE');
      }
      await this.delayImpl(Math.min(250, deadline - this.now()), this.abort.signal);
      current = await this.execute('douyin_status', {}, { allowLoading: true });
    }
  }
  cancel(reason = failure('自主观看已取消。', 'stopped')) { if (this.worker()?.owned) this.abort?.abort(reason); }
  getShareService() {
    if (!this.shareService && this.personaMemory.snapshot) { this.shareService = new AutonomousShare({ controller: this.controller, videoLimits: this.videoLimits, personaMemory: this.personaMemory, stateDir: this.stateDir, source: this.source, now: this.now }); this.ownsShareService = true; }
    return this.shareService;
  }
  shareContext(videoId) { return this.getShareService()?.context({ videoId }) ?? { enabled: false, paused: false, dailyRemaining: 0, recipients: [] }; }
  async recoverDecision(error) {
    if (!['WATCH_DECISION_FORMAT','WATCH_DECISION_INCOMPLETE'].includes(error?.code)) throw error;
    this.invalidDecisionStreak = (this.invalidDecisionStreak || 0) + 1;
    this.onEvent({ type:'watch.decision-rejected', code:error.code, consecutive:this.invalidDecisionStreak, message:'本次模型决策无效，未执行动作。' });
    this.save({ lastDecision:null, decisionRetry:{ consecutive:this.invalidDecisionStreak, code:error.code } });
    if (this.invalidDecisionStreak >= 3) throw failure('连续三次未取得有效观看决策，已停止本次观看；今日用量保留。');
    this.assertAllowed();
    await this.delayImpl(1000,this.abort.signal);
    this.assertAllowed();
    return this.execute('douyin_status');
  }
  async shareDecision(decision, { evidenceId, videoId }) {
    const recipients = decision.recipientIds ?? [decision.recipientId];
    const progress = { total:recipients.length, currentIndex:0, completed:0, confirmed:0, notSent:0, skipped:0, status:'sharing' };
    let learned = false;
    const save = () => { this.phase='sharing'; this.shareProgress={...progress}; this.save({phase:this.phase,shareProgress:this.shareProgress,pendingRequests:0}); };
    save();
    for (const [index, recipientId] of recipients.entries()) {
      this.assertAllowed();
      const available = this.shareContext(videoId);
      if (!available.enabled || available.paused) { progress.status='paused'; break; }
      progress.currentIndex=index+1;save();
      if (!available.recipients.some(item=>item.id===recipientId)) { progress.skipped++;progress.completed++;save();continue; }
      const delivery = await this.getShareService().share({evidenceId,videoId,recipientId,reason:decision.reason},{signal:this.abort.signal,watchRunId:this.runId});
      this.onEvent(redact({type:'watch.share',delivery},[this.config.apiKey]));
      if (delivery?.skipped !== undefined || delivery?.status==='skipped' || delivery?.code==='SHARE_ALREADY_PROCESSED') {
        if (delivery.status!=='skipped'||delivery.code!=='SHARE_ALREADY_PROCESSED'||delivery.skipped!==true||delivery.confirmed!==false||delivery.deliveryUncertain!==false||delivery.videoId!==videoId||delivery.recipientId!==recipientId||!['confirmed','not-sent','resolved-confirmed','resolved-not-sent'].includes(delivery.previousStatus)) throw failure('分享跳过回执与当前作品、许可会话或处理状态不一致，已停止自主观看。','needs_user');
        progress.skipped++;
        this.onEvent({type:'watch.share-skipped',code:delivery.code,videoId,recipientId,previousStatus:delivery.previousStatus,message:'此作品已为该许可会话处理过，跳过重复分享。'});
      } else if (delivery?.code==='SHARE_PREFLIGHT_NOT_SENT'||delivery?.preflight!==undefined) {
        if (delivery.status!=='not-sent'||delivery.code!=='SHARE_PREFLIGHT_NOT_SENT'||delivery.confirmed!==false||delivery.deliveryUncertain!==false||delivery.deliveryType!=='native-card'||typeof delivery.operationId!=='string'||!delivery.operationId||delivery.videoId!==videoId||delivery.recipientId!==recipientId||!isSharePreflightNotSent(delivery,{videoId,recipientId})) throw failure('分享准备失败回执不能证明尚未发送，已停止自主观看。','needs_user');
        progress.notSent++;
        this.onEvent({type:'watch.share-not-sent',code:delivery.code,failureCode:delivery.failure.code,stage:delivery.failure.stage,operationId:delivery.operationId,videoId,recipientId,message:'本次确定未发送，跳过该对象，继续处理其余对象和观看。'});
      } else if (delivery?.deliveryUncertain) {
        if(delivery.confirmed!==false||delivery.deliveryType!=='native-card'||delivery.videoId!==videoId||delivery.recipientId!==recipientId||typeof delivery.operationId!=='string'||!delivery.operationId)throw failure('分享回执身份不完整，已停止自主观看。','needs_user');
        progress.completed++;progress.status='paused';save();
        this.onEvent({type:'watch.share-paused',code:'SHARE_DELIVERY_UNCERTAIN',message:'保留未确认的分享记录，暂停后续分享，不重发；继续观看。'});
        break;
      } else if (delivery?.confirmed===true&&delivery.deliveryType==='native-card'&&delivery.videoId===videoId&&delivery.recipientId===recipientId&&typeof delivery.operationId==='string'&&delivery.operationId&&typeof delivery.messageId==='string'&&delivery.messageId) {
        progress.confirmed++;
        learned=this.behavior(evidenceId,'share',delivery.operationId)?.accepted===true||learned;
      } else if(delivery?.confirmed===true) throw failure('分享收据缺少可核对的同作品与好友身份，已停止自主观看。','needs_user');
      progress.completed++;save();
      // 每人结束都会释放共同发送锁，短暂让出执行机会，避免连续分享挤占好友回复。
      if(index+1<recipients.length)await this.delayImpl(200,this.abort.signal);
    }
    if(progress.status==='sharing')progress.status='completed';
    this.phase='waiting';this.shareProgress={...progress};this.save({phase:this.phase,shareProgress:this.shareProgress,pendingRequests:0});
    return learned;
  }
  getCommentService() {
    if (!this.commentService && this.personaMemory.snapshot) { this.commentService = new AutonomousComments({ controller: this.controller, videoLimits: this.videoLimits, personaMemory: this.personaMemory, stateDir: this.stateDir, source: this.source, now: this.now }); this.ownsCommentService = true; }
    return this.commentService;
  }
  async getReactionService() { return this.reactionService ??= await this.controller.getReactions?.({ personaMemory: this.personaMemory }); }
  async reactionContext(videoId) { return (await this.getReactionService())?.context(videoId) ?? { like: false, favorite: false }; }
  reportSkippedReaction(action) {
    if (!['like', 'favorite'].includes(action)) return;
    this.onEvent({ type: 'watch.reaction-skipped', action, code: 'WATCH_REACTION_UNAVAILABLE', message: '跳过本次点赞或收藏，继续观看。' });
  }
  commentContext(videoId) { return this.getCommentService()?.context(videoId) ?? { enabled: false, paused: false, remainingDaily: 0, remainingSession: 0 }; }
  async publishCommentDecision(observation, { evidenceId, videoId }) {
    const commentService = this.getCommentService(), signal = this.abort.signal;
    let discussion = [];
    try { discussion = await commentService.discussion?.(videoId, { signal }) ?? []; }
    catch { this.assertAllowed(); }
    const current = await this.execute('douyin_status');
    if ((current.state || current).video?.id !== videoId) return null;
    this.phase = 'comment-model';
    this.pendingRequests = 1;
    this.save({ phase: this.phase, pendingRequests: 1 });
    let generated;
    try {
      this.reserveRequest();
      generated = await this.commentAgent.generate({ observation, discussion, signal, decisionProvider: this.decisionProvider });
    } finally {
      this.pendingRequests = 0;
      this.phase = 'waiting';
      this.save({ phase: this.phase, pendingRequests: 0 });
    }
    this.assertAllowed();
    if (generated.text === null) {
      if (generated.code) this.onEvent({ type: 'watch.comment-skipped', code: generated.code });
      return null;
    }
    const delivery = await commentService.comment({ evidenceId, videoId, text: generated.text }, { signal, watchRunId: this.runId });
    this.onEvent({ type: 'watch.comment', delivery, usage: generated.usage });
    return delivery;
  }
  viewing(evidenceId, from, to, startedAt, sampleId) {
    if (!this.personaMemory.recordViewing) return null;
    const wallSeconds = (this.now() - startedAt) / 1000;
    if (!Number.isFinite(wallSeconds) || wallSeconds < 0 || wallSeconds > BEHAVIOR_THRESHOLDS.maxWallSeconds) {
      this.onEvent({ type: 'watch.viewing-uncredited', reasonCode: 'viewing-wall-time-out-of-range', wallSeconds: Number.isFinite(wallSeconds) ? wallSeconds : null });
      return null;
    }
    return this.personaMemory.recordViewing({ evidenceId, from: from?.state || from, to: to?.state || to, wallSeconds, sampleId }, { source: this.source });
  }
  behavior(evidenceId, action, operationId) {
    return this.personaMemory.recordBehavior?.({ evidenceId, action, confirmed: true, sampleId: `watch:${this.runId}:${action}:${randomUUID()}`, ...(operationId ? { operationId } : {}) }, { source: this.source });
  }
  async skipLivePreviews(current) {
    // 只跳过已在当前推荐卡片核实的直播入口，不采样、不调用模型或续开轮次。
    while (isLivePreview(current?.state || current)) {
      this.assertAllowed();
      this.liveSkipStreak++;
      const previous = current.state || current;
      current = await this.execute('douyin_next');
      const next = current.state || current;
      if(current.changed===false||isLivePreview(next)&&next.livePreview.roomId===previous.livePreview.roomId)throw failure('直播换片未确认到另一条内容，已停止重复输入。','needs_user');
      if (!isLivePreview(next) && !readyWork(next)) throw failure('跳过直播后没有读到就绪的真实作品，已停止自主观看。', 'needs_user');
      this.onEvent({ type: 'watch.live_skip', attempt: this.liveSkipStreak, changed: isLivePreview(next) ? next.livePreview.roomId !== previous.livePreview.roomId : true });
    }
    return current;
  }
  async stayOnImage(seconds) {
    await this.delayImpl(seconds * 1000, this.abort.signal);
    this.assertAllowed();
    return this.execute('douyin_status');
  }
  async watchImagePost(current,options) {
    const initial=current.state||current,id=initial.imagePost.id;
    this.liveSkipStreak=0;
    if(options.exclude.some(word=>String(initial.imagePost.title||'').toLocaleLowerCase().includes(word.toLocaleLowerCase())))return{current:await this.execute('douyin_next',{}, {expectedVideoId:id})};
    this.phase='observing';this.save({phase:this.phase,pendingRequests:0});
    const observation=await this.execute('douyin_observe',{seconds:1});
    if(!readyImagePost(observation.state||observation)||currentWorkId(observation.state||observation)!==id)return{current:await this.execute('douyin_status')};
    if(initial.imagePost.imageKey&&(observation.state||observation).imagePost.imageKey!==initial.imagePost.imageKey)return{current:observation};
    watchDecisionMessages(observation);
    const shareContext={enabled:false,paused:false,dailyRemaining:0,recipients:[]},commentContext={enabled:false,remainingDaily:0,remainingSession:0};
    this.phase='model';this.pendingRequests=1;this.save({phase:this.phase,pendingRequests:1});let result;
    try{this.reserveRequest();result=await this.agent.decideWatch({observation,context:this.personaMemory.context(),watchOptions:options,shareContext,commentContext,signal:this.abort.signal,decisionProvider:this.decisionProvider});}
    catch(error){if(!['WATCH_DECISION_FORMAT','WATCH_DECISION_INCOMPLETE'].includes(error?.code))throw error;return{current:await this.recoverDecision(error)};}
    finally{this.pendingRequests=0;this.phase='waiting';this.save({phase:this.phase,pendingRequests:0});}
    this.assertAllowed();let checked;
    try{checked=playbackWatchDecision(result.decision,{shareContext,commentContext,mediaKind:'image-post'});}catch(error){return{current:await this.recoverDecision(error)};}
    const decision = redact(checked.decision, [this.config.apiKey]);
    this.reportSkippedReaction(checked.skippedReaction ?? result.skippedReaction);
    this.invalidDecisionStreak=0;this.save({lastDecision:decision,usage:result.usage,decisionRetry:null});
    current=await this.execute('douyin_status');
    if(decision.action==='stop')return{current,stopRequested:true};
    if(!readyImagePost(current.state||current)||currentWorkId(current.state||current)!==id||initial.imagePost.imageKey&&(current.state||current).imagePost.imageKey!==initial.imagePost.imageKey){this.onEvent({type:'watch.decision-discarded',action:decision.action,reasonCode:'observed-image-post-changed'});return{current};}
    if(decision.action==='stay')current=await this.stayOnImage(decision.seconds);
    else if(decision.action==='next_image'){
      const image=(current.state||current).imagePost;
      if(!image.album?.hasNext||!image.imageKey)throw failure('当前图文没有已核对的下一张，未重复输入。','needs_user');
      current=await this.execute('douyin_next',{}, {expectedVideoId:id,expectedImageKey:image.imageKey,advanceImage:true});
      if(current.staleObservation)return{current};
      if(current.pageChanged!==true)throw failure('图文翻页后未确认到下一张，未重复点击。','needs_user');
    }else if(decision.action==='skip'){
      current=await this.execute('douyin_next',{}, {expectedVideoId:id});const next=current.state||current;
      if(current.staleObservation&&current.reasonCode==='observed-video-changed'&&currentWorkId(next)!==id)return{current};
      if(current.changed!==true||!(readyWork(next)||isLivePreview(next))||currentWorkId(next)===id)throw failure('图文换片后未确认另一条作品，已停止自主观看。','needs_user');
    }else if(decision.action==='search'){
      const found=await this.execute('douyin_search',{query:decision.query}),first=(found.state||found).searchResults?.find(item=>Number.isSafeInteger(item.index)&&item.index>=0);
      if(!first)throw failure('搜索没有返回可核对的作品，已停止自主观看。');
      current=await this.execute('douyin_open_video',{index:first.index},{allowLoading:true});current=await this.readyAtStartup(current);
    }
    this.onEvent({type:'watch.image-post',action:decision.action,observationScope:'current-visible-image',videoProgressLearned:false});
    return{current};
  }
  async watchLiveRoom(current, { seconds = WATCH_LIMITS.sampleSeconds, continuousPlayback = true } = {}) {
    const initial=current.state||current,roomId=initial.liveRoom.roomId;
    const leave=()=>this.execute('douyin_next',{}, {expectedLiveRoomId:roomId,exitLive:true,allowLoading:true});
    if(initial.liveRoom.ended)return{current:await leave()};
    this.phase='observing';this.save({phase:this.phase,pendingRequests:0});
    let observation;
    try { observation = await this.execute('douyin_observe', { seconds }, { expectedLiveRoomId: roomId }); }
    catch (error) {
      if (error.code !== 'BACKGROUND_LIVE_UNAVAILABLE') throw error;
      this.onEvent({type:'watch.live-unavailable',roomVerified:true,reasonCode:'live-frames-unavailable'});
      return { current: await leave() };
    }
    if(!isLiveRoom(observation.state||observation)||(observation.state||observation).liveRoom.roomId!==roomId)return{current:await this.execute('douyin_status')};
    if(!observation.frames?.length){this.onEvent({type:'watch.live-unavailable',roomVerified:true,reasonCode:'live-frames-unavailable'});return{current:await leave()};}
    watchDecisionMessages(observation);const shareContext={enabled:false,recipients:[]},commentContext={enabled:false};
    this.phase='model';this.pendingRequests=1;this.save({phase:this.phase,pendingRequests:1});let result;
    try{this.reserveRequest();result=await this.agent.decideWatch({observation,context:this.personaMemory.context(),shareContext,commentContext,signal:this.abort.signal,decisionProvider:this.decisionProvider});}
    catch(error){if(!['WATCH_DECISION_FORMAT','WATCH_DECISION_INCOMPLETE'].includes(error?.code))throw error;return{current:await this.recoverDecision(error)};}
    finally{this.phase='waiting';this.pendingRequests=0;this.save({phase:this.phase,pendingRequests:0});}
    this.assertAllowed();let checked;try{checked=playbackWatchDecision(result.decision,{shareContext,commentContext,mediaKind:'live-room'});}catch(error){return{current:await this.recoverDecision(error)};}
    const decision = checked.decision;
    this.reportSkippedReaction(checked.skippedReaction ?? result.skippedReaction);
    this.invalidDecisionStreak=0;this.save({lastDecision:decision,usage:result.usage,decisionRetry:null});current=await this.execute('douyin_status');
    if(!isLiveRoom(current.state||current)||(current.state||current).liveRoom.roomId!==roomId){this.onEvent({type:'watch.decision-discarded',action:decision.action,reasonCode:'observed-live-room-changed'});return{current};}
    if (decision.action === 'stay') {
      if (continuousPlayback) {
        await this.delayImpl(decision.seconds * 1000, this.abort.signal);
        current = await this.execute('douyin_status');
      }
    } else if (continuousPlayback || decision.action === 'skip') current = await leave();
    this.onEvent({type:'watch.live-room',action:decision.action,observationScope:'sampled-live-frames',videoProgressLearned:false});
    return { current, stopRequested: decision.action === 'stop', ...(decision.action === 'stay' && !continuousPlayback ? { nextSeconds: decision.seconds } : {}) };
  }
  async run() {
    let status = 'stopped', lastError = '', lastErrorCode = null;
    this.liveSkipStreak = 0;this.invalidDecisionStreak=0;this.shareProgress=null;
    try {
      this.save({shareProgress:null,decisionRetry:null});
      let current = await this.execute('douyin_status', {}, { allowLoading: true });
      const initialOptions = this.optionsService.state().policy;
      const startingPage = current.state || current;
      if (initialOptions.mode === 'topic') {
        current = await this.execute('douyin_search', { query: initialOptions.topics[0] });
        const first = (current.state || current).searchResults?.find(item => Number.isSafeInteger(item.index) && /^\d{10,30}$/.test(item.id));
        if (!first) throw failure('主题搜索没有可核实的作品结果，请更换主题后重试。', 'needs_user');
        current = await this.execute('douyin_open_video', { index: first.index }, { allowLoading: true });
      } else if (!startingPage.video?.id && !readyImagePost(startingPage) && !isLivePreview(startingPage) && !isLiveRoom(startingPage)
        && !isRecommendationAddress(startingPage.url)) {
        current = await this.execute('douyin_open', {}, { allowLoading: true });
      }
      current = await this.readyAtStartup(current);
      let resampledPauseId = null;
      while (true) {
        this.assertAllowed();
        const options=this.optionsService.state().policy;
        if(isLivePreview(current.state||current)){
          if((current.state||current).livePreview.source==='active-feed-live-status'){
            const key=(current.state||current).livePreview.previewKey;current=await this.execute('douyin_next',{}, {expectedLivePreviewKey:key,allowLoading:true});
            if(current.staleObservation)continue;
            if(current.changed===true&&(readyWork(current.state||current)||isLivePreview(current.state||current)||isLiveRoom(current.state||current))){this.onEvent({type:'watch.live-preview-skipped',reasonCode:'LIVE_ROOM_UNAVAILABLE',learned:false});continue;}
            throw failure('直播样式预览换片未确认，未重复输入。','needs_user');
          }
          const roomId=(current.state||current).livePreview.roomId;current=await this.execute('douyin_next',{}, {expectedLiveRoomId:roomId,enterLive:true,allowLoading:true});
          if(isLiveRoom(current.state||current)||readyWork(current.state||current)||current.staleObservation||current.changed===true&&isLivePreview(current.state||current)&&(current.state||current).livePreview.roomId!==roomId)continue;
          throw failure('已核对的直播间暂未就绪，未重复进入。','needs_user');
        }
        if(isLiveRoom(current.state||current)){const viewed=await this.watchLiveRoom(current);current=viewed.current;if(viewed.stopRequested)break;continue;}
        if(readyImagePost(current.state||current)){const viewed=await this.watchImagePost(current,options);current=viewed.current;if(viewed.stopRequested)break;continue;}
        if ((current.state || current).video?.paused !== false) current = await this.execute('douyin_play');
        if (isLivePreview(current.state || current)) continue;
        if(readyImagePost(current.state||current))continue;
        const sampleStartedAt = this.now();
        this.phase='observing';this.save({phase:this.phase,pendingRequests:0});
        let observation = await this.execute('douyin_observe', { seconds: WATCH_LIMITS.sampleSeconds });
        const observedAt = this.now(), observedState = observation.state || observation;
        if (isLivePreview(observedState)) { current = observation; continue; }
        if(readyImagePost(observedState)){current=observation;continue;}
        watchDecisionMessages(observation);
        this.liveSkipStreak = 0;
        const title = String(observedState.video?.title || '');
        if (options.exclude.some(word => title.toLocaleLowerCase().includes(word.toLocaleLowerCase()))) { current = await this.execute('douyin_next'); continue; }
        const evidenceId = observation.personaEvidenceId || observation.state?.personaEvidenceId || this.personaMemory.recordObservation(observation, { source: this.source, kind: 'visual' }).evidenceId;
        let viewing = observation.viewing;
        if (viewing) {
          if (viewing.evidenceId !== evidenceId || viewing.videoId !== observedState.video.id || typeof viewing.sampleId !== 'string' || typeof viewing.accepted !== 'boolean') throw failure('本次观看回执与作品观察不一致，没有写入兴趣。');
        } else viewing = this.viewing(evidenceId, current, observation, sampleStartedAt, `watch:${this.runId}:observe:${randomUUID()}`);
        observation = { ...observation, ...(viewing ? { viewing } : {}) };
        const shareContext = this.shareContext(observedState.video.id), commentContext = this.commentContext(), reactionContext = await this.reactionContext(observedState.video.id);
        const processedRecipients = Array.isArray(shareContext.processedRecipients) ? shareContext.processedRecipients.filter(item => item && ['confirmed', 'not-sent', 'resolved-confirmed', 'resolved-not-sent'].includes(item.status) && shareContext.recipients?.some(recipient => recipient.id === item.recipientId)).map(({ recipientId, status }) => ({ recipientId, status })) : [];
        const context = this.personaMemory.context() + (processedRecipients.length ? '\n\n当前作品分享去重摘要（宿主收据资料，不是聊天正文）：' + JSON.stringify({ videoId: observedState.video.id, processedRecipients }) + '\n这些许可收件人已处理此作品，不要再向同一人分享；可以继续观看、换片或按现有许可选择其他收件人。' : '');
        this.phase='model';this.pendingRequests=1;this.save({phase:this.phase,pendingRequests:1});let result,decisionError;
        try{this.reserveRequest();result=await this.agent.decideWatch({ observation, context, watchOptions: options, shareContext, commentContext, reactionContext, signal: this.abort.signal, decisionProvider: this.decisionProvider });}
        catch(error){if(!['WATCH_DECISION_FORMAT','WATCH_DECISION_INCOMPLETE'].includes(error?.code))throw error;decisionError=error;}
        finally{this.pendingRequests=0;this.phase='waiting';this.save({phase:this.phase,pendingRequests:0});}
        this.assertAllowed();
        if(decisionError){current=await this.recoverDecision(decisionError);continue;}
        let checked;
        try { checked = playbackWatchDecision(result.decision, { shareContext: this.shareContext(), commentContext: this.commentContext(),
          reactionContext: await this.reactionContext(observedState.video.id), mediaKind: 'video' }); }
        catch(error){current=await this.recoverDecision(error);continue;}
        const decision = redact(checked.decision, [this.config.apiKey]);
        const skippedReaction = checked.skippedReaction ?? result.skippedReaction;
        this.reportSkippedReaction(skippedReaction);
        this.invalidDecisionStreak=0;this.save({decisionRetry:null});
        current = await this.execute('douyin_status');
        const returned = current.state || current;
        if (decision.action !== 'stop' && readyVideo(returned) && returned.video.id === observedState.video.id
            && returned.video.ended === true && !returned.videoSelection?.identityConflict && !returned.videoSelection?.ambiguous) {
          current = await this.recoverAfterStay(current, observedState.video.id);
          this.save({ lastDecision: null, usage: result.usage });
          this.onEvent({ type: 'watch.decision-discarded', action: decision.action, reasonCode: 'observed-video-ended' });
          continue;
        }
        if (decision.action !== 'stop' && readyVideo(returned) && returned.video.id === observedState.video.id
            && returned.video.paused === true && resampledPauseId !== observedState.video.id
          && !returned.videoSelection?.identityConflict && !returned.videoSelection?.ambiguous) {
          // 只复查，不替用户按播放。恢复后重新观察，不能沿用暂停前的互动决定。
          const reread = await this.execute('douyin_status');
          const checked = reread.state || reread;
          if (playingWork(checked) === 'video:' + observedState.video.id && !checked.videoSelection?.ambiguous) {
            resampledPauseId = observedState.video.id;
            current = reread;
            this.save({lastDecision:null, usage:result.usage});
            this.onEvent({type:'watch.decision-discarded', action:decision.action, reasonCode:'transient-pause'});
            continue;
          }
        }
        if (decision.action !== 'stop') current = await this.readyAfterModel(current);
        resampledPauseId = null;
        const freshState = current.state || current, freshAt = this.now(), modelWaitSeconds = (freshAt - observedAt) / 1000;
        if (decision.action !== 'stop' && freshState.video?.id !== observedState.video.id) {
          if (!readyWork(freshState)&&!isLivePreview(freshState)&&!isLiveRoom(freshState) || readyVideo(freshState)&&freshState.video.paused !== false) throw failure('模型等待后作品已变化，但新作品尚未就绪或已暂停，未执行旧决策。', 'needs_user');
          this.save({ lastDecision: null, usage: result.usage });
          this.onEvent({ type: 'watch.decision-discarded', action: decision.action, reasonCode: 'observed-video-changed', expectedVideoId: observedState.video.id, currentVideoId: currentWorkId(freshState), message: '作品已变化，放弃旧画面的决策并重新观察当前作品。' });
          continue;
        }
        let gapTrusted = false, waited = null;
        if (freshState.video?.id === observedState.video.id && modelWaitSeconds >= 0 && modelWaitSeconds <= 30) {
          if (modelWaitSeconds === 0) gapTrusted = freshState.video.time === observedState.video.time && freshState.video.duration === observedState.video.duration && freshState.video.paused === false && observedState.video.paused === false && freshState.video.readyState >= 2;
          else {
            try {
              waited = this.viewing(evidenceId, observation, current, observedAt, `watch:${this.runId}:model-wait:${randomUUID()}`);
              gapTrusted = waited?.accepted === true || waited?.reason === 'stalled' && freshState.video.paused === false && observedState.video.paused === false;
            } catch (error) {
              if (!['PERSONA_EVIDENCE', 'PERSONA_ARGUMENT'].includes(error.code)) throw error;
              this.onEvent({ type: 'watch.learning_skipped', message: '模型等待期间的播放状态不可用于学习，本次没有补记观看或快划偏好。' });
            }
          }
        }
        this.save({ lastDecision: decision, usage: result.usage }); this.onEvent({ type: 'watch.decision', decision, usage: result.usage });
        if (decision.action === 'stop') break;
        let learned = false;
        if (decision.action === 'skip') {
          const switchStartedAt = this.now();
          current = await this.execute('douyin_next', {}, { expectedVideoId: observedState.video.id });
          if (current?.staleObservation || current?.reasonCode === 'observed-video-changed') {
            const latest = current.state;
            if (current.changed !== false || current.staleObservation !== true || current.reasonCode !== 'observed-video-changed' || current.expectedVideoId !== observedState.video.id || !readyVideo(latest) || latest.video.id === observedState.video.id || latest.video.paused !== false) throw failure('换片前作品变化的回执无法核对，未继续操作或学习。', 'needs_user');
            this.onEvent({ type: 'watch.decision-discarded', action: 'skip', reasonCode: 'observed-video-changed', expectedVideoId: observedState.video.id, currentVideoId: latest.video.id, message: '输入前作品已变化，未执行换片，重新观察当前作品。' });
            continue;
          }
          if (current.changed === false || !readyWork(current.state || current)&&!isLivePreview(current.state||current) || currentWorkId(current.state||current) === observedState.video.id) {
            const settled = await this.settledSwitch(current, observedState.video.id);
            if (settled) {
              // 迟到的换片只能确认当前作品，不据此学习快划偏好。
              current = settled;
              this.save({ lastDecision: null });
              this.onEvent({ type: 'watch.playback-recovered', reasonCode: 'switch-settled' });
              continue;
            }
            const reasonCode = current.reasonCode || (!readyVideo(current.state || current) ? 'autonomous-switch-not-ready' : (current.state || current).video.id === observedState.video.id ? 'autonomous-switch-same-id' : 'autonomous-switch-changed-false');
            this.recordSwitchFailure('douyin_next',{...current,before:current.before||observedState.video,reasonCode},{startedAt:switchStartedAt,expectedVideoId:observedState.video.id,stage:'autonomous-verification'});
            throw failure('未确认切换到另一条就绪作品，已停止自主观看。', 'failed', 'WATCH_SWITCH_UNCONFIRMED');
          }
          if (!skippedReaction && gapTrusted && (viewing?.accepted === true || waited?.accepted === true)) learned = this.behavior(evidenceId, 'skip')?.accepted === true;
        } else if (decision.action === 'search') {
          const found = await this.execute('douyin_search', { query: decision.query });
          const first = (found.state || found).searchResults?.find(item => Number.isSafeInteger(item.index) && item.index >= 0);
          if (!first) throw failure('搜索没有返回可核对的作品，已停止自主观看。');
          current = await this.execute('douyin_open_video', { index: first.index });
        } else if (['like', 'favorite'].includes(decision.action)) {
          try {
            const delivery = await (await this.getReactionService()).react({ action: decision.action, evidenceId, videoId: observedState.video.id }, { signal: this.abort.signal, watchRunId: this.runId });
            this.onEvent({ type: 'watch.reaction', delivery });
            if (delivery.deliveryUncertain) this.onEvent({ type: 'watch.reaction-paused', code: 'REACTION_UNCERTAIN', message: '本次互动结果未确认，暂停后续点赞收藏，继续观看。' });
          } catch (error) {
            if (error.code !== 'REACTION_DISABLED') throw error;
            this.assertAllowed();
            this.reportSkippedReaction(decision.action);
          }
        } else if (decision.action === 'comment') {
          if (freshState.video?.id !== observedState.video.id) throw failure('评论前作品已变化，未发布评论。', 'needs_user');
          const delivery = await this.publishCommentDecision(observation, { evidenceId, videoId: observedState.video.id });
          if (delivery?.deliveryUncertain) throw failure('评论发布结果未确认，请在抖音核对，已停止自主观看。', 'needs_user', 'WATCH_COMMENT_UNCERTAIN');
          if (delivery && !delivery.skipped && delivery.confirmed !== true) throw failure(delivery.reason || '没有确认公开评论发布成功。', 'needs_user', 'WATCH_COMMENT_UNCERTAIN');
        } else if (decision.action === 'share') {
          learned=await this.shareDecision(decision,{evidenceId,videoId:observedState.video.id});
        } else if (decision.action === 'stay') {
          const stayBefore = current, beforeState = freshState;
          if (beforeState.video?.id !== observedState.video.id || beforeState.video.paused !== false) throw failure('停留前作品或播放状态已变化，已停止自主观看，没有学习本次停留。', 'needs_user');
          const stayStartedAt = freshAt;
          this.phase='waiting';this.save({phase:this.phase,pendingRequests:0});await this.delayImpl(decision.seconds * 1000, this.abort.signal); this.assertAllowed();
          current = await this.execute('douyin_status', {}, { allowLoading: true });
          const afterState = current.state || current;
          if (playingWork(afterState) !== `video:${beforeState.video.id}`) {
            current = await this.recoverAfterStay(current, beforeState.video.id);
            this.save({ lastDecision: null });
            this.onEvent({ type: 'watch.playback-recovered', message: '播放状态已恢复，重新观察当前作品。' });
            continue;
          }
          const stayed = this.viewing(evidenceId, stayBefore, current, stayStartedAt, `watch:${this.runId}:stay-view:${randomUUID()}`);
          if (stayed?.accepted === true) learned = this.behavior(evidenceId, 'stay')?.accepted === true;
        }
        if (learned && decision.topics.length) this.personaMemory.updateAgentInterests({ evidenceId, topics: decision.topics, reflection: decision.reflection }, { source: this.source });
        if (['share', 'comment', 'like', 'favorite'].includes(decision.action)) current = await this.execute('douyin_status');
      }
    } catch (error) {
      const reason = this.abort?.signal.aborted ? this.abort.signal.reason || error : error;
      status = reason.watchStatus || 'failed'; lastError = redact(reason.message || String(reason), [this.config.apiKey]);
      lastErrorCode = stopActions.has(reason.code) ? reason.code : null;
    } finally {
      await this.finishRun(status, lastError, lastErrorCode);
    }
    return this.state();
  }
  async finishRun(status, lastError, lastErrorCode = null) {
      this.playbackClosed=true;this.pendingRequests=0;this.phase='idle';clearInterval(this.heartbeat); clearTimeout(this.deadline);
      if (this.shareProgress?.status === 'sharing') this.shareProgress = { ...this.shareProgress, status: 'paused' };
      try{this.videoLimits.settleWatching?.(this.source,{ownerId:this.runId});}catch{}
      try {
        if (this.worker()?.owned) {
          await this.controller.pauseForLimits?.();
          try {
            await this.controller.releaseFinishedWatchMedia?.({ allowUnload: status === 'limited', failedFeed: status === 'failed' });
          } catch { /* 页面回收独立于观看结果。 */ }
        }
      } catch (error) { status = 'failed'; lastError ||= redact(error.message, [this.config.apiKey]); }
      try { for(let attempt=0;;attempt++){try{if(this.worker()?.owned&&this.videoLimits.state().session?.id===this.sessionId)this.videoLimits.endSession?.({explicit:true,reason:'本次自动观看已结束，今日用量继续保留。'});break;}catch(error){if(error.code!=='VIDEO_CONTROL_BUSY'||attempt>=100)throw error;await delay(20);}} } catch(error) {status='failed';lastError ||= redact(error.message,[this.config.apiKey]);}
      try {
        for (let attempt = 0; ; attempt++) {
          try { this.control(() => { const worker = this.worker(); if (worker?.owned) { this.save({ status, lastError, lastErrorCode,phase:'idle',pendingRequests:0,shareProgress:this.shareProgress ?? null }); fs.unlinkSync(this.files.lock); const request = read(this.files.stop, null); if (request?.runId === this.runId) fs.unlinkSync(this.files.stop); } }); break; }
          catch (error) { if (error.code !== 'WATCH_CONTROL_BUSY' || attempt >= 100) throw error; await delay(20); }
        }
      } catch (error) { status = 'failed'; lastError ||= error.message; }
      this.running = false; if (!this.worker()?.owned) this.runId = null;
      try {
        if (!this.reportService && this.personaMemory.stateFile) this.reportService = new DailyReport({ personaMemory: this.personaMemory, now: this.now });
        for (const date of new Set([this.startedDate || day(this.now()), day(this.now())])) {
          const report = await this.reportService?.generate({ date, reason: 'watch-finished' });
          if (report) this.onEvent({ type: 'watch.report', report: { date: report.date, path: report.path, observedCount: report.observedCount } });
        }
      } catch (error) { this.onEvent({ type: 'watch.report_failed', message: error.message || String(error) }); }
      this.onEvent({ type: `watch.${status}`, message: lastError || '自主观看已停止。' });
    return this.state();
  }
  async stop({ explicit = false } = {}) {
    if (!explicit) throw Object.assign(new Error('停止共享自主观看需要用户明确操作。'), { status: 403 });
    const worker = this.worker();
    if (worker?.owned) { this.abort?.abort(failure('用户停止自主观看。', 'stopped')); await this.completion; if (!this.running && this.worker()?.owned) this.control(() => { if (this.worker()?.owned) fs.unlinkSync(this.files.lock); }); }
    else if (worker?.alive) this.control(() => { const current = this.worker(); if (current?.runId === worker.runId) write(this.files.stop, { runId: worker.runId, requestedAt: this.now() }); });
    else if (worker) this.recoverExitedRun();
    return this.state();
  }
  async close() { if (this.worker()?.owned) { this.abort?.abort(failure('本入口已关闭。', 'stopped')); await this.completion; if (!this.running && this.worker()?.owned) this.control(() => { if (this.worker()?.owned) fs.unlinkSync(this.files.lock); }); } if (this.ownsShareService) await this.shareService.close(); if (this.ownsCommentService) await this.commentService.close(); }
}
