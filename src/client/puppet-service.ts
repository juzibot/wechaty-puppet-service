/**
 *   Wechaty Open Source Software - https://github.com/wechaty
 *
 *   @copyright 2016 Huan LI (李卓桓) <https://github.com/huan>, and
 *                   Wechaty Contributors <https://github.com/wechaty>.
 *
 *   Licensed under the Apache License, Version 2.0 (the "License");
 *   you may not use this file except in compliance with the License.
 *   You may obtain a copy of the License at
 *
 *       http://www.apache.org/licenses/LICENSE-2.0
 *
 *   Unless required by applicable law or agreed to in writing, software
 *   distributed under the License is distributed on an "AS IS" BASIS,
 *   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *   See the License for the specific language governing permissions and
 *   limitations under the License.
 *
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import util               from 'util'
import * as PUPPET        from '@juzi/wechaty-puppet'

import type {
  FileBoxInterface,
  FileBox,
}                         from 'file-box'
import { FileBoxType }    from 'file-box'
import {
  StringValue,
  puppet as grpcPuppet,
}                         from '@juzi/wechaty-grpc'

// import type { Subscription }  from 'rxjs'

import {
  millisecondsFromTimestamp,
  millisecondsFromTimestampObject,
}                                     from '../pure-functions/timestamp.js'

import {
  uuidifyFileBoxGrpc,
  normalizeFileBoxUuid,
}                       from '../file-box-helper/mod.js'
import { uploadFileBoxForRun } from '../file-box-helper/uuidify-file-box-grpc.js'
import type { FileBoxStreamSaver } from '../file-box-helper/normalize-filebox.js'
import {
  envVars,
  log,
  NO_LOG_EVENTS,
  VERSION,
}                       from '../config.js'
import {
  EventTypeRev,
}                       from '../event-type-rev.js'
import { packageJson }  from '../package-json.js'

import { GrpcManager }  from './grpc-manager.js'
import { TransportStartAttempt } from './transport-start.js'
import type { TransportStartOptions } from './transport-start.js'
import { settleTransportStop, transportStopTimeout } from './transport-stop.js'
import type { TransportStopOptions, TransportStopReceipt } from './transport-stop.js'
import { RecoveryGate, withRecoveryRequestContext } from './recovery.js'
import type { RecoveryOptions, RecoveryRequestContext, RecoveryState } from './recovery.js'
import { retryLogout } from './logout-retry.js'
import type { LogoutRetryPolicy } from './logout-retry.js'
import { PayloadStore } from './payload-store.js'
import { RoomCacheCoordinator, RoomCacheOperationError } from './room-cache-coordinator.js'
import { OptionalBooleanUnwrapper, OptionalBooleanWrapper, callRecordPbToPayload, channelPayloadToPb, channelPbToPayload, chatHistoryPbToPayload, contactPbToPayload, postPayloadToPb, roomMemberPbToPayload, urlLinkPbToPayload, channelCardPayloadToPb, channelCardPbToPayload, miniProgramPayloadToPb, urlLinkPayloadToPb, locationPayloadToPb, roomPbToPayload, isEventRoomMemberLoadPayload } from '../utils/pb-payload-helper.js'
import { puppetCallMediaTypeToGrpc, grpcCallTypeToPuppetMedia } from '../utils/call-media-mapping.js'
import type { MessageBroadcastTargets } from '@juzi/wechaty-puppet/dist/esm/src/schemas/message.js'
import type { CallInviteWithMediaOptions } from '@juzi/wechaty-puppet/dist/esm/src/schemas/call.js'
import { timeoutPromise } from 'gerror'
import { BooleanIndicator } from 'state-switch'
import type { Contact } from '@juzi/wechaty-puppet/types'

export type PuppetServiceOptions = PUPPET.PuppetOptions & {
  recovery?: RecoveryOptions
  authority?  : string
  tls?: {
    caCert?     : string
    serverName? : string
    /**
     * Huan(202108): only for compatible with old clients/servers
     *  for disabling TLS
     */
    disable? : boolean
  }
}

const ResetLoginTimeout = 30 * 1000
const ResetReadyTimeout = 20 * 1000 // normally ready comes 15 seconds after login
// Lets an accompanying stream error and its own reconnect settle before an ended ordinary stream is reset.
const OrdinaryStreamResetDelay = 3 * 1000
const TRACKED_LISTENER_EVENTS = new Set([ ...Object.keys(PUPPET.types.CHAT_EVENT_DICT), 'ready', 'dong' ])
// Backoff for retrying an SDK-owned write of one event; length is the retry count.
const EVENT_WRITE_RETRY_DELAYS_MS: readonly number[] = [ 100, 500, 2000 ]
// After this many consecutive exhausted writes the store is treated as down: later events get a
// single attempt each until one write succeeds, so a dead store cannot stall the stream.
const EVENT_WRITE_BREAKER_THRESHOLD = 3
const EVENT_TYPE_NAMES = new Map<number, string>(Object.entries(grpcPuppet.EventType).map(([ name, value ]) => [ value as number, name ]))
const WORK_LOGIN_SCAN_TOKEN = /^puppet_work(?:easy|hermit|remora|mate|pro|zen)_/
const CLEAR_EVENT_METADATA: ReadonlyMap<string, undefined> = new Map([
  [ 'lastEventSeq', undefined ], [ 'lastEventTimestamp', undefined ], [ 'accountId', undefined ],
])

interface LoginArrival {
  readonly generation: number
  readonly contactId: string
  readonly timestamp: number
  applied?: boolean
}

interface ScanCorrection {
  readonly contactId: string
  readonly qrcode: string
  readonly created: number
  readonly expires: number
  cleanup?: Promise<void>
  handoff?: LoginArrival
  reported?: boolean
}

// Wechaty projects only contactId/data for logout, and projects SCAN separately.
// Carry trusted origin through its async listener chain, never through wire strings.
type ScanCorrectionContext =
  | { readonly kind: 'correction', readonly contactId: string }
  | {
    readonly kind: 'supplement',
    readonly contactId: string,
    readonly scanCreatedAt: number,
    readonly matchesScan: (qr: string) => boolean,
  }
  | {
    readonly kind: 'scan',
    readonly matches: (qr: string, created: number) => boolean,
    readonly matchesHandoff: (qr: string, created: number) => boolean,
  }

const scanCallbacks = new AsyncLocalStorage<{ owner: symbol, context: ScanCorrectionContext }>()

interface StreamLogout {
  readonly boundary?: ScanCorrection
  supplement?: ScanCorrection
  readonly contactId?: string
  readonly reason?: string
}

function parseEventObject (payload: string): Record<string, unknown> | undefined {
  let value: unknown
  try { value = JSON.parse(payload) } catch { return undefined }
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return undefined }
  return value as Record<string, unknown>
}

function isAccountId (value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function parseStreamLogout (payload: string): StreamLogout | undefined {
  const event = parseEventObject(payload)
  if (!event) { return undefined }
  const { contactId, data } = event
  const reason = typeof data === 'string' ? data : undefined
  if (!Object.prototype.hasOwnProperty.call(event, 'contactId')) { return { reason } }
  return isAccountId(contactId) ? { contactId, reason } : undefined
}

interface ListenerDrain {
  readonly pending: Set<Promise<void>>
}
/** The transport and session a public logout was captured in; it may act only while all of it holds. */
interface LogoutFence {
  readonly manager?: GrpcManager
  readonly generation: number
  readonly epoch: number
  readonly session: number
  readonly loginArrival: LoginArrival | undefined
  readonly retryIntent?: object
}
/** A local logout that still owes its remote Logout RPC. */
interface PendingLogout extends LogoutFence { readonly manager: GrpcManager }
type PuppetEventName = Parameters<PUPPET.Puppet['rawListeners']>[0]

type MessageBatchSendResponse = Awaited<ReturnType<PUPPET.impls.PuppetInterface['messageBatchSendText']>>

type GrpcUnaryMethod<Request, Response> = {
  (request: Request, callback: (error: Error | null, response: Response) => void): unknown,
}

type GrpcBatchResult = {
  getConversationId(): string,
  getError(): string,
  getId(): string,
}

type GrpcBatchResponse<Result extends GrpcBatchResult> = {
  getResultsList(): Result[],
}

function grpcBatchResultsToPayload<Result extends GrpcBatchResult> (
  response: GrpcBatchResponse<Result>,
): MessageBatchSendResponse {
  return {
    results: response.getResultsList().map(result => ({
      conversationId : result.getConversationId(),
      error          : result.getError() || undefined,
      id             : result.getId() || undefined,
    })),
  }
}

class PuppetService extends PUPPET.Puppet {

  static override readonly VERSION = VERSION

  protected _payloadStore: PayloadStore
  private readonly roomCache = new RoomCacheCoordinator()
  private eventQueue: Promise<void> = Promise.resolve()
  private eventEpoch = 0
  private loginArrival?: LoginArrival
  // Includes duplicate arrivals. Recovery's session does not advance in legacy mode.
  private loginGeneration = 0
  private readonly scanCallbackOwner = Symbol('scan callback')
  private eventsBlocked = false
  private checkpointQueue: Promise<void> = Promise.resolve()
  private pendingCheckpointRollback?: ReadonlyMap<string, string | undefined>
  private restartRequested = false
  private startInProgress = false
  private restartPreparation?: Promise<void>
  private eventDrainError?: Error
  private stoppingManager?: GrpcManager
  private startingTask?: Promise<void>
  private transportStart?: TransportStartAttempt
  private stoppingTask?: Promise<void>
  // Held from the moment stopService() detaches `_grpcManager` until it finishes stopping it.
  private detachingManager?: GrpcManager
  // Managers whose local release failed, however the stop was requested; stopWithReceipt() retries every one.
  private readonly pendingReleases = new Set<GrpcManager>()
  private readonly stopReceipts = new WeakMap<GrpcManager, Promise<TransportStopReceipt>>()
  private readonly sdkLifecycleTasks = new Set<Promise<void>>()
  private authenticationQueue: Promise<void> = Promise.resolve()
  private authenticationGeneration = 0
  private listenerDrain: ListenerDrain = { pending: new Set() }

  private timeoutMilliseconds: number
  private readonly recovery: RecoveryGate
  protected readonly recoveryReconnectDelayMs: number = 1000
  private recoveryTimer?: NodeJS.Timeout
  private inactivityTimer?: NodeJS.Timeout
  private ordinaryStreamResetTimer?: NodeJS.Timeout
  private recoveryStopped = true
  private recoveryProcessedSeq = 0
  // A skipped event whose cursor could not be written; restart preparation must commit it.
  private uncommittedCheckpoint?: { seq: number, timestamp: string, manager: GrpcManager }
  // Account state last received on the current event epoch (null after LOGOUT); a new epoch
  // (reconnect, reset, switch) starts unknown and falls back to the processed state.
  private arrivedAccount?: { epoch: number, contactId: string | null, correction?: ScanCorrection }
  // Epoch in which this stream's replay barrier arrived (Work sends one per stream). A switch
  // carries it into the new epoch; a new stream starts a new epoch without it.
  private barrierArrivedEpoch?: number
  private endpointReplacement?: { old: GrpcManager, sealed: boolean, cancel: () => void, oldLost: boolean, oldError?: unknown }
  private lastAuthenticatedAccount?: string
  private lastLoginTimestamp = 0
  // Set between a public logout's own session fence and the settlement of the Logout RPC it owes.
  private pendingLogout?: PendingLogout
  private logoutRetryIntent?: object
  private retryingLogout?: { current(): boolean, confirmed: boolean }
  private readonly retiredManagers = new Set<GrpcManager>()

  get recoveryState (): RecoveryState { return this.recovery.state }

  get replacingEndpoint (): boolean { return this.endpointReplacement !== undefined }

  cancelEndpointReplacement (): void { this.endpointReplacement?.cancel() }

  /** Replace only this running object's transport; never send remote Start/Stop. */
  async replaceEndpoint (
    endpoint: string,
    options: { deadline: number, beforePublish?: () => Promise<void>, assertCurrent?: () => void, assertPublishable?: () => void },
  ): Promise<void> {
    if (!endpoint || !Number.isFinite(options.deadline) || options.deadline <= Date.now()) {
      throw new Error('Invalid endpoint replacement deadline or address')
    }
    const old = this._grpcManager
    const accountId = this.isLoggedIn ? this.currentUserId : this.lastAuthenticatedAccount
    if (!old || this.stoppingTask || this.startInProgress || this.restartRequested || !accountId) {
      throw new Error('Endpoint replacement requires an authenticated running transport')
    }
    if (this.endpointReplacement) { throw new Error('Endpoint replacement already pending') }
    const generation = this.authenticationGeneration
    const candidate = new GrpcManager({ ...this.options, endpoint }, this.recovery)
    if (candidate.endpoint !== endpoint) { throw new Error('Endpoint is overridden by process configuration') }
    let failure: Error | undefined
    let rejectFailure!: (error: Error) => void
    const failed = new Promise<never>((_resolve, reject): void => { rejectFailure = reject })
    void failed.catch(() => undefined)
    const fail = (error: Error): void => {
      if (failure) { return }
      failure = error
      rejectFailure(error)
      candidate.abortStartup()
    }
    const operation: NonNullable<PuppetService['endpointReplacement']> = { old, sealed: false, oldLost: false, cancel: (): void => { fail(new Error('Endpoint replacement cancelled')) } }
    this.endpointReplacement = operation
    const check = (): void => {
      if (failure) { throw failure }
      if (this.endpointReplacement !== operation || this._grpcManager !== old || this.stoppingTask || this.restartRequested) {
        throw new Error('Endpoint replacement superseded')
      }
      if (generation !== this.authenticationGeneration) { throw new Error('Endpoint replacement superseded') }
      if (Date.now() >= options.deadline) { throw new Error('Endpoint replacement deadline exceeded') }
      options.assertCurrent?.()
    }
    const wait = async <T>(promise: Promise<T>): Promise<T> => {
      const result = await Promise.race([ promise, failed ]); check(); return result
    }
    const buffer: grpcPuppet.EventResponse[] = []
    let bytes = 0
    let login = false
    let ready = false
    // A recovery-enabled consumer only trusts B after B's own same-account replay barrier.
    let barrier = !this.recovery.enabled
    let maxSeq = 0
    const seen = new Set<number>()
    let resolveReady!: () => void
    const handshake = new Promise<void>(resolve => { resolveReady = resolve })
    const onData = (event: grpcPuppet.EventResponse): void => {
      if (failure) { return }
      const seq = event.getSeq()
      if (seq > 0 && seen.has(seq)) { return }
      bytes += Buffer.byteLength(event.getPayload())
      if (buffer.length >= 4096 || bytes > 8 * 1024 * 1024) { fail(new Error('Endpoint candidate buffer exceeded')); return }
      if (seq > 0) { seen.add(seq); maxSeq = Math.max(maxSeq, seq) }
      buffer.push(event)
      try {
        if (event.getType() === grpcPuppet.EventType.EVENT_TYPE_LOGIN) {
          if ((JSON.parse(event.getPayload()) as { contactId?: string }).contactId !== accountId) {
            fail(new Error('Endpoint candidate account mismatch')); return
          }
          login = true
        }
        if (event.getType() === grpcPuppet.EventType.EVENT_TYPE_READY) { ready = true }
        if (event.getType() === grpcPuppet.EventType.EVENT_TYPE_LOGOUT) { fail(new Error('Endpoint candidate logged out')); return }
        if (event.getType() === grpcPuppet.EventType.EVENT_TYPE_REPLAY_COMPLETE && this.recovery.enabled) {
          const value = JSON.parse(event.getPayload()) as { accountId?: unknown, throughSeq?: unknown } | null
          if (!login || seq !== 0 || value?.accountId !== accountId || typeof value.throughSeq !== 'number'
            || !Number.isSafeInteger(value.throughSeq) || value.throughSeq < 0 || value.throughSeq > maxSeq) {
            fail(new Error('Endpoint candidate replay barrier invalid')); return
          }
          barrier = true
        }
        if (login && ready && barrier) { resolveReady() }
      } catch { fail(new Error('Invalid endpoint candidate login or replay barrier')) }
    }
    const onError = (): void => { fail(new Error('Endpoint candidate stream failed')) }
    candidate.on('data', onData).on('error', onError).on('end', onError).on('cancel', onError)
    const timer = setTimeout((): void => { fail(new Error('Endpoint replacement deadline exceeded')) }, options.deadline - Date.now())
    let published = false
    let rollbackStreamFailed = false
    let previousCursor: ReadonlyMap<string, string | undefined> | undefined
    try {
      check()
      if (old.endpoint === endpoint) {
        await wait(options.beforePublish?.() ?? Promise.resolve())
        return
      }
      await wait(candidate.initClient())
      // Sequence numbers belong to one server. Never hand the source cursor to B.
      await wait(candidate.startStream(undefined, accountId))
      await wait(handshake)
      operation.sealed = true
      this.stopHealthCheck()
      if (this.recoveryTimer) { operation.oldLost = true }
      clearTimeout(this.recoveryTimer); clearTimeout(this.inactivityTimer); this.recoveryTimer = undefined
      old.stopStream({ throwOnError: true })
      // Do not suspend/increment epoch: already accepted workers must still run.
      await wait(this.eventQueue)
      do {
        await wait(this.waitForSdkLifecycle())
        await wait(this.waitForListeners(this.listenerDrain))
      } while (this.sdkLifecycleTasks.size || this.listenerDrain.pending.size)
      await wait(this.checkpointQueue)
      if (this.eventDrainError) { throw this.eventDrainError }
      previousCursor = new Map([
        [ 'lastEventSeq', await wait(Promise.resolve(this._payloadStore.miscellaneous?.get('lastEventSeq'))) ],
        [ 'lastEventTimestamp', await wait(Promise.resolve(this._payloadStore.miscellaneous?.get('lastEventTimestamp'))) ],
      ])
      await wait(this.withEventCheckpoint(async (): Promise<void> => {
        await this.writeEventMetadata(new Map([ [ 'lastEventSeq', '0' ], [ 'lastEventTimestamp', String(Date.now()) ] ]), this.eventEpoch)
      }))
      await wait(options.beforePublish?.() ?? Promise.resolve())
      check()
      options.assertPublishable?.()
      candidate.off('data', onData).off('error', onError).off('end', onError).off('cancel', onError)
      this.eventEpoch++
      this.eventsBlocked = false
      this.recoveryProcessedSeq = 0
      // Sequences belong to each server: a cursor still owed to the old one must not be written now.
      this.uncommittedCheckpoint = undefined
      this._grpcManager = candidate
      this.options.endpoint = endpoint
      this.fileBoxBinding.retired = true
      this.retiredFileBoxes.add(this.FileBoxUuid)
      this.FileBoxUuid = this.transportFileBox()
      this.bridgeGrpcEventStream(candidate)
      this.endpointReplacement = undefined
      published = true
      // Retire A before B's buffered LOGIN/READY/REPLAY_COMPLETE can open the shared recovery gate,
      // so calls still queued for A end locally instead of being submitted to A.
      this.retiredManagers.add(old)
      void old.retire().finally((): void => { this.retiredManagers.delete(old) })
      for (const event of buffer) { candidate.emit('data', event) }
      this.startHealthCheck()
      this.touchRecoveryStream()
    } catch (error) {
      candidate.abortStartup()
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Stop and restart state can change while the awaited replacement is pending.
      if (this._grpcManager === old && this.endpointReplacement === operation && generation === this.authenticationGeneration && !this.stoppingTask && !this.restartRequested) {
        if (previousCursor) { await this.withEventCheckpoint(async (): Promise<void> => this.restoreEventMetadata(previousCursor!)) }
        // With recovery, a stream lost before sealing is handed to requestRecovery in finally.
        if (operation.sealed && !(operation.oldLost && this.recovery.enabled)) {
          // Reopen the old stream only while the original running object still owns it.
          const position = await this.eventResumePosition()
          if (this._grpcManager === old && this.endpointReplacement === operation && generation === this.authenticationGeneration) {
            try {
              await old.startStream(position.lastEventSeq, position.accountId)
            } catch (rollbackError) {
              // A failed reopen belongs to recovery, not the refused replacement's result.
              rollbackStreamFailed = true
              operation.oldLost = true
              operation.oldError = rollbackError
            }
          }
        }
      }
      throw error
    } finally {
      clearTimeout(timer)
      if (this.endpointReplacement === operation) {
        this.endpointReplacement = undefined
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Stop and restart state can change while rollback awaits the old stream.
        if (!published && this._grpcManager === old && generation === this.authenticationGeneration && !this.stoppingTask && !this.restartRequested) {
          if (operation.sealed) { this.startHealthCheck() }
          // A failed replacement hands any old-stream loss seen meanwhile back to the normal path.
          if (operation.oldLost && this.recovery.enabled) {
            this.requestRecovery(old)
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- The awaited rollback can set rollbackStreamFailed.
          } else if (operation.oldLost && (!operation.sealed || rollbackStreamFailed) && operation.oldError !== undefined) {
            this.emit('error', operation.oldError)
          } else { this.touchRecoveryStream() }
        }
      }
    }
  }

  override emit = function (this: PuppetService, event: string | symbol, ...args: unknown[]): boolean {
    if (typeof event !== 'string' || !TRACKED_LISTENER_EVENTS.has(event)) { return PUPPET.Puppet.prototype.emit.call(this, event, ...args) }
    const drain = this.listenerDrain
    // rawListeners preserves once wrappers, registration order and EventEmitter's snapshot semantics.
    const listeners = this.rawListeners(event as PuppetEventName)
    // Every listener runs even if an earlier one throws (SDK store hooks come first and must not
    // be skipped by a Bot listener). The first throw then propagates: the event worker skips the
    // event and reports it.
    let failure: { error: unknown } | undefined
    for (const listener of listeners) {
      try {
        const result: unknown = Reflect.apply(listener, this, args)
        if (result !== null && (typeof result === 'object' || typeof result === 'function')
          && typeof Reflect.get(result, 'then') === 'function') {
          this.trackListenerPromise(Promise.resolve(result), drain)
        }
      } catch (error) { failure ??= { error } }
    }
    if (failure) { throw failure.error }
    return listeners.length > 0
  }

  private trackListenerPromise (promise: Promise<unknown>, drain: ListenerDrain): void {
    const task = promise.then((): undefined => undefined, (error: unknown): undefined => {
      this.log.error('PuppetService', 'async puppet listener failed: %s', error)
      return undefined
    }).finally((): void => { drain.pending.delete(task) })
    drain.pending.add(task)
  }

  private async waitForListeners (drain: ListenerDrain): Promise<void> {
    while (drain.pending.size) { await Promise.all([ ...drain.pending ]) }
  }

  private get eventMetadataEnabled (): boolean {
    return this.recovery.enabled || !envVars.WECHATY_PUPPET_SERVICE_DISABLE_EVENT_CACHE()
  }

  withRecoveryRequestContext<Result> (context: RecoveryRequestContext, operation: () => Result): Result {
    return withRecoveryRequestContext(context, operation)
  }

  protected _grpcManager?: GrpcManager
  get grpcManager (): GrpcManager {
    if (!this._grpcManager) {
      this.emit('error', 'no grpc manager')
      throw new Error('no grpc manager')
    }
    return this._grpcManager
  }

  /**
   * UUIDify:
   *  We need to clone a FileBox
   *  to set uuid loader/saver with this grpc client
   */
  protected FileBoxUuid: typeof FileBox
  private fileBoxBinding = { retired: false }
  private readonly retiredFileBoxes = new WeakSet<object>()

  // UUIDs are server-local: a box minted before an endpoint replacement must not resolve on B.
  private transportFileBox (): typeof FileBox {
    const binding = this.fileBoxBinding = { retired: false }
    return uuidifyFileBoxGrpc((): grpcPuppet.PuppetClient => {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- The retained binding can be retired through fileBoxBinding before this callback runs.
      if (binding.retired) { throw new Error('FileBox UUID belongs to a replaced transport') }
      return this.grpcManager.client
    })
  }

  constructor (
    public override options: PuppetServiceOptions = {},
  ) {
    super(options)
    this.recovery = new RecoveryGate(options.recovery, (): void => {
      if (this.restartRequested) { return }
      this.stopRecovery('Recovery budget exhausted')
      this.reportStreamError(new Error('Recovery budget exhausted'))
    }, (): boolean => {
      if (this.restartRequested || this.recoveryStopped || !this._grpcManager) { return false }
      this.requestRecovery(this._grpcManager)
      return this.recovery.state.status === 'recovering'
    })
    this._payloadStore = new PayloadStore({
      token  : envVars.WECHATY_PUPPET_SERVICE_TOKEN(this.options.token),
      logger : this.options.logger,
      recoveryCursor: this.recovery.enabled,
    })

    this.hookPayloadStore()

    this.FileBoxUuid = this.transportFileBox()
    this.timeoutMilliseconds = (options.timeoutSeconds || 2) * 1000 * 60 // 2 hours default, 4 hours for xiaoju-bot

    this.reconnectIndicator = new BooleanIndicator()
    this.reconnectIndicator.value(false)
  }

  protected async serializeFileBox (fileBox: FileBoxInterface, saveStream?: FileBoxStreamSaver): Promise<string> {
    /**
     * 1. if the fileBox is one of type `Url`, `QRCode`, `Uuid`, etc,
     *  then it can be serialized by `fileBox.toString()`
     * 2. if the fileBox is one of type `Stream`, `Buffer`, `File`, etc,
     *  then it need to be convert to type `Uuid`
     *  before serialized by `fileBox.toString()`
     */
    const files = this.fileBoxSerializer(saveStream)
    const serialized = await files.serialize(fileBox)
    files.assertCurrent()
    return serialized
  }

  /**
   * Server UUIDs belong to the server that issued them. One request serializes every box with the
   * FileBox class current when it started and remembers whether any serialized box is a server UUID
   * (uploaded now or passed through as is). `assertCurrent()` runs right before the send, so a request
   * carrying UUIDs of a transport replaced meanwhile is refused instead of sending (or mixing) them.
   * URL and QRCode boxes are portable and never bind the request.
   */
  private fileBoxSerializer (saveStream?: FileBoxStreamSaver): { serialize: (fileBox: FileBoxInterface) => Promise<string>, assertCurrent: () => void } {
    const Box = this.FileBoxUuid
    let owned = false
    return {
      serialize: async (fileBox: FileBoxInterface): Promise<string> => {
        if (fileBox.type === FileBoxType.Uuid && this.retiredFileBoxes.has(fileBox.constructor)) {
          throw new Error('FileBox UUID belongs to a replaced transport')
        }
        const normalizedFileBox = await normalizeFileBoxUuid(Box, saveStream)(fileBox)
        if (normalizedFileBox.type === FileBoxType.Uuid) { owned = true }
        return JSON.stringify(normalizedFileBox)
      },
      assertCurrent: (): void => {
        if (owned && Box !== this.FileBoxUuid) { throw new Error('FileBox UUID belongs to a replaced transport') }
      },
    }
  }

  private async grpcUnary<Request, Response> (
    method  : GrpcUnaryMethod<Request, Response>,
    request : Request,
  ): Promise<Response> {
    const promisified = util.promisify(
      method.bind(this.grpcManager.client),
    ) as (request: Request) => Promise<Response>

    return promisified(request)
  }

  override name () {
    return packageJson.name || 'wechaty-puppet-service'
  }

  override version () {
    return packageJson.version || '0.0.0'
  }

  /** May be armed before start(). Confirms transport Start only, never login/readiness. */
  waitForTransportStart (options: TransportStartOptions): Promise<void> {
    if (!this.transportStart || (this.transportStart.failed && !this.startingTask)) {
      this.transportStart = new TransportStartAttempt()
    }
    return this.transportStart.wait(options)
  }

  override async onStart (): Promise<void> {
    if (this.stoppingTask) { await this.stoppingTask }
    if (this.startingTask) { return this.startingTask }
    if (this._grpcManager) { await this.onStop(); return this.onStart() }
    const attempt = this.transportStart ??= new TransportStartAttempt()
    const task = this.startTransport(attempt)
    this.startingTask = task
    try { await task } finally {
      if (this.startingTask === task) { this.startingTask = undefined; this.startInProgress = false }
    }
  }

  private async startTransport (attempt: TransportStartAttempt): Promise<void> {
    try {
      if (attempt.failed) { await attempt.completed() }
      await Promise.race([ this.startService(attempt), attempt.completed() ])
      if (attempt.failed) { await attempt.completed() }
      attempt.succeed()
    } catch (error) {
      attempt.fail(error instanceof Error ? error : new Error(String(error)))
      const manager = this._grpcManager
      this.stopRecovery('Initial transport start failed', false)
      this.suspendEventProcessing()
      this.stopHealthCheck()
      this._grpcManager = undefined
      try { manager?.abortStartup() } catch (cleanupError) { this.reportStreamError(cleanupError) }
      throw error
    }
  }

  private async startService (attempt: TransportStartAttempt): Promise<void> {
    this.authenticationGeneration++
    this.lastAuthenticatedAccount = undefined
    this.log.verbose('PuppetService', 'onStart()')
    this.startInProgress = true

    this.waitingForLogin = false
    this.waitingForReady = false
    this.suspendEventProcessing()
    this.restartRequested = false
    this.restartPreparation = undefined
    this.eventDrainError = undefined
    this.uncommittedCheckpoint = undefined
    this.listenerDrain = { pending: new Set() }
    this.eventsBlocked = false

    // Still-unreleased managers stay tracked: a later stopWithReceipt() reports and retries them too.
    this.retryPendingReleases()

    this.log.info('PuppetService', 'start() instanciating GrpcManager ...')
    const grpcManager = new GrpcManager(this.options, this.recovery)
    this.log.info('PuppetService', 'start() instanciating GrpcManager ... done')

    /**
     * Huan(202108): when we started the event stream,
     *  the `this.grpc` need to be available for all listeners.
     */
    this._grpcManager = grpcManager

    this.log.info('PuppetService', 'start() setting up bridge grpc event stream ...')
    this.bridgeGrpcEventStream(grpcManager)
    this.log.info('PuppetService', 'start() setting up bridge grpc event stream ... done')

    this.log.info('PuppetService', 'start() starting grpc manager...')
    const { lastEventSeq, accountId } = await this.eventResumePosition()
    if (grpcManager !== this._grpcManager) { throw new Error('Transport start superseded') }
    if (attempt.failed) { await attempt.completed() }
    if (this.isPreparingForRestart()) { throw new Error('Start interrupted by restart preparation') }
    this.recoveryStopped = false
    this.recovery.begin(accountId, true)
    this.recoveryProcessedSeq = Number(lastEventSeq ?? 0)
    this.touchRecoveryStream()
    // Building a transport belongs to no event: a stop() issued from a listener has already
    // advanced the epoch that listener's context is checked against, so inheriting it would
    // refuse the new Event stream and Start, exactly as onStop() detaches its own Stop.
    await this.recovery.runDetached(async (): Promise<void> => grpcManager.start(lastEventSeq, accountId))
    if (grpcManager !== this._grpcManager) { throw new Error('Transport start superseded') }
    if (attempt.failed) { await attempt.completed() }
    if (this.isPreparingForRestart()) { throw new Error('Start interrupted by restart preparation') }
    this.log.info('PuppetService', 'start() starting grpc manager... done')

    this.log.info('PuppetService', 'start healthCheck')
    this.startHealthCheck()

    this.log.info('PuppetService', 'onStart() ... done')
    this.startInProgress = false
  }

  /** Stops event intake, not business RPCs. Deadline is absolute Unix milliseconds.
   * Awaits store writes; it does not promise fsync or await async application listeners.
   */
  async prepareForRestart (options: { deadline: number }): Promise<void> {
    if (!Number.isFinite(options.deadline)) { throw new RangeError('Restart deadline must be finite') }
    if (options.deadline <= Date.now()) { throw new Error('Restart preparation deadline exceeded') }
    if (!this.restartPreparation) {
      this.restartRequested = true
      this.transportStart?.fail(new Error('Transport start interrupted by restart preparation'))
      this.restartPreparation = this.drainForRestart()
    }
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_resolve, reject): void => {
      const check = (): void => {
        const remaining = options.deadline - Date.now()
        if (remaining <= 0) { reject(new Error('Restart preparation deadline exceeded')); return }
        timer = setTimeout(check, Math.min(remaining, 2_147_483_647))
      }
      check()
    })
    try { await Promise.race([ this.restartPreparation, deadline ]) } finally { clearTimeout(timer) }
  }

  private async drainForRestart (): Promise<void> {
    this.recovery.stopAdmissionRetries()
    const manager = this._grpcManager
    const epoch = this.eventEpoch
    const queue = this.eventQueue
    const listeners = this.listenerDrain
    const interrupted = this.startInProgress || this.eventsBlocked || this.reconnectIndicator.value()
      || (this.recovery.enabled && this.recovery.state.status !== 'ready')
    this.recoveryStopped = true
    clearTimeout(this.recoveryTimer)
    clearTimeout(this.inactivityTimer)
    this.recoveryTimer = undefined
    this.cancelOrdinaryStreamReset()
    this.stopHealthCheck()
    if (!manager) { throw new Error('Cannot prepare restart without a grpc manager') }
    manager.stopStream({ throwOnError: true, preventRestart: true })
    if (interrupted) { throw new Error('Cannot prepare restart during recovery or suspended event processing') }
    await queue
    do {
      await this.waitForSdkLifecycle()
      await this.waitForListeners(listeners)
    } while (this.sdkLifecycleTasks.size || listeners.pending.size)
    await this.checkpointQueue
    // Settles a rollback left by a failed write; failing here fails preparation below.
    await this.withEventCheckpoint(async (): Promise<void> => {}).catch((): void => {})
    await this.commitSkippedCheckpoint()
    if (this.eventDrainError) { throw this.eventDrainError }
    if (epoch !== this.eventEpoch || manager !== this._grpcManager) { throw new Error('Restart preparation superseded') }
    if (this.eventMetadataEnabled && !this._payloadStore.miscellaneous) { throw new Error('Event cursor storage is unavailable') }
    if (this.pendingCheckpointRollback) { throw new Error('Event checkpoint rollback is incomplete') }
  }

  /**
   * A skipped event's cursor must be durable before handing over, or the next process would
   * replay events this one already delivered. Listener failures never reach here.
   */
  private async commitSkippedCheckpoint (): Promise<void> {
    const pending = this.uncommittedCheckpoint
    if (!pending) { return }
    if (pending.manager !== this._grpcManager) { this.uncommittedCheckpoint = undefined; return }
    await this.withEventCheckpoint(async (): Promise<void> => {
      const lastEventSeq = await this._payloadStore.miscellaneous?.get('lastEventSeq')
      if (lastEventSeq && pending.seq <= Number(lastEventSeq)) { return }
      await this.writeEventMetadata(new Map([
        [ 'lastEventTimestamp', pending.timestamp ], [ 'lastEventSeq', String(pending.seq) ],
      ]))
    })
    if (this.uncommittedCheckpoint === pending) { this.uncommittedCheckpoint = undefined }
  }

  private isPreparingForRestart (): boolean { return this.restartRequested }

  override async onStop (): Promise<void> {
    this.cancelEndpointReplacement()
    if (this.stoppingTask) { return this.stoppingTask }
    const task = this.stopService()
    this.stoppingTask = task
    try { await task } finally {
      if (this.stoppingTask === task) { this.stoppingTask = undefined }
    }
  }

  private async stopService (): Promise<void> {
    this.authenticationGeneration++
    this.lastAuthenticatedAccount = undefined
    for (const retired of this.retiredManagers) { retired.abortStartup() }
    this.retiredManagers.clear()
    this.log.info('PuppetService', 'onStop()')
    this.transportStart?.fail(new Error('Transport start interrupted by stop'))
    this.transportStart = undefined
    const grpcManager = this._grpcManager
    const starting = this.startingTask
    this.stopRecovery('Puppet stopped')
    this.suspendEventProcessing()
    this.cancelOrdinaryStreamReset()
    this.stopHealthCheck()
    grpcManager?.cancelLifecycleCalls()
    try { grpcManager?.stopStream({ preventRestart: true }) } catch (error) {
      this.reportStreamError(error)
    }
    this.detachingManager = grpcManager
    this._grpcManager = undefined
    try {
      // A force-released manager never sends Stop, so a drain that cannot finish must not keep this stop pending.
      await this.unlessAbandoned(grpcManager, this.checkpointQueue)
      if (starting) {
        try { await this.unlessAbandoned(grpcManager, starting) } catch (error) { this.log.warn('PuppetService', 'stopped startup failed: %s', error) }
      }
      await this.unlessAbandoned(grpcManager, this.waitForSdkLifecycle())

      if (grpcManager) {
        this.log.info('PuppetService', 'onStop() stopping grpc manager ...')
        this.stoppingManager = grpcManager
        try {
          await this.recovery.runDetached(async (): Promise<void> => grpcManager.stop())
        } finally { this.stoppingManager = undefined }
        this.log.info('PuppetService', 'onStop() stopping grpc manager ... done')
      }
    } finally {
      if (this.detachingManager === grpcManager) { this.detachingManager = undefined }
      this.trackIfUnreleased(grpcManager)
    }

    this.log.info('PuppetService', 'onStop() ... done')
  }

  private async unlessAbandoned (manager: GrpcManager | undefined, operation: Promise<unknown>): Promise<void> {
    if (!manager) { await operation; return }
    await Promise.race([ operation, manager.abandonedSignal ])
  }

  /**
   * Stops the transport and reports whether it was released locally, from the manager's own
   * records. Never rejects; resolves within the timeout, after which the SDK releases it itself.
   */
  stopWithReceipt (options: TransportStopOptions = {}): Promise<TransportStopReceipt> {
    const manager = this._grpcManager ?? this.detachingManager
    const timeout = transportStopTimeout(options)
    if (!manager) { return this.receiptForPendingReleases(timeout) }
    const existing = this.stopReceipts.get(manager)
    if (existing) { return existing }
    const receipt = this.settleStopReceipt(manager, timeout)
    this.stopReceipts.set(manager, receipt)
    return receipt
  }

  private async settleStopReceipt (manager: GrpcManager, timeoutMilliseconds: number): Promise<TransportStopReceipt> {
    const receipt = await settleTransportStop(manager, this.stopForReceipt(manager), timeoutMilliseconds)
    if (receipt.released) {
      this.pendingReleases.delete(manager)
    } else {
      this.pendingReleases.add(manager)
      this.stopReceipts.delete(manager)
    }
    // Earlier managers that never released must not be hidden behind this one's success.
    const others = await this.receiptForPendingReleases(timeoutMilliseconds, manager)
    return others.released ? receipt : { ...receipt, released: false, releaseError: receipt.releaseError ?? others.releaseError }
  }

  /** No live manager: report whatever earlier stops left unreleased, retrying each one. */
  private async receiptForPendingReleases (timeoutMilliseconds: number, except?: GrpcManager): Promise<TransportStopReceipt> {
    let failure: TransportStopReceipt | undefined
    let released: TransportStopReceipt | undefined
    for (const manager of [ ...this.pendingReleases ].filter(candidate => candidate !== except)) {
      const receipt = await settleTransportStop(manager, undefined, timeoutMilliseconds)
      if (receipt.released) { this.pendingReleases.delete(manager); released ??= receipt } else { failure ??= receipt }
    }
    return failure ?? released ?? { released: true, serverAcked: false, forced: false }
  }

  private trackIfUnreleased (manager: GrpcManager | undefined): void {
    if (manager && !manager.releaseState().released) { this.pendingReleases.add(manager) }
  }

  private retryPendingReleases (): void {
    for (const manager of [ ...this.pendingReleases ]) {
      if (manager.forceRelease().released) { this.pendingReleases.delete(manager) }
    }
    if (this.pendingReleases.size) {
      this.log.warn('PuppetService', 'start() could not release %d previous transport(s); they stay tracked for stopWithReceipt()', this.pendingReleases.size)
    }
  }

  private async stopForReceipt (manager: GrpcManager): Promise<void> {
    // A later turn lets a stop() that is calling this from a synchronous listener publish stoppingTask first.
    await Promise.resolve()
    const inProgress = this.stoppingTask
    await this.runStopQuietly(inProgress)
    // The reused stop may have belonged to an earlier manager while a start installed this one.
    if (inProgress && manager === this._grpcManager) { await this.runStopQuietly(undefined) }
  }

  private async runStopQuietly (inProgress: Promise<void> | undefined): Promise<void> {
    try {
      // An already inactive FSM would skip onStop() and leave an attached manager running.
      await (inProgress ?? (this.state.inactive() === true ? this.onStop() : this.stop()))
    } catch (error) {
      this.log.warn('PuppetService', 'stopWithReceipt() stop failed: %s', error)
    }
  }

  /** Every task is drained; a failure fails restart preparation unless `retainForDrain` is false. */
  private trackSdkLifecycle (operation: () => void | Promise<void>, retainForDrain = true): Promise<void> {
    const drain = this.listenerDrain
    // Keep the event worker free to process READY/barriers required by lifecycle RPCs.
    const result = Promise.resolve().then(operation)
    const task = result.catch((error: unknown): void => {
      if (drain === this.listenerDrain && retainForDrain) {
        this.eventDrainError ??= error instanceof Error ? error : new Error(String(error))
      }
      this.log.error('PuppetService', 'SDK lifecycle task failed: %s', error)
    }).finally((): void => { this.sdkLifecycleTasks.delete(task) })
    this.sdkLifecycleTasks.add(task)
    return result
  }

  private enqueueAuthentication (epoch: number, operation: () => Promise<void>, eventBound = true): Promise<void> {
    const manager = this._grpcManager
    const generation = this.authenticationGeneration
    const task = this.authenticationQueue.then(async (): Promise<void> => {
      if (generation !== this.authenticationGeneration || manager !== this._grpcManager) { return }
      if (eventBound && !this.isEventEpochCurrent(epoch)) { return }
      await operation()
      return undefined
    })
    // The awaiting caller handles the failure: the event worker skips the event, a public
    // logout() rejects. Only local transitions serialize here.
    void this.trackSdkLifecycle((): Promise<void> => task, false)
    // Store hooks and RPCs may need later events and must not join this queue.
    this.authenticationQueue = task.catch((): void => {})
    return task
  }

  private async acceptLogin (contactId: string, epoch: number, session: number, arrival?: LoginArrival): Promise<void> {
    // A LOGOUT (or switch) that arrived meanwhile ended the session this LOGIN belongs to; it must
    // not then open the gate or log in. Checked again after every await.
    const current = (): boolean => this.isEventEpochCurrent(epoch)
      && (!this.recovery.enabled || this.recovery.session === session)
      && (!arrival || arrival.generation === this.loginGeneration)
    await this.enqueueAuthentication(epoch, async (): Promise<void> => {
      if (!current()) { return }
      // A LOGIN is never refused: earlier failures belong to restart preparation, and an account
      // change ends the previous session locally before this one starts.
      if (typeof contactId !== 'string' || !contactId) { throw new Error('Invalid LOGIN account') }
      if (this.isLoggedIn && this.currentUserId !== contactId) {
        this.log.warn('PuppetService', 'LOGIN %s replaces %s without LOGOUT; logging out locally first', contactId, this.currentUserId)
        this.cancelEndpointReplacement()
        try {
          // The synthetic event belongs to A, not to the LOGIN B currently being processed.
          await this.recovery.runEvent((): boolean => false, async (): Promise<void> => this.logoutBase(`Replaced by ${contactId}`))
        } catch (error) {
          // A's session is over locally either way; B must still log in.
          this.reportStreamError(error)
        }
        if (!current()) { return }
      }
      // Also re-run when already logged in: a store that failed to record this account earlier
      // would otherwise make every reconnect look like an account switch.
      if (!await this.storeLoginAccount(contactId, epoch) || !current()) { return }
      if (arrival) { arrival.applied = true }
      if (this.isLoggedIn) {
        if (this.recovery.enabled) { this.admitRecoveryLogin(contactId) }
        this.lastAuthenticatedAccount = contactId
        this.log.info('PuppetService', 'LOGIN %s ignored: same account is already logged in', contactId)
        return
      }
      if (this.recovery.enabled) { this.admitRecoveryLogin(contactId) }
      this.lastAuthenticatedAccount = contactId
      this.lastLoginTimestamp = arrival?.timestamp ?? Date.now()
      this.login(contactId)
    })
  }

  /**
   * An account switch discards everything still pending for the previous account (product rule:
   * its unreported events may be dropped). On arrival of a LOGIN naming another account than the
   * last one seen, the event epoch advances: queued events of the old account never run, its
   * listeners' later requests are superseded, and its gate session is fenced. The LOGIN itself
   * starts the new epoch, so it and everything after it belong to the new account only.
   * LOGOUT then LOGIN is not an epoch switch. An unprocessed same-account LOGOUT is superseded;
   * an unprocessed logout of a different account can still deliver its original reason locally.
   */
  private switchOnArrival (contactId: string): void {
    this.loginArrival = { contactId, timestamp: Date.now(), generation: this.loginGeneration }
    // After a LOGOUT (seen here, or already processed) no account is current: never a switch.
    const seen = this.arrivedAccount?.epoch === this.eventEpoch ? this.arrivedAccount : undefined
    // A replay compares with the account it is replaying (it may lag the login if the cursor store
    // failed); otherwise with the logged-in account.
    const replayAccount = this.recovery.state.status === 'recovering' ? this.recovery.account : undefined
    const previous = seen ? seen.contactId : replayAccount ?? (this.isLoggedIn ? this.currentUserId : undefined)
    if (previous && previous !== contactId) {
      this.log.warn('PuppetService', 'LOGIN %s replaces %s: discarding events still pending for %s', contactId, previous, previous)
      // Queued old-account workers stay chained (restart drain still awaits them) but see a
      // stale epoch and return without running.
      const barrierArrived = this.barrierArrivedEpoch === this.eventEpoch
      this.eventEpoch++
      if (barrierArrived) { this.barrierArrivedEpoch = this.eventEpoch }
      // A reconnect waiting for its handshake follows the new account's LOGIN/READY instead.
      this.waitingForLogin = false
      this.waitingForReady = false
      const replaying = this.recovery.state.status === 'recovering' && !barrierArrived
      this.recovery.endSession('Account changed')
      // Before this stream's barrier, it still sends the new account's READY and barrier: keep
      // waiting (with a fresh budget; switches are rare). After it, none follows and the new
      // account opens as a live session.
      if (replaying) { this.recovery.begin(contactId) }
    }
    // The next LOGIN may consume earlier scan evidence, but it never restores
    // the old session or its request permissions. A second LOGIN replaces this receipt.
    if (seen?.correction?.contactId === contactId) { seen.correction.handoff = this.loginArrival }
    this.arrivedAccount = { epoch: this.eventEpoch, contactId }
  }

  /** Records the account in the cursor store. False when the event was superseded meanwhile. */
  private async storeLoginAccount (contactId: string, epoch: number): Promise<boolean> {
    if (!this.eventMetadataEnabled) { return true }
    try {
      await this.retryEventWrite(epoch, async (): Promise<void> => {
        const { accountId } = await this.getMiscellaneousStoreData()
        if (accountId === contactId || !this.isEventEpochCurrent(epoch)) { return }
        await this.resetMiscellaneousStoreData(epoch)
        if (!this.isEventEpochCurrent(epoch)) { return }
        await this.setMiscellaneousStoreData({ accountId: contactId }, epoch)
      })
    } catch (error) {
      // Logging in matters more than the cursor. The store may still name the previous account;
      // the next LOGIN of this account retries the write.
      if (!this.isEventEpochCurrent(epoch)) { return false }
      this.log.error('PuppetService', 'LOGIN %s metadata write failed, logging in anyway: %s', contactId, error)
      this.reportStreamError(error)
    }
    return this.isEventEpochCurrent(epoch)
  }

  /**
   * During a replay (same account, or a switch decided on arrival) the barrier completes the gate.
   * Otherwise (after LOGOUT, or a ready account replaced) no barrier follows on this stream, so
   * the gate opens as a live session. Earlier requests were already fenced on arrival.
   */
  private admitRecoveryLogin (contactId: string): void {
    // A replay of this account (or a first start with no stored account) still ends with a barrier.
    const account = this.recovery.account
    if (this.recovery.state.status === 'recovering' && (!account || account === contactId)) {
      this.recovery.login(contactId)
      return
    }
    this.recovery.resume(contactId)
    if (this.restartRequested) { return }
    this.recoveryStopped = false
    this.touchRecoveryStream()
  }

  /**
   * Base logout that always ends the local session, even if a logout listener throws: the
   * account must never stay logged in locally after the server ended it.
   */
  private async logoutBase (reason?: string): Promise<void> {
    try {
      await super.logout(reason)
    } catch (error) {
      // The base mixin throws from emit before clearing the account; finish its job without
      // emitting again (every listener already ran, see emit()).
      Reflect.set(this, '__currentUserId', undefined)
      throw error
    }
  }

  private async acceptStreamLogout (
    reason: string | undefined, epoch: number, current: () => boolean, correction?: ScanCorrection,
  ): Promise<void> {
    await this.enqueueAuthentication(epoch, async (): Promise<void> => {
      if (!current()) { return }
      let localLogout: Promise<void> | undefined
      const commitLogout = (): void => {
        this.uncommittedCheckpoint = undefined
        this.lastAuthenticatedAccount = undefined
        this.cancelEndpointReplacement()
        // LOGOUT is a server-side notification, not a request to send the destructive Logout RPC.
        // This event already fenced recovery on arrival. Never fence again in the worker.
        // The base emits synchronously, then clears the identity on setImmediate.
        // Capture this queued transition before even a listener can interrupt the stream.
        if (correction && this.isLoggedIn && this.currentUserId === correction.contactId) {
          correction.cleanup = this.authenticationQueue
        }
        localLogout = this.logoutBase(reason)
      }
      if (this.eventMetadataEnabled) {
        try {
          await this.retryEventWrite(epoch, async (): Promise<void> => this.withEventCheckpoint(
            async (): Promise<void> => this.writeEventMetadata(CLEAR_EVENT_METADATA, epoch, current, commitLogout),
          ))
        } catch (error) {
          // Local logout still applies after a cursor failure, if this event still owns it.
          if (current()) { this.reportStreamError(error) }
        }
      }
      if (!localLogout && current()) { commitLogout() }
      await localLogout
    })
  }

  private async waitForSdkLifecycle (): Promise<void> {
    while (this.sdkLifecycleTasks.size) { await Promise.all([ ...this.sdkLifecycleTasks ]) }
  }

  protected hookPayloadStore (): void {
    this.log.verbose('PuppetService', 'hookPayloadStore()')

    this.on('login', ({ contactId }): void => {
      void this.trackSdkLifecycle(async (): Promise<void> => {
        this.log.verbose('PuppetService', 'hookPayloadStore() this.on(login) contactId: "%s"', contactId)
        await this._payloadStore.start(contactId)
      })
    })

    this.on('logout', ({ contactId }): void => {
      // A late server reason for a corrected session has no live payload store to close.
      if (!this.isLoggedIn) { return }
      this.log.verbose('PuppetService', 'hookPayloadStore() this.on(logout) contactId: "%s"', contactId)
      void this.trackSdkLifecycle(async (): Promise<void> => {
        await this._payloadStore.stop()
      })
    })
  }

  /** Available only in the callback chain of this SDK instance's scan correction. */
  getScanCorrectionContext (): ScanCorrectionContext | undefined {
    const callback = scanCallbacks.getStore()
    return callback?.owner === this.scanCallbackOwner ? callback.context : undefined
  }

  /** A fresh Work login QR ends only the cached local session, never the remote account. */
  private workScanLogout (payload: string): StreamLogout | undefined {
    const token = envVars.WECHATY_PUPPET_SERVICE_TOKEN(this.options.token)
    // Include a LOGIN received but not yet applied, never one already ended by
    // a public logout. Null means a real LOGOUT already owns this boundary.
    const received = this.arrivedAccount?.epoch === this.eventEpoch ? this.arrivedAccount : undefined
    if (received && (received.contactId === null || this.loginArrival?.generation !== this.loginGeneration)) { return undefined }
    const pending = received?.contactId && !this.loginArrival?.applied ? received.contactId : undefined
    const account = pending ?? (this.isLoggedIn ? this.currentUserId : undefined)
    if (!WORK_LOGIN_SCAN_TOKEN.test(token) || !account) { return undefined }
    const scan = parseEventObject(payload)
    if (scan?.['type'] !== PUPPET.types.ScanType.Login || scan['status'] !== PUPPET.types.ScanStatus.Waiting
      || typeof scan['qrcode'] !== 'string' || !scan['qrcode'].trim()) { return undefined }
    const created = scan['createTimestamp']
    const expires = scan['expireTimestamp']
    const now = Date.now()
    // Compare with receipt time: a slow cursor write must not make an earlier
    // LOGIN look newer than a QR created while that write was pending.
    const latestLogin = Math.max(this.lastLoginTimestamp, this.loginArrival?.timestamp ?? 0)
    const reason = typeof created !== 'number' || !Number.isSafeInteger(created) || created <= 0
      || typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= created
      ? 'invalid timestamps'
      : created <= latestLogin ? 'older than latest LOGIN'
        : created > now ? 'future creation time'
          : expires <= now ? 'expired QR' : undefined
    if (reason) {
      this.log.verbose('PuppetService', 'Work login SCAN kept local session: %s', reason)
      return undefined
    }
    this.log.info('PuppetService', 'Work login SCAN accepted as local logout boundary: account=%s status=%s created=%s lastLogin=%s',
      account, scan['status'], created, latestLogin)
    const boundary = { contactId: account, qrcode: scan['qrcode'], created: Number(created), expires: Number(expires) }
    return { contactId: account, reason: '账号需要重新扫码登录', boundary }
  }

  private emitLoginScan (scan: PUPPET.payloads.EventScan, boundary: ScanCorrection, allowOrdinary = true): void {
    // A snapshot on the next stream can repeat exactly this QR. Never extend its
    // expiry or transfer proof to another QR, login, manager or stopped instance.
    // Remora can omit type on a snapshot. Infer it only for the exact QR
    // accepted earlier with an explicit Login type, never for a fresh SCAN.
    const waiting = scan.status === PUPPET.types.ScanStatus.Waiting
    const confirmed = scan.status === PUPPET.types.ScanStatus.Confirmed
    if ((!waiting && !confirmed) || (scan.type !== PUPPET.types.ScanType.Login && !(waiting && scan.type === undefined))
      || scan.qrcode !== boundary.qrcode || scan.createTimestamp !== boundary.created || scan.expireTimestamp !== boundary.expires) {
      if (allowOrdinary) { this.emit('scan', scan) }
      return
    }
    if (Date.now() >= boundary.expires || (!allowOrdinary && !waiting)) { return }
    scan.type = PUPPET.types.ScanType.Login
    const epoch = this.eventEpoch
    const exact = (qr: string, created: number): boolean =>
      Date.now() < boundary.expires && qr === boundary.qrcode && created === boundary.created
    const matches = (qr: string, created: number): boolean =>
      waiting && this.arrivedAccount?.correction === boundary && this.arrivedAccount.epoch === this.eventEpoch && exact(qr, created)
    // Evidence for the immediate same-account login is observation-only. A slow
    // consumer may still be validating this QR when the LOGIN worker finishes.
    const matchesHandoff = (qr: string, created: number): boolean =>
      allowOrdinary && this.isEventEpochCurrent(epoch) && !!boundary.handoff && this.loginArrival === boundary.handoff
      && boundary.handoff.generation === this.loginGeneration && this.arrivedAccount?.contactId === boundary.contactId
      && exact(qr, created)
    if (this.arrivedAccount?.correction !== boundary && !matchesHandoff(boundary.qrcode, boundary.created)) {
      if (allowOrdinary) { this.emit('scan', scan) }
      return
    }
    const context = { kind: 'scan', matches, matchesHandoff } as const
    scanCallbacks.run({ owner: this.scanCallbackOwner, context }, () => this.emit('scan', scan))
  }

  protected bridgeGrpcEventStream (client: GrpcManager): void {
    this.log.verbose('PuppetService', 'bridgeGrpcEventStream(client)')

    client
      .on('data', (event: grpcPuppet.EventResponse): void => {
        if (this.endpointReplacement?.old === client && this.endpointReplacement.sealed) { return }
        // Only two cases drop events: a stream that is no longer current (its replacement
        // re-sends state: Work snapshots LOGIN/SCAN on connect, sequenced events replay from the
        // cursor) and restart preparation. LOGOUT has no snapshot and can be lost in either case.
        if (client !== this._grpcManager || this.eventsBlocked || this.restartRequested) { return }
        this.touchRecoveryStream()
        const type = event.getType()
        const scanLogout = type === grpcPuppet.EventType.EVENT_TYPE_SCAN ? this.workScanLogout(event.getPayload()) : undefined
        const logout = type === grpcPuppet.EventType.EVENT_TYPE_LOGOUT ? parseStreamLogout(event.getPayload()) : scanLogout
        const loginArrival = this.loginArrival
        const received = this.arrivedAccount?.epoch === this.eventEpoch ? this.arrivedAccount : undefined
        const correction = received?.correction
        const scanReplay = type === grpcPuppet.EventType.EVENT_TYPE_SCAN ? correction : undefined
        const activeAccount = logout
          ? received?.contactId ?? correction?.contactId ?? (this.isLoggedIn ? this.currentUserId : this.recovery.account)
          : undefined
        const mismatchedLogout = logout?.contactId !== undefined && activeAccount !== undefined && logout.contactId !== activeAccount
        const ignoredLogout = type === grpcPuppet.EventType.EVENT_TYPE_LOGOUT && (!logout || mismatchedLogout)
        const logoutAccount = logout?.contactId ?? activeAccount
        // Without a wire session id, a LOGOUT after a same-account LOGIN is indistinguishable
        // from a current logout. Legacy notifications without a contactId follow arrival order.
        if (type === grpcPuppet.EventType.EVENT_TYPE_LOGIN) {
          const contactId = parseEventObject(event.getPayload())?.['contactId']
          if (isAccountId(contactId)) {
            // A valid LOGIN, including the same account, supersedes unsubmitted Logout calls.
            this.pendingLogout = undefined
            this.switchOnArrival(contactId)
          }
        }
        if (type === grpcPuppet.EventType.EVENT_TYPE_REPLAY_COMPLETE) { this.barrierArrivedEpoch = this.eventEpoch }
        const eventLogin = type === grpcPuppet.EventType.EVENT_TYPE_LOGIN ? this.loginArrival : undefined
        if (logout && !ignoredLogout) {
          // Only a notification still owned by the original logout can confirm its retry.
          if (type === grpcPuppet.EventType.EVENT_TYPE_LOGOUT && this.retryingLogout?.current()) { this.retryingLogout.confirmed = true }
          if (correction) {
            // The SCAN already fenced this session. A second fence would cancel a queued SCAN
            // or the first real reason when duplicate notifications arrive together.
            logout.supplement = correction
            // A reconnected stream may still be waiting for a replay LOGIN that
            // will never arrive. End that recovery once, before capturing session.
            if (this.recovery.state.status === 'recovering') { this.recovery.endSession('Account logged out') }
          } else {
            if (scanLogout) { this.loginGeneration++ }
            this.arrivedAccount = {
              epoch: this.eventEpoch,
              contactId: null,
              // Even a pending LOGIN needs a boundary so an adjacent LOGOUT cannot
              // supersede SCAN. Only an actual local logout permits a reason supplement.
              correction: scanLogout?.boundary,
            }
            // Reject requests for the ended session now, but keep the stream so SCAN keeps flowing.
            if (this.recovery.enabled) { this.recovery.endSession('Account logged out') }
          }
        }
        const epoch = this.eventEpoch
        // Captured after this event's own fence: an event received before a LOGOUT or switch keeps
        // the ended session, so requests its listeners make later are rejected, while the LOGIN
        // that opens the next session (and everything after it) is never fenced again.
        const session = this.recovery.session
        const ownsSession = (): boolean => this.ownsEventWorker(client, epoch) && this.recovery.session === session
        // LOGOUT already fenced the session on arrival. A same-account LOGIN does not advance
        // either epoch, so detect it using arrival identity even when recovery is disabled.
        // A QR boundary must clear the old identity before a following same-account LOGIN runs.
        const current = (): boolean => ownsSession() && (!logout || !!scanLogout
          || this.loginArrival === loginArrival
          || (!logout.supplement && logoutAccount !== undefined && this.loginArrival?.contactId !== logoutAccount))
        // Listeners can issue explicit requests, but they must not inherit a newer login's authority.
        const loginBound = !!logout || type === grpcPuppet.EventType.EVENT_TYPE_SCAN
        const rpcCurrent = (): boolean => ownsSession() && !logout?.supplement && (!loginBound || this.loginArrival === loginArrival)
        // Session boundaries are applied on arrival only. A LOGOUT or LOGIN worker therefore never
        // fences again, and an event received in a session that has since ended (e.g. a duplicate
        // LOGIN queued before a LOGOUT) is discarded instead of reopening the ended session. In a
        // backlog LOGOUT A, LOGIN B, LOGOUT B, the recovery gate discards the LOGIN and only
        // B's LOGOUT owns the remaining local transition.
        this.eventQueue = this.eventQueue.then(async (): Promise<void> => {
          if (!this.ownsEventWorker(client, epoch)) { return undefined }
          if (ignoredLogout) {
            this.log.warn('PuppetService', 'discarding %s LOGOUT without fencing', logout ? 'mismatched' : 'malformed')
            // A barrier counts consumed frames even when an inapplicable notification must
            // not alter this account's persisted checkpoint.
            const seq = event.getSeq()
            if (seq && ownsSession()) { this.recoveryProcessedSeq = Math.max(this.recoveryProcessedSeq, seq) }
            return undefined
          }
          if ((logout || type === grpcPuppet.EventType.EVENT_TYPE_LOGIN) && !current()) {
            this.log.warn('PuppetService', 'discarding %s superseded by a newer session', EVENT_TYPE_NAMES.get(type))
            return undefined
          }
          try {
            await this.recovery.runEvent(rpcCurrent, async (): Promise<void> => this.onGrpcStreamEvent(event, epoch, session, current, logout, eventLogin, scanReplay))
          } catch (error) {
            if (!this.ownsEventWorker(client, epoch)) {
              this.log.error('PuppetService', 'superseded event worker failed: %s', error)
              return undefined
            }
            // A single event never stops the stream: skip it, alert, and keep processing.
            await this.skipEvent(event, error, epoch, client, logout ? current : undefined)
          }
          if (event.getSeq() && this.ownsEventWorker(client, epoch) && (!logout || current())) { this.recoveryProcessedSeq = event.getSeq() }
          return undefined
        }).catch((error: unknown): void => {
          this.eventDrainError ??= error instanceof Error ? error : new Error(String(error))
          this.reportStreamError(error)
        })
      })
      .on('end', () => {
        if (this.endpointReplacement?.old === client) { this.deferOldStreamLoss(); return }
        if (client !== this._grpcManager || this.restartRequested) { return }
        if (this.startInProgress) {
          this.transportStart?.fail(new Error('Initial transport stream ended'))
          return
        }
        if (this.recovery.enabled) { this.requestRecovery(client) } else { this.scheduleOrdinaryStreamReset(client, 'end') }
        this.log.verbose('PuppetService', 'bridgeGrpcEventStream() eventStream.on(end)')
      })
      .on('error', (e: unknown) => {
        if (this.endpointReplacement?.old === client) { this.deferOldStreamLoss(e); return }
        if (client === this.stoppingManager && !this.restartRequested) { this.reportStreamError(e); return }
        if (client !== this._grpcManager || this.restartRequested) {
          this.log.verbose('PuppetService', 'inactive stream error: %s', e)
          return
        }
        if (this.startInProgress) {
          this.transportStart?.fail(e instanceof Error ? e : new Error(String(e)))
          return
        }
        if (this.recovery.enabled) {
          if (this.recoveryStopped || client !== this._grpcManager) { this.reportStreamError(e) } else { this.requestRecovery(client) }
          return
        }
        this.emit('error', e)
        // https://github.com/wechaty/wechaty-puppet-service/issues/16
        // this.log.verbose('PuppetService', 'bridgeGrpcEventStream() eventStream.on(error) %s', e)
        // const reason = 'bridgeGrpcEventStream() eventStream.on(error) ' + e
        /**
         * Huan(202110): simple reset puppet when grpc client has error? (or not?)
         */
        // this.wrapAsync(this.reset())
        // /**
        //  * The `Puppet` class have a throttleQueue for receiving the `reset` events
        //  *  and it's the `Puppet` class's duty for call the `puppet.reset()` to reset the puppet.
        //  */
        // if (this.state.on()) {
        //   this.emit('reset', { data: reason })
        // }
      })
      .on('cancel', (...args: unknown[]) => {
        if (this.endpointReplacement?.old === client) { this.deferOldStreamLoss(); return }
        if (client !== this._grpcManager || this.restartRequested) { return }
        if (this.startInProgress) {
          this.transportStart?.fail(new Error('Initial transport stream cancelled'))
          return
        }
        if (this.recovery.enabled) { this.requestRecovery(client) } else { this.scheduleOrdinaryStreamReset(client, 'cancel') }
        this.log.verbose('PuppetService', 'bridgeGrpcEventStream() eventStream.on(cancel), %s', JSON.stringify(args))
      })
  }

  private suspendEventProcessing (): void {
    this.eventEpoch++
    this.eventsBlocked = true
    this.eventQueue = Promise.resolve()
  }

  private ownsEventWorker (manager: GrpcManager, epoch: number): boolean {
    return manager === this._grpcManager && this.isEventEpochCurrent(epoch)
  }

  private isEventEpochCurrent (epoch: number): boolean {
    return epoch === this.eventEpoch && !this.eventsBlocked
  }

  private async eventResumePosition (epoch = this.eventEpoch): Promise<{ lastEventSeq?: string, accountId?: string }> {
    return this.withEventCheckpoint(async () => {
      if (this.recovery.enabled && !this._payloadStore.miscellaneous) {
        throw new Error('Recovery cursor storage is unavailable')
      }
      const lastEventSeq = await this._payloadStore.miscellaneous?.get('lastEventSeq')
      if (epoch !== this.eventEpoch) { return { lastEventSeq } }
      return { lastEventSeq, accountId: await this._payloadStore.miscellaneous?.get('accountId') }
    })
  }

  private async withEventCheckpoint<Result> (operation: () => Promise<Result>): Promise<Result> {
    // Every caller awaits and handles its own result; the queue only serializes writes. A rollback
    // left by an earlier failed write is restored first, so it can never cross a later success.
    const result = this.checkpointQueue.then(async (): Promise<Result> => {
      if (this.pendingCheckpointRollback) {
        await this.restoreEventMetadata(this.pendingCheckpointRollback)
        this.pendingCheckpointRollback = undefined
      }
      return operation()
    })
    this.checkpointQueue = result.then((): undefined => undefined, (): undefined => undefined)
    return result
  }

  private async restoreEventMetadata (previous: ReadonlyMap<string, string | undefined>): Promise<void> {
    for (const [ key, value ] of previous) {
      if (value === undefined) { await this._payloadStore.miscellaneous?.delete(key) } else { await this._payloadStore.miscellaneous?.set(key, value) }
    }
  }

  private async writeEventMetadata (
    changes: ReadonlyMap<string, string | undefined>,
    epoch?: number,
    stillCurrent?: () => boolean,
    afterWrite?: () => void,
  ): Promise<void> {
    const isCurrent = (): boolean => (epoch === undefined || this.isEventEpochCurrent(epoch)) && (stillCurrent?.() ?? true)
    if (!isCurrent()) { return }
    const previous = new Map<string, string | undefined>()
    for (const key of changes.keys()) { previous.set(key, await this._payloadStore.miscellaneous?.get(key)) }
    if (!isCurrent()) { return }
    try {
      for (const [ key, value ] of changes) {
        if (value === undefined) { await this._payloadStore.miscellaneous?.delete(key) } else { await this._payloadStore.miscellaneous?.set(key, value) }
        if (!isCurrent()) { await this.restoreEventMetadata(previous); return }
      }
    } catch (error) {
      try { await this.restoreEventMetadata(previous) } catch (rollbackError) {
        this.pendingCheckpointRollback = previous
        this.log.error('PuppetService', 'checkpoint rollback failed: %s', rollbackError)
      }
      throw error
    }
    // The logout owner check and local projection must share the final write's continuation.
    afterWrite?.()
  }

  private async commitEventCheckpoint (seq: number, timestamp: string, epoch: number, stillCurrent?: () => boolean): Promise<void> {
    const current = (): boolean => this.isEventEpochCurrent(epoch) && (stillCurrent?.() ?? true)
    await this.withEventCheckpoint(async (): Promise<void> => {
      if (!current()) { return }
      const lastEventSeq = await this._payloadStore.miscellaneous?.get('lastEventSeq')
      if (lastEventSeq && seq <= Number(lastEventSeq) && seq !== 1) { return }
      await this.writeEventMetadata(new Map([
        [ 'lastEventTimestamp', timestamp ], [ 'lastEventSeq', String(seq) ],
      ]), epoch, stillCurrent)
      if (current() && this.uncommittedCheckpoint && seq >= this.uncommittedCheckpoint.seq) {
        this.uncommittedCheckpoint = undefined
      }
    })
  }

  private reportStreamError (error: unknown): void {
    this.log.error('PuppetService', 'event processing failed: %s', error)
    try {
      this.emit('error', error)
    } catch (listenerError) {
      this.log.error('PuppetService', 'error listener failed: %s', listenerError)
    }
  }

  protected eventWriteRetryDelays: readonly number[] = EVENT_WRITE_RETRY_DELAYS_MS
  private exhaustedEventWrites = 0

  /** Retries an SDK-owned write of the current event; listeners are never re-invoked. */
  private async retryEventWrite<Result> (epoch: number, write: () => Promise<Result>): Promise<Result> {
    const retries = this.exhaustedEventWrites >= EVENT_WRITE_BREAKER_THRESHOLD ? 0 : this.eventWriteRetryDelays.length
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await write()
        this.exhaustedEventWrites = 0
        return result
      } catch (error) {
        if (attempt >= retries || !this.isEventEpochCurrent(epoch)) {
          if (this.isEventEpochCurrent(epoch) && ++this.exhaustedEventWrites === EVENT_WRITE_BREAKER_THRESHOLD) {
            this.log.error('PuppetService', 'EVENT_STORE_DEGRADED: %s consecutive event writes failed, retries suspended until a write succeeds', EVENT_WRITE_BREAKER_THRESHOLD)
          }
          throw error
        }
        this.log.warn('PuppetService', 'event write failed (attempt %s), retrying: %s', attempt + 1, error)
        await new Promise<void>((resolve): void => { setTimeout(resolve, this.eventWriteRetryDelays[attempt]) })
        if (!this.isEventEpochCurrent(epoch)) { throw new Error('Event superseded during write retry') }
      }
    }
  }

  private async skipEvent (event: grpcPuppet.EventResponse, error: unknown, epoch: number, manager: GrpcManager, stillCurrent?: () => boolean): Promise<void> {
    const seq = event.getSeq()
    const type = EVENT_TYPE_NAMES.get(event.getType()) ?? String(event.getType())
    this.log.error('PuppetService', 'EVENT_SKIPPED seq=%s type=%s reason=%s', seq, type, error instanceof Error ? error.message : String(error))
    // Advance past the skipped event before notifying: an error listener may reset the stream,
    // and must not get the same event replayed. A failure here is overwritten by the next commit.
    if (seq && this.eventMetadataEnabled && this.isEventEpochCurrent(epoch) && (stillCurrent?.() ?? true)) {
      const timestamp = String(Date.now())
      try {
        await this.commitEventCheckpoint(seq, timestamp, epoch, stillCurrent)
      } catch (checkpointError) {
        if (stillCurrent?.() ?? true) { this.uncommittedCheckpoint = { seq, timestamp, manager } }
        this.log.warn('PuppetService', 'checkpoint after skipped event %s failed: %s', seq, checkpointError)
      }
    }
    this.reportStreamError(error)
  }

  private async onGrpcStreamEvent (
    event: grpcPuppet.EventResponse,
    epoch = this.eventEpoch,
    session = this.recovery.session,
    current = (): boolean => this.isEventEpochCurrent(epoch),
    logout?: StreamLogout,
    loginArrival?: LoginArrival,
    scanReplay?: ScanCorrection,
  ): Promise<void> {
    if (!this.isEventEpochCurrent(epoch)) { return }

    const type    = event.getType()
    const payload = event.getPayload()
    const seq     = event.getSeq()
    const timestamp = String(Date.now())

    if (!NO_LOG_EVENTS.includes(type)) {
      this.log.info('PuppetService', `received grpc event ${EventTypeRev[type]} on ${new Date().toString()}, content: ${JSON.stringify(payload)}, seq: ${seq}, timestamp: ${timestamp}`)
    }

    this.log.silly('PuppetService',
      'onGrpcStreamEvent({type:%s(%s), payload:"%s"})',
      EventTypeRev[type],
      type,
      payload,
    )

    if (type !== grpcPuppet.EventType.EVENT_TYPE_HEARTBEAT) {
      this.emit('heartbeat', {
        data: `onGrpcStreamEvent(${EventTypeRev[type]})`,
      })
    }

    switch (type) {
      case grpcPuppet.EventType.EVENT_TYPE_DONG:
        this.emit('dong', JSON.parse(payload) as PUPPET.payloads.EventDong)
        break
      case grpcPuppet.EventType.EVENT_TYPE_ERROR:
        this.emit('error', JSON.parse(payload) as PUPPET.payloads.EventError)
        break
      case grpcPuppet.EventType.EVENT_TYPE_HEARTBEAT:
        this.emit('heartbeat', JSON.parse(payload) as PUPPET.payloads.EventHeartbeat)
        break
      case grpcPuppet.EventType.EVENT_TYPE_FRIENDSHIP:
        this.emit('friendship', JSON.parse(payload) as PUPPET.payloads.EventFriendship)
        break
      case grpcPuppet.EventType.EVENT_TYPE_LOGIN:
        {
          const contactId = parseEventObject(payload)?.['contactId']
          if (!isAccountId(contactId)) { throw new Error('Invalid LOGIN account') }
          await this.acceptLogin(contactId, epoch, session, loginArrival)
        }
        break
      case grpcPuppet.EventType.EVENT_TYPE_LOGOUT:
        {
          const notification = logout ?? parseStreamLogout(payload)
          if (!notification) { return }
          const correction = notification.supplement
          if (correction) {
            await correction.cleanup
            if (current() && correction.cleanup && !correction.reported && !this.isLoggedIn) {
              correction.reported = true
              const { contactId, created, qrcode } = correction
              const context = {
                kind: 'supplement',
                contactId,
                scanCreatedAt: created,
                matchesScan: (qr: string): boolean => qr === qrcode,
              } as const
              scanCallbacks.run({ owner: this.scanCallbackOwner, context }, () =>
                this.emit('logout', { contactId: correction.contactId, data: notification.reason ?? 'logout()' }))
            }
          } else {
            await this.acceptStreamLogout(notification.reason, epoch, current)
          }
          if (!current()) { return }
        }
        break
      case grpcPuppet.EventType.EVENT_TYPE_DIRTY:
        await this.fastDirty(JSON.parse(payload))
        if (!this.isEventEpochCurrent(epoch)) { return }
        this.emit('dirty', JSON.parse(payload) as PUPPET.payloads.EventDirty)
        break
      case grpcPuppet.EventType.EVENT_TYPE_ROOM_MEMBER_LOAD: {
        const loadPayload: unknown = JSON.parse(payload)
        if (!isEventRoomMemberLoadPayload(loadPayload)) {
          this.log.warn('PuppetService', 'onGrpcStreamEvent() dropped room-member-load with invalid payload: %s', payload)
          break
        }
        const { roomId } = loadPayload
        this.roomCache.invalidate(roomId)
        try {
          await this.retryEventWrite(epoch, async (): Promise<void> => this.roomCache.run(roomId, async (): Promise<void> => {
            await this._payloadStore.room?.delete(roomId)
            await this._payloadStore.roomMember?.delete(roomId)
          }))
        } catch (error) {
          // The server has loaded the members; waiting listeners must still be released. The
          // persistent copy may stay stale until the next dirty/load event for this room.
          if (!this.isEventEpochCurrent(epoch)) { return }
          this.log.error('PuppetService', 'room %s cache invalidation failed, members may be stale: %s', roomId, error)
          this.reportStreamError(error)
        }
        if (!this.isEventEpochCurrent(epoch)) { return }
        this.emit('room-member-load', { roomId })
        break
      }
      case grpcPuppet.EventType.EVENT_TYPE_ROOM_MEMBER_LAZY_LOAD_FINISHED:
        this.emit('room-member-lazy-load-finished', {})
        break
      case grpcPuppet.EventType.EVENT_TYPE_MESSAGE:
        this.emit('message', JSON.parse(payload) as PUPPET.payloads.EventMessage)
        break
      case grpcPuppet.EventType.EVENT_TYPE_POST:
        this.emit('post', JSON.parse(payload) as PUPPET.payloads.EventPost)
        break
      case grpcPuppet.EventType.EVENT_TYPE_POST_COMMENT:
        this.emit('post-comment', JSON.parse(payload) as PUPPET.payloads.EventPostComment)
        break
      case grpcPuppet.EventType.EVENT_TYPE_POST_TAP:
        this.emit('post-tap', JSON.parse(payload) as PUPPET.payloads.EventPostTap)
        break
      case grpcPuppet.EventType.EVENT_TYPE_READY:
        if (this.recovery.enabled) {
          this.recovery.ready()
          if (this.readyIndicator.value()) { break }
        }
        if (this.waitingForReady && this.readyIndicator.value()) {
          this.log.warn('PuppetService', 'this ready event is ignored because the it is expected by event stream reconnect and this puppet is already ready')
          return
        }
        this.emit('ready', JSON.parse(payload) as PUPPET.payloads.EventReady)
        break
      case grpcPuppet.EventType.EVENT_TYPE_REPLAY_COMPLETE: {
        if (!this.recovery.enabled) { break }
        const barrier: unknown = JSON.parse(payload)
        const value = (typeof barrier === 'object' && barrier !== null ? barrier : {}) as { accountId?: unknown, throughSeq?: unknown }
        const valid = seq === 0 && typeof value.accountId === 'string' && !!value.accountId
          && typeof value.throughSeq === 'number' && Number.isSafeInteger(value.throughSeq)
          && value.throughSeq >= 0 && value.throughSeq <= this.recoveryProcessedSeq
        if (this.recovery.state.status !== 'recovering') {
          this.log.warn('PuppetService', 'ignoring replay barrier outside recovery (status %s)', this.recovery.state.status)
          break
        }
        if (!valid || !this.recovery.acceptsBarrier(value.accountId as string)) {
          // Never a terminal state: reconnect and let Work re-send LOGIN and a fresh barrier.
          // Retries stay within the recovery budget, after which the application decides.
          this.log.error('PuppetService', 'invalid or mismatched replay barrier, reconnecting: %s', payload)
          if (this._grpcManager) { this.requestRecovery(this._grpcManager) }
          break
        }
        this.recovery.barrier(value.accountId as string)
        break
      }
      case grpcPuppet.EventType.EVENT_TYPE_ROOM_INVITE:
        this.emit('room-invite', JSON.parse(payload) as PUPPET.payloads.EventRoomInvite)
        break
      case grpcPuppet.EventType.EVENT_TYPE_ROOM_JOIN:
        this.emit('room-join', JSON.parse(payload) as PUPPET.payloads.EventRoomJoin)
        break
      case grpcPuppet.EventType.EVENT_TYPE_ROOM_LEAVE:
        this.emit('room-leave', JSON.parse(payload) as PUPPET.payloads.EventRoomLeave)
        break
      case grpcPuppet.EventType.EVENT_TYPE_ROOM_TOPIC:
        this.emit('room-topic', JSON.parse(payload) as PUPPET.payloads.EventRoomTopic)
        break
      case grpcPuppet.EventType.EVENT_TYPE_ROOM_ANNOUNCE:
        this.emit('room-announce', JSON.parse(payload) as PUPPET.payloads.EventRoomAnnounce)
        break
      case grpcPuppet.EventType.EVENT_TYPE_SCAN: {
        const scan = JSON.parse(payload) as PUPPET.payloads.EventScan
        const boundary = logout?.boundary
        if (!boundary) {
          if (!scanReplay?.cleanup) {
            this.emit('scan', scan)
            break
          }
          const manager = this._grpcManager
          await scanReplay.cleanup
          if (!manager || !this.ownsEventWorker(manager, epoch)) { return }
          // A following server LOGOUT can end the request session during replay.
          // Only the original, unexpired QR may cross that fence. rpcCurrent stays revoked.
          this.emitLoginScan(scan, scanReplay, current())
          break
        }
        // If LOGIN B was fenced before its worker ran, A still needs its replacement logout.
        if (this.isLoggedIn && this.currentUserId !== boundary.contactId) {
          await this.recovery.runEvent((): boolean => false, async (): Promise<void> =>
            this.acceptStreamLogout(`Replaced by ${boundary.contactId}`, epoch, current))
        } else {
          const context = { kind: 'correction', contactId: boundary.contactId } as const
          await scanCallbacks.run({ owner: this.scanCallbackOwner, context }, async (): Promise<void> =>
            this.acceptStreamLogout(logout.reason, epoch, current, boundary))
        }
        if (!current()) { return }
        this.emitLoginScan(scan, boundary)
        break
      }
      case grpcPuppet.EventType.EVENT_TYPE_TAG:
        this.emit('tag', JSON.parse(payload) as PUPPET.payloads.EventTag)
        break
      case grpcPuppet.EventType.EVENT_TYPE_TAG_GROUP:
        this.emit('tag-group', JSON.parse(payload) as PUPPET.payloads.EventTagGroup)
        break
      case grpcPuppet.EventType.EVENT_TYPE_RESET:
        this.log.warn('PuppetService', 'onGrpcStreamEvent() got an EventType.EVENT_TYPE_RESET ?')
        // the `reset` event should be dealed not send out
        break
      case grpcPuppet.EventType.EVENT_TYPE_VERIFY_CODE:
        this.emit('verify-code', JSON.parse(payload) as PUPPET.payloads.EventVerifyCode)
        break
      case grpcPuppet.EventType.EVENT_TYPE_UNSPECIFIED:
        this.log.error('PuppetService', 'onGrpcStreamEvent() got an EventType.EVENT_TYPE_UNSPECIFIED ?')
        break
      case grpcPuppet.EventType.EVENT_TYPE_VERIFY_SLIDE:
        this.emit('verify-slide', JSON.parse(payload) as PUPPET.payloads.EventVerifySlide)
        break
      case grpcPuppet.EventType.EVENT_TYPE_SAME_NET_VERIFY:
        this.emit('same-net-verify', JSON.parse(payload) as PUPPET.payloads.EventSameNetVerify)
        break
      case grpcPuppet.EventType.EVENT_TYPE_CALL:
        this.emit('call', JSON.parse(payload) as PUPPET.payloads.EventCall)
        break
      case grpcPuppet.EventType.EVENT_TYPE_ORG_BROADCAST_CREATED:
        this.emit('org-broadcast-created', JSON.parse(payload) as PUPPET.payloads.EventOrgBroadcastCreated)
        break
      case grpcPuppet.EventType.EVENT_TYPE_ORG_BROADCAST_SENT:
        this.emit('org-broadcast-sent', JSON.parse(payload) as PUPPET.payloads.EventOrgBroadcastSent)
        break

      default:
        // Huan(202003): in default, the `type` type should be `never`, please check.
        this.log.error(`eventType ${type} unsupported! data: ${payload}`)
    }
    if (seq && this.isEventEpochCurrent(epoch) && this.eventMetadataEnabled) {
      const checkpointCurrent = logout || type === grpcPuppet.EventType.EVENT_TYPE_LOGOUT ? current : undefined
      await this.retryEventWrite(epoch, async (): Promise<void> => this.commitEventCheckpoint(seq, timestamp, epoch, checkpointCurrent))
    }
  }

  override async logout (reason?: string): Promise<void> {
    return this.logoutOnce(reason)
  }

  /** Opt-in protective logout: local cleanup once, bounded retries of proven unsubmitted RPCs. */
  async logoutWithRetry (reason?: string, policy: LogoutRetryPolicy = {}): Promise<void> {
    return withRecoveryRequestContext({ deadline: Date.now() + (policy.timeoutMilliseconds ?? 15_000) },
      async (): Promise<void> => this.logoutOnce(reason, policy))
  }

  private async logoutOnce (reason?: string, retryPolicy?: LogoutRetryPolicy): Promise<void> {
    const eventCurrent = this.recovery.captureEventCurrent()
    // A stale listener cannot revoke a newer protective logout's retry intent.
    if (eventCurrent && !eventCurrent()) { throw new Error('Superseded logout request') }
    const retryIntent = retryPolicy ? {} : undefined
    this.logoutRetryIntent = retryIntent
    const fence: LogoutFence = {
      manager      : this._grpcManager,
      generation   : this.authenticationGeneration,
      epoch        : this.eventEpoch,
      session      : this.recovery.session,
      loginArrival : this.loginArrival,
      retryIntent,
    }
    this.log.verbose('PuppetService', 'logout(%s)', reason ? `"${reason}"` : '')
    if (!this.isLogoutRequestCurrent(fence, eventCurrent)) { throw new Error('Superseded logout request') }
    if (!this.recovery.enabled) { return this.logoutLegacy(reason, fence, eventCurrent, retryPolicy) }
    return this.logoutOwned(reason, fence, eventCurrent, retryPolicy)
  }

  /** Without recovery no session is fenced, so the Logout RPC needs no event owner of its own. */
  private async logoutLegacy (reason: string | undefined, fence: LogoutFence, eventCurrent?: () => boolean, retryPolicy?: LogoutRetryPolicy): Promise<void> {
    const current = (): boolean => this.isLogoutRequestCurrent(fence, eventCurrent)
    await this.enqueueAuthentication(fence.epoch, async (): Promise<void> => {
      if (!current()) { throw new Error('Superseded logout request') }
      if (WORK_LOGIN_SCAN_TOKEN.test(envVars.WECHATY_PUPPET_SERVICE_TOKEN(this.options.token))) { this.loginGeneration++ }
      this.lastAuthenticatedAccount = undefined
      this.cancelEndpointReplacement()
      await this.logoutBase(reason)
    }, false)
    if (!current()) { throw new Error('Superseded logout request') }
    const manager = fence.manager
    if (!manager && !retryPolicy) { return }

    try {
      // The caller receives this failure; restart preparation reports it too.
      await this.trackSdkLifecycle(async (): Promise<void> => {
        if (!current()) { throw new Error('Superseded logout request') }
        if (!manager) { throw new Error('Logout transport unavailable') }
        await this.logoutRemote(manager, current, retryPolicy)
      })
    } catch (e) {
      this.log.error('PuppetService', 'logout() RPC failed: %s', e)
      throw e
    }
  }

  /**
   * A public logout ends the session it was called in, so the owner of that session (a LOGIN
   * listener, or a caller whose session was fenced meanwhile) cannot own the Logout RPC it
   * derives: its event closure is false by then. The RPC is submitted under a fence taken after
   * this logout instead, and is dropped untouched when a newer LOGIN, switch, logout or transport
   * takes the account over first.
   */
  private async logoutOwned (reason: string | undefined, fence: LogoutFence, eventCurrent?: () => boolean, retryPolicy?: LogoutRetryPolicy): Promise<void> {
    let loggedOut: boolean | undefined
    let intent: PendingLogout | undefined
    await this.enqueueAuthentication(fence.epoch, async (): Promise<void> => {
      if (!this.isLogoutRequestCurrent(fence, eventCurrent)) { return }
      this.lastAuthenticatedAccount = undefined
      this.cancelEndpointReplacement()
      // Ends this session's requests but keeps the stream recoverable for SCAN and the next LOGIN.
      this.loginGeneration++
      this.recovery.endSession(reason ?? 'Account logged out')
      loggedOut = true
      const manager = fence.manager
      if (!manager) { await this.logoutBase(reason); return }
      // Published after this logout's own fence and before logoutBase runs a listener: a LOGIN
      // arriving while a listener suspends must cancel a Logout that no longer owns the account.
      const pending: PendingLogout = { ...fence, manager, session: this.recovery.session }
      intent = pending
      this.pendingLogout = pending
      try { await this.logoutBase(reason) } catch (error) {
        if (this.pendingLogout === pending) { this.pendingLogout = undefined }
        throw error
      }
    }, false)
    // The queue skipped this request: no account was ended here, so there is no RPC to submit.
    if (!loggedOut) { throw new Error('Superseded logout request') }
    const owned = intent
    if (!owned && !retryPolicy) { return }

    try {
      // Queued outside the authentication queue: the remote Logout must never wait for it.
      await this.trackSdkLifecycle(async (): Promise<void> => {
        if (!owned) { throw new Error('Logout transport unavailable') }
        // A request whose local session ended but which no longer owns the account must not report
        // a submitted Logout to its caller: the RPC below is never sent, so this is a failure.
        if (!this.isLogoutOwned(owned)) { throw new Error('Superseded logout request') }
        // The caller's request context is retained: its deadline or signal still cancels the call.
        await this.recovery.runEvent((): boolean => this.isLogoutOwned(owned), async (): Promise<void> =>
          this.logoutRemote(owned.manager, (): boolean => this.isLogoutOwned(owned), retryPolicy))
      })
    } catch (e) {
      this.log.error('PuppetService', 'logout() RPC failed: %s', e)
      throw e
    } finally {
      if (this.pendingLogout === owned) { this.pendingLogout = undefined }
    }
  }

  private async logoutRemote (manager: GrpcManager, current: () => boolean, policy?: LogoutRetryPolicy): Promise<void> {
    if (!policy) { return manager.logout() }
    const pending = { current, confirmed: false }
    this.retryingLogout = pending
    try {
      await retryLogout(async context => manager.logout(context), (): boolean => current() && !this.restartRequested, policy, (attempt, error): void => {
        this.log.warn('PuppetService', 'logout() rejected before submission (attempt %s), retrying: %s', attempt, error)
      }, (): boolean => pending.confirmed)
    } finally {
      if (this.retryingLogout === pending) { this.retryingLogout = undefined }
    }
  }

  /** True while the captured transport and session still are the ones this logout acted on. */
  private isLogoutRequestCurrent (fence: LogoutFence, eventCurrent?: () => boolean): boolean {
    if (eventCurrent && !eventCurrent()) { return false }
    return fence.manager === this._grpcManager
      && fence.generation === this.authenticationGeneration
      && fence.epoch === this.eventEpoch
      && this.recovery.session === fence.session
      && fence.loginArrival === this.loginArrival
      && (fence.retryIntent === undefined || fence.retryIntent === this.logoutRetryIntent)
  }

  /** True while this logout is still the one owed a remote Logout: no newer session or transport. */
  private isLogoutOwned (owned: PendingLogout): boolean {
    return this.pendingLogout === owned && this.isLogoutRequestCurrent(owned)
  }

  override ding (data: string): void {
    this.log.silly('PuppetService', 'ding(%s)', data)

    const request = new grpcPuppet.DingRequest()
    request.setData(data || '')

    this.grpcManager.client.ding(
      request,
      (error, _response) => {
        if (error) {
          this.log.error('PuppetService', 'ding() rejection: %s', error)
        }
      },
    )
  }

  /**
   *
   * Huan(202111) Issue #158 - Refactoring the 'dirty' event, dirtyPayload(),
   *  and XXXPayloadDirty() methods logic & spec
   *
   *    @see https://github.com/wechaty/puppet/issues/158
   *
   */
  override async dirtyPayload (type: PUPPET.types.Dirty, id: string) {
    this.log.verbose('PuppetService', 'dirtyPayload(%s, %s)', type, id)

    const request = new grpcPuppet.DirtyPayloadRequest()
    request.setId(id)
    request.setType(type as Parameters<typeof request.setType>[0])
    try {
      await util.promisify(
        this.grpcManager.client.dirtyPayload
          .bind(this.grpcManager.client),
      )(request)

    } catch (e) {
      this.log.error('PuppetService', 'dirtyPayload() rejection: %s', e && (e as Error).message)
      throw e
    }
  }

  /**
   * `onDirty()` is called when the puppet emit `dirty` event.
   *  the event listener will be registered in `start()` from the `PuppetAbstract` class
   */
  async fastDirty (
    {
      payloadType,
      payloadId,
    }: PUPPET.payloads.EventDirty,
  ): Promise<void> {
    this.log.verbose('PuppetService', 'fastDirty(%s<%s>, %s)', PUPPET.types.Dirty[payloadType], payloadType, payloadId)

    const dirtyMap: Partial<Record<PUPPET.types.Dirty, (id: string) => Promise<unknown>>> = {
      [PUPPET.types.Dirty.Contact]:      async (id: string) => {
        // Invalidate the base LRU before consumers reload this contact.
        this.onDirty({ payloadType: PUPPET.types.Dirty.Contact, payloadId: id })
        try {
          return await this._payloadStore.contact?.delete(id)
        } finally {
          // Discard any stale value refilled while persistent deletion was pending.
          this.onDirty({ payloadType: PUPPET.types.Dirty.Contact, payloadId: id })
        }
      },
      [PUPPET.types.Dirty.Friendship]:   async (_: string) => {},
      [PUPPET.types.Dirty.Message]:      async (_: string) => {},
      [PUPPET.types.Dirty.Post]:         async (_: string) => {},
      [PUPPET.types.Dirty.Room]:         async (id: string) => {
        this.roomCache.invalidate(id)
        return this.roomCache.run(id, async () => this._payloadStore.room?.delete(id))
      },
      [PUPPET.types.Dirty.RoomMember]:   async (id: string) => {
        this.roomCache.invalidate(id)
        return this.roomCache.run(id, async () => this._payloadStore.roomMember?.delete(id))
      },
      [PUPPET.types.Dirty.Tag]:          async (id: string) => this._payloadStore.tag?.delete(id),
      [PUPPET.types.Dirty.TagGroup]:     async (id: string) => this._payloadStore.tagGroup?.delete(id),
      [PUPPET.types.Dirty.Unspecified]:  async (id: string) => { throw new Error('Unspecified type with id: ' + id) },
    }

    try {
      await dirtyMap[payloadType]?.(payloadId)
    } catch (error) {
      this.emit('error', error)
    }
  }

  override async enterVerifyCode (id: string, code: string): Promise<void> {
    this.log.verbose('PuppetService', 'enterVerifyCode(%s, %s)', id, code)

    const request = new grpcPuppet.EnterVerifyCodeRequest()
    request.setId(id)
    request.setCode(code)

    await util.promisify(
      this.grpcManager.client.enterVerifyCode
        .bind(this.grpcManager.client),
    )(request)
  }

  override async cancelVerifyCode (id: string): Promise<void> {
    this.log.verbose('PuppetService', 'cancelVerifyCode(%s)', id)

    const request = new grpcPuppet.CancelVerifyCodeRequest()
    request.setId(id)

    await util.promisify(
      this.grpcManager.client.cancelVerifyCode
        .bind(this.grpcManager.client),
    )(request)
  }

  override async refreshQRCode (): Promise<void> {
    this.log.verbose('PuppetService', 'refreshQRCode(%s)')

    const request = new grpcPuppet.RefreshQRCodeRequest()

    await util.promisify(
      this.grpcManager.client.refreshQRCode
        .bind(this.grpcManager.client),
    )(request)
  }

  /**
   *
   * Contact
   *
   */
  override contactAlias (contactId: string)                      : Promise<string>
  override contactAlias (contactId: string, alias: string | null): Promise<void>

  override async contactAlias (contactId: string, alias?: string | null): Promise<void | string> {
    this.log.verbose('PuppetService', 'contactAlias(%s, %s)', contactId, alias)

    /**
     * Get alias
     */
    if (typeof alias === 'undefined') {
      const request = new grpcPuppet.ContactAliasRequest()
      request.setId(contactId)

      const response = await util.promisify(
        this.grpcManager.client.contactAlias
          .bind(this.grpcManager.client),
      )(request)

      const result = response.getAlias()
      if (result) {
        return result
      }

      {
        // DEPRECATED, will be removed after Dec 31, 2022
        const aliasWrapper = response.getAliasStringValueDeprecated()

        if (!aliasWrapper) {
          throw new Error('can not get aliasWrapper')
        }

        return aliasWrapper.getValue()
      }
    }

    /**
     * Set alias
     */
    const request = new grpcPuppet.ContactAliasRequest()
    request.setId(contactId)
    request.setAlias(alias || '')   // null -> '', in server, we treat '' as null

    {
      // DEPRECATED, will be removed after Dec 31, 2022
      const aliasWrapper = new StringValue()
      aliasWrapper.setValue(alias || '')  // null -> '', in server, we treat '' as null
      request.setAliasStringValueDeprecated(aliasWrapper)
    }

    await util.promisify(
      this.grpcManager.client.contactAlias
        .bind(this.grpcManager.client),
    )(request)
  }

  override async contactPhone (contactId: string, phoneList: string[]): Promise<void> {
    this.log.verbose('PuppetService', 'contactPhone(%s, %s)', contactId, phoneList)

    const request = new grpcPuppet.ContactPhoneRequest()
    request.setContactId(contactId)
    request.setPhonesList(phoneList)

    await util.promisify(
      this.grpcManager.client.contactPhone
        .bind(this.grpcManager.client),
    )(request)
  }

  override async contactCorporationRemark (contactId: string, corporationRemark: string | null) {
    this.log.verbose('PuppetService', 'contactCorporationRemark(%s, %s)', contactId, corporationRemark)

    const request = new grpcPuppet.ContactCorporationRemarkRequest()
    request.setContactId(contactId)
    if (corporationRemark) {
      request.setCorporationRemark(corporationRemark)
    }

    {
      // DEPRECATED, will be removed after Dec 31, 2022
      const corporationRemarkWrapper = new StringValue()
      if (corporationRemark) {
        corporationRemarkWrapper.setValue(corporationRemark)
        request.setCorporationRemarkStringValueDeprecated(corporationRemarkWrapper)
      }
    }

    await util.promisify(
      this.grpcManager.client.contactCorporationRemark
        .bind(this.grpcManager.client),
    )(request)
  }

  override async contactDescription (contactId: string, description: string | null) {
    this.log.verbose('PuppetService', 'contactDescription(%s, %s)', contactId, description)

    const request = new grpcPuppet.ContactDescriptionRequest()
    request.setContactId(contactId)
    if (description) {
      request.setDescription(description)
    }

    {
      // DEPRECATED, will be removed after Dec 31, 2022
      const descriptionWrapper = new StringValue()
      if (description) {
        descriptionWrapper.setValue(description)
        request.setDescriptionStringValueDeprecated(descriptionWrapper)
      }
    }

    await util.promisify(
      this.grpcManager.client.contactDescription
        .bind(this.grpcManager.client),
    )(request)
  }

  override async contactList (): Promise<string[]> {
    this.log.verbose('PuppetService', 'contactList()')

    const response = await util.promisify(
      this.grpcManager.client.contactList
        .bind(this.grpcManager.client),
    )(new grpcPuppet.ContactListRequest())

    return response.getIdsList()
  }

  override async contactAvatar (contactId: string)                          : Promise<FileBoxInterface>
  override async contactAvatar (contactId: string, file: FileBoxInterface)  : Promise<void>

  override async contactAvatar (contactId: string, fileBox?: FileBoxInterface): Promise<void | FileBoxInterface> {
    this.log.verbose('PuppetService', 'contactAvatar(%s)', contactId)

    /**
     * 1. set
     */
    if (fileBox) {
      const request = new grpcPuppet.ContactAvatarRequest()
      request.setId(contactId)

      const files = this.fileBoxSerializer()
      request.setFileBox(await files.serialize(fileBox))

      files.assertCurrent()
      await util.promisify(
        this.grpcManager.client.contactAvatar
          .bind(this.grpcManager.client),
      )(request)

      return
    }

    /**
     * 2. get
     */
    const request = new grpcPuppet.ContactAvatarRequest()
    request.setId(contactId)

    const Box = this.FileBoxUuid
    const response = await util.promisify(
      this.grpcManager.client.contactAvatar
        .bind(this.grpcManager.client),
    )(request)

    let jsonText: string
    jsonText = response.getFileBox()

    {
      // DEPRECATED, will be removed after Dec 31, 2022
      const deprecated = true
      void deprecated

      if (!jsonText) {
        const textWrapper = response.getFileboxStringValueDeprecated()
        if (!textWrapper) {
          throw new Error('can not get textWrapper')
        }
        jsonText = textWrapper.getValue()
      }
    }

    return Box.fromJSON(jsonText)
  }

  override async contactRawPayload (id: string): Promise<PUPPET.payloads.Contact> {
    this.log.verbose('PuppetService', 'contactRawPayload(%s)', id)

    const cachedPayload = await this._payloadStore.contact?.get(id)
    if (cachedPayload) {
      this.log.silly('PuppetService', 'contactRawPayload(%s) cache HIT', id)
      return cachedPayload
    }

    const request = new grpcPuppet.ContactPayloadRequest()
    request.setId(id)

    const response = await util.promisify(
      this.grpcManager.client.contactPayload
        .bind(this.grpcManager.client),
    )(request)

    const payload: PUPPET.payloads.Contact = {
      address     : response.getAddress(),
      alias       : response.getAlias(),
      avatar      : response.getAvatar(),
      city        : response.getCity(),
      corporation : response.getCorporation(),
      coworker    : response.getCoworker(),
      description : response.getDescription(),
      friend      : response.getFriend(),
      gender      : response.getGender() as number,
      /**
       * Huan(202203): rename `getWeixin()` to `getHandle()` in v2.0.0
       *  @link https://github.com/wechaty/grpc/issues/174
       */
      handle      : response.getWeixin(),
      id          : response.getId(),
      name        : response.getName(),
      phone       : response.getPhonesList(),
      province    : response.getProvince(),
      signature   : response.getSignature(),
      star        : response.getStar(),
      title       : response.getTitle(),
      type        : response.getType() as number,
      /**
       * `weixin` is deprecated, will be removed after Dec 31, 2022
       * use `handle` instead.
       */
      weixin        : response.getWeixin(),
      additionalInfo: response.getAdditionalInfo(),
      tags          : response.getTagIdsList(),
      realName      : response.getRealName(),
      aka           : response.getAka(),
    }

    await this._payloadStore.contact?.set(id, payload)
    this.log.silly('PuppetService', 'contactRawPayload(%s) cache SET', id)

    return payload
  }

  override async contactRawPayloadParser (payload: PUPPET.payloads.Contact): Promise<PUPPET.payloads.Contact> {
    // this.log.silly('PuppetService', 'contactRawPayloadParser({id:%s})', payload.id)
    // passthrough
    return payload
  }

  override async batchContactRawPayload (contactIdList: string[]): Promise<Map<string, PUPPET.payloads.Contact>> {
    this.log.verbose('PuppetService', 'batchContactRawPayload(%s)', contactIdList)

    const result = new Map<string, PUPPET.payloads.Contact>()
    const contactIdSet = new Set<string>(contactIdList)
    const needGetSet = new Set<string>()
    for (const contactId of contactIdSet) {
      const cachedContactPayload = await this._payloadStore.contact?.get(contactId)
      if (cachedContactPayload) {
        result.set(contactId, cachedContactPayload)
      } else {
        needGetSet.add(contactId)
      }
    }

    if (needGetSet.size > 0) {
      try {
        const request = new grpcPuppet.BatchContactPayloadRequest()
        request.setIdsList(Array.from(needGetSet))

        const response = await util.promisify(
          this.grpcManager.client.batchContactPayload
            .bind(this.grpcManager.client),
        )(request)

        const payloads = response.getContactPayloadsList()
        for (const payload of payloads) {
          const contactId = payload.getId()
          const puppetPayload = contactPbToPayload(payload)
          result.set(contactId, puppetPayload)
          await this._payloadStore.contact?.set(contactId, puppetPayload)
        }
      } catch (e) {
        this.log.error('PuppetService', 'batchContactRawPayload(%s, %s) error: %s, use one by one method', contactIdList, needGetSet, e)
        for (const contactId of needGetSet) {
          const payload = await this.contactRawPayload(contactId)
          result.set(contactId, payload)
        }
      }
    }
    return result
  }

  override async contactPayloadModify (contactId: string, payload: Partial<PUPPET.payloads.Contact>): Promise<void> {
    this.log.verbose('PuppetService', 'contactPayloadModify(%s, %s)', contactId, JSON.stringify(payload))

    const request = new grpcPuppet.ContactPayloadModifyRequest()
    request.setId(contactId)
    if (payload.id) {
      throw new Error('cannot modify contactId')
    }
    if (typeof payload.gender !== 'undefined') { request.setGender(payload.gender) }
    if (typeof payload.type !== 'undefined') { request.setType(payload.type) }
    if (typeof payload.name !== 'undefined') { request.setName(payload.name) }
    if (typeof payload.avatar !== 'undefined') { request.setAvatar(payload.avatar) }
    if (typeof payload.address !== 'undefined') { request.setAddress(payload.address) }
    if (typeof payload.alias !== 'undefined') { request.setAlias(payload.alias) }
    if (typeof payload.city !== 'undefined') { request.setCity(payload.city) }
    if (typeof payload.friend !== 'undefined') { request.setFriend(payload.friend) }
    if (typeof payload.province !== 'undefined') { request.setProvince(payload.province) }
    if (typeof payload.star !== 'undefined') { request.setStar(payload.star) }
    if (typeof payload.weixin !== 'undefined') { request.setWeixin(payload.weixin) }
    if (typeof payload.corporation !== 'undefined') { request.setCorporation(payload.corporation) }
    if (typeof payload.title !== 'undefined') { request.setTitle(payload.title) }
    if (typeof payload.description !== 'undefined') { request.setDescription(payload.description) }
    if (typeof payload.coworker !== 'undefined') { request.setCoworker(payload.coworker) }
    if (typeof payload.phone !== 'undefined') {
      request.setPhonesList(payload.phone)
      if (payload.phone.length === 0) {
        request.setClearPhones(true)
      }
    }
    if (typeof payload.additionalInfo !== 'undefined') { request.setAdditionalInfo(payload.additionalInfo) }
    if (typeof payload.tags !== 'undefined') {
      request.setTagIdsList(payload.tags)
      if (payload.tags.length === 0) {
        request.setClearTagIds(true)
      }
    }

    await util.promisify(
      this.grpcManager.client.contactPayloadModify
        .bind(this.grpcManager.client),
    )(request)

  }

  override async contactSelfName (name: string): Promise<void> {
    this.log.verbose('PuppetService', 'contactSelfName(%s)', name)

    const request = new grpcPuppet.ContactSelfNameRequest()
    request.setName(name)

    await util.promisify(
      this.grpcManager.client.contactSelfName
        .bind(this.grpcManager.client),
    )(request)
  }

  override async contactSelfRealName (realName: string): Promise<void> {
    this.log.verbose('PuppetService', 'contactSelfRealName(%s)', realName)

    const request = new grpcPuppet.ContactSelfRealNameRequest()
    request.setRealName(realName)

    await util.promisify(
      this.grpcManager.client.contactSelfRealName
        .bind(this.grpcManager.client),
    )(request)
  }

  override async contactSelfAka (aka: string): Promise<void> {
    this.log.verbose('PuppetService', 'contactSelfAka(%s)', aka)

    const request = new grpcPuppet.ContactSelfAkaRequest()
    request.setAka(aka)

    await util.promisify(
      this.grpcManager.client.contactSelfAka
        .bind(this.grpcManager.client),
    )(request)
  }

  override async contactSelfQRCode (): Promise<string> {
    this.log.verbose('PuppetService', 'contactSelfQRCode()')

    const response = await util.promisify(
      this.grpcManager.client.contactSelfQRCode
        .bind(this.grpcManager.client),
    )(new grpcPuppet.ContactSelfQRCodeRequest())

    return response.getQrcode()
  }

  override async contactSelfSignature (signature: string): Promise<void> {
    this.log.verbose('PuppetService', 'contactSelfSignature(%s)', signature)

    const request = new grpcPuppet.ContactSelfSignatureRequest()
    request.setSignature(signature)

    await util.promisify(
      this.grpcManager.client.contactSelfSignature
        .bind(this.grpcManager.client),
    )(request)
  }

  override async contactSelfRoomAlias (roomId: string, alias: string): Promise<void> {
    this.log.verbose('PuppetService', 'contactSelfRoomAlias(%s, %s)', roomId, alias)

    const request = new grpcPuppet.ContactSelfRoomAliasRequest()
    request.setRoomId(roomId)
    request.setAlias(alias)

    await util.promisify(
      this.grpcManager.client.contactSelfRoomAlias
        .bind(this.grpcManager.client),
    )(request)
  }

  override async contactDelete (contactId: string): Promise<void> {
    this.log.verbose('PuppetService', 'contactDelete(%s)', contactId)
    const request = new grpcPuppet.ContactDeleteRequest()
    request.setContactId(contactId)

    await util.promisify(
      this.grpcManager.client.contactDelete
        .bind(this.grpcManager.client),
    )(request)
  }

  /**
   *
   * Conversation
   *
   */
  override async conversationReadMark (
    conversationId: string,
    hasRead = true,
  ) : Promise<void> {
    this.log.verbose('PuppetService', 'conversationMarkRead(%s, %s)', conversationId, hasRead)

    const request = new grpcPuppet.ConversationReadRequest()
    request.setConversationId(conversationId)
    request.setHasRead(hasRead)
    await util.promisify(
      this.grpcManager.client.conversationRead
        .bind(this.grpcManager.client),
    )(request)

  }

  /**
   *
   * Message
   *
   */
  override async messageMiniProgram (
    messageId: string,
  ): Promise<PUPPET.payloads.MiniProgram> {
    this.log.verbose('PuppetService', 'messageMiniProgram(%s)', messageId)

    const request = new grpcPuppet.MessageMiniProgramRequest()
    request.setId(messageId)

    const response = await util.promisify(
      this.grpcManager.client.messageMiniProgram
        .bind(this.grpcManager.client),
    )(request)

    let miniProgramPayload = response.getMiniProgram()?.toObject()
    if (!miniProgramPayload) {
      /**
       * Deprecated: will be removed after Dec 22, 2022
       */
      const jsonText = response.getMiniProgramDeprecated()
      miniProgramPayload = JSON.parse(jsonText)
    }

    const payload: PUPPET.payloads.MiniProgram = {
      ...miniProgramPayload,
    }

    return payload
  }

  override async messageLocation (
    messageId: string,
  ): Promise<PUPPET.payloads.Location> {
    this.log.verbose('PuppetService', 'messageLocation(%s)', messageId)

    const request = new grpcPuppet.MessageLocationRequest()
    request.setId(messageId)

    const response = await util.promisify(
      this.grpcManager.client.messageLocation
        .bind(this.grpcManager.client),
    )(request)

    const locationPayload = response.getLocation()
    const payload: PUPPET.payloads.Location = {
      accuracy: locationPayload?.getAccuracy() || 0,
      address: locationPayload?.getAddress() || 'No Address',
      latitude: locationPayload?.getLatitude() || 0,
      longitude: locationPayload?.getLongitude() || 0,
      name: locationPayload?.getName() || 'No Name',
    }

    return payload
  }

  override async messageImage (
    messageId: string,
    imageType: PUPPET.types.Image,
  ): Promise<FileBoxInterface> {
    this.log.verbose('PuppetService', 'messageImage(%s, %s[%s])',
      messageId,
      imageType,
      PUPPET.types.Image[imageType],
    )
    const request = new grpcPuppet.MessageImageRequest()
    request.setId(messageId)
    request.setType(imageType)

    const Box = this.FileBoxUuid
    const response = await util.promisify(
      this.grpcManager.client.messageImage
        .bind(this.grpcManager.client),
    )(request)

    const jsonText = response.getFileBox()

    if (jsonText) {
      return Box.fromJSON(jsonText)
    }

    throw new Error(`failed to get image filebox for message ${messageId}`)
  }

  override async messageContact (
    messageId: string,
  ): Promise<string> {
    this.log.verbose('PuppetService', 'messageContact(%s)', messageId)

    const request = new grpcPuppet.MessageContactRequest()
    request.setId(messageId)

    const response = await util.promisify(
      this.grpcManager.client.messageContact
        .bind(this.grpcManager.client),
    )(request)

    const contactId = response.getId()
    return contactId
  }

  override async messageChannel (
    messageId: string,
  ): Promise<PUPPET.payloads.Channel> {
    this.log.verbose('PuppetService', 'messageChannel(%s)', messageId)

    const request = new grpcPuppet.MessageChannelRequest()
    request.setId(messageId)

    const response = await util.promisify(
      this.grpcManager.client.messageChannel
        .bind(this.grpcManager.client),
    )(request)

    const payload = channelPbToPayload(response.getChannel()!)

    return payload
  }

  override async messageChannelCard (
    messageId: string,
  ): Promise<PUPPET.payloads.ChannelCard> {
    this.log.verbose('PuppetService', 'messageChannelCard(%s)', messageId)

    const request = new grpcPuppet.MessageChannelCardRequest()
    request.setId(messageId)

    const response = await util.promisify(
      this.grpcManager.client.messageChannelCard
        .bind(this.grpcManager.client),
    )(request)

    const payload = channelCardPbToPayload(response.getChannelCard()!)

    return payload
  }

  override async messageCallRecord (
    messageId: string,
  ): Promise<PUPPET.payloads.CallRecord> {
    this.log.verbose('PuppetService', 'messageCallRecord(%s)', messageId)

    const request = new grpcPuppet.MessageCallRecordRequest()
    request.setId(messageId)

    const response = await util.promisify(
      this.grpcManager.client.messageCallRecord
        .bind(this.grpcManager.client),
    )(request)

    const payload = callRecordPbToPayload(response.getCallRecord()!)

    return payload
  }

  override async callInvite (
    contactIds: string[],
    media: PUPPET.types.CallMediaType,
  ): Promise<string> {
    this.log.verbose('PuppetService', 'callInvite(%s, %s)', contactIds, media)

    const request = new grpcPuppet.CallInviteRequest()
    request.setContactIdsList(contactIds)
    request.setMedia(puppetCallMediaTypeToGrpc(media))

    const response = await util.promisify(
      this.grpcManager.client.callInvite
        .bind(this.grpcManager.client),
    )(request)

    const callId = response.getCallId()
    if (!callId) {
      throw new Error('callInvite: puppet server returned empty call_id')
    }

    return callId
  }

  override async callInviteWithMedia (
    contactIds : string[],
    file?      : FileBoxInterface,
    options?   : CallInviteWithMediaOptions,
  ): Promise<string> {
    this.log.verbose('PuppetService', 'callInviteWithMedia(%s, %s, %s)',
      contactIds,
      file?.name,
      JSON.stringify(options),
    )

    const request = new grpcPuppet.CallInviteWithMediaRequest()
    request.setContactIdsList(contactIds)
    const files = this.fileBoxSerializer()
    if (file) {
      request.setFileBox(await files.serialize(file))
    }
    request.setHangupOnFinish(options?.hangupOnFinish ?? false)
    request.setHangupDelayMs(options?.hangupDelayMs ?? 0)

    files.assertCurrent()
    const response = await util.promisify(
      this.grpcManager.client.callInviteWithMedia
        .bind(this.grpcManager.client),
    )(request)

    const callId = response.getCallId()
    if (!callId) {
      throw new Error('callInviteWithMedia: puppet server returned empty call_id')
    }

    return callId
  }

  override async callAdd (
    callId: string,
    contactIds: string[],
  ): Promise<void> {
    this.log.verbose('PuppetService', 'callAdd(%s, %s)', callId, contactIds)

    const request = new grpcPuppet.CallAddRequest()
    request.setCallId(callId)
    request.setContactIdsList(contactIds)

    await this.grpcUnary(
      this.grpcManager.client.callAdd,
      request,
    )
  }

  override async callAccept (
    callId: string,
  ): Promise<void> {
    this.log.verbose('PuppetService', 'callAccept(%s)', callId)

    const request = new grpcPuppet.CallAcceptRequest()
    request.setCallId(callId)

    await this.grpcUnary(
      this.grpcManager.client.callAccept,
      request,
    )
  }

  override async callReject (
    callId: string,
    reason?: string,
  ): Promise<void> {
    this.log.verbose('PuppetService', 'callReject(%s, %s)', callId, reason)

    const request = new grpcPuppet.CallRejectRequest()
    request.setCallId(callId)
    if (reason !== undefined && reason !== '') {
      request.setReason(reason)
    }

    await this.grpcUnary(
      this.grpcManager.client.callReject,
      request,
    )
  }

  override async callCancel (
    callId: string,
  ): Promise<void> {
    this.log.verbose('PuppetService', 'callCancel(%s)', callId)

    const request = new grpcPuppet.CallCancelRequest()
    request.setCallId(callId)

    await this.grpcUnary(
      this.grpcManager.client.callCancel,
      request,
    )
  }

  override async callHangup (
    callId: string,
    reason?: string,
  ): Promise<void> {
    this.log.verbose('PuppetService', 'callHangup(%s, %s)', callId, reason)

    const request = new grpcPuppet.CallHangupRequest()
    request.setCallId(callId)
    if (reason !== undefined && reason !== '') {
      request.setReason(reason)
    }

    await this.grpcUnary(
      this.grpcManager.client.callHangup,
      request,
    )
  }

  override async callMediaEndpoint (
    callId: string,
  ): Promise<PUPPET.payloads.CallMediaEndpoint> {
    this.log.verbose('PuppetService', 'callMediaEndpoint(%s)', callId)

    const request = new grpcPuppet.CallMediaEndpointRequest()
    request.setCallId(callId)

    const response = await util.promisify(
      this.grpcManager.client.callMediaEndpoint
        .bind(this.grpcManager.client),
    )(request)

    const url   = response.getUrl()
    const token = response.getToken()
    if (!url || !token) {
      throw new Error('callMediaEndpoint: puppet server returned empty url or token')
    }

    const payload: PUPPET.payloads.CallMediaEndpoint = {
      url,
      token,
    }

    if (response.hasExpiresAt()) {
      payload.expiresAt = millisecondsFromTimestamp(response.getExpiresAt()!)
    }

    const protocol = response.getProtocol()
    if (protocol) {
      payload.protocol = protocol
    }

    return payload
  }

  override async callRawPayload (callId: string): Promise<grpcPuppet.CallPayloadResponse.AsObject> {
    this.log.verbose('PuppetService', 'callRawPayload(%s)', callId)

    const request = new grpcPuppet.CallPayloadRequest()
    request.setId(callId)

    const response = await util.promisify(
      this.grpcManager.client.callPayload
        .bind(this.grpcManager.client),
    )(request)

    return response.toObject()
  }

  override async callRawPayloadParser (rawPayload: grpcPuppet.CallPayloadResponse.AsObject): Promise<PUPPET.payloads.Call> {
    // Intentionally uses the module-level `log` instead of `this.log`: the
    // matching unit spec invokes this parser via `prototype.call({}, raw)` and
    // never binds a real PuppetService instance. Keep this `this`-free so that
    // contract survives the pluggable-logger migration.
    log.verbose('PuppetService', 'callRawPayloadParser({id:%s})', rawPayload.id)

    const media = grpcCallTypeToPuppetMedia(rawPayload.media)
    if (media === undefined) {
      throw new Error('callRawPayloadParser: media is required (got CALL_TYPE_UNKNOWN on the wire)')
    }

    if (rawPayload.startTime === undefined) {
      throw new Error('callRawPayloadParser: startTime is required')
    }

    const payload: PUPPET.payloads.Call = {
      id           : rawPayload.id,
      participants : rawPayload.participantsList,
      media,
      startTime    : millisecondsFromTimestampObject(rawPayload.startTime),
    }

    if (rawPayload.starter) {
      payload.starter = rawPayload.starter
    }

    if (rawPayload.endTime !== undefined) {
      payload.endTime = millisecondsFromTimestampObject(rawPayload.endTime)
    }

    return payload
  }

  override async messageChatHistory (
    messageId: string,
  ): Promise<PUPPET.payloads.ChatHistory[]> {
    this.log.verbose('PuppetService', 'messageChatHistory(%s)', messageId)

    const request = new grpcPuppet.MessageChatHistoryRequest()
    request.setId(messageId)

    const Box = this.FileBoxUuid
    const response = await util.promisify(
      this.grpcManager.client.messageChatHistory
        .bind(this.grpcManager.client),
    )(request)

    const payload = chatHistoryPbToPayload(Box, response.getChatHistoryListList()!)

    return payload
  }

  override async messageSendMiniProgram (
    conversationId     : string,
    miniProgramPayload : PUPPET.payloads.MiniProgram,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'messageSendMiniProgram(%s, "%s")', conversationId, JSON.stringify(miniProgramPayload))

    const request = new grpcPuppet.MessageSendMiniProgramRequest()
    request.setConversationId(conversationId)

    const pbMiniProgramPayload = new grpcPuppet.MiniProgramPayload()
    if (miniProgramPayload.appid)       { pbMiniProgramPayload.setAppid(miniProgramPayload.appid) }
    if (miniProgramPayload.description) { pbMiniProgramPayload.setDescription(miniProgramPayload.description) }
    if (miniProgramPayload.iconUrl)     { pbMiniProgramPayload.setIconUrl(miniProgramPayload.iconUrl) }
    if (miniProgramPayload.pagePath)    { pbMiniProgramPayload.setPagePath(miniProgramPayload.pagePath) }
    if (miniProgramPayload.shareId)     { pbMiniProgramPayload.setShareId(miniProgramPayload.shareId) }
    if (miniProgramPayload.thumbKey)    { pbMiniProgramPayload.setThumbKey(miniProgramPayload.thumbKey) }
    if (miniProgramPayload.thumbUrl)    { pbMiniProgramPayload.setThumbUrl(miniProgramPayload.thumbUrl) }
    if (miniProgramPayload.title)       { pbMiniProgramPayload.setTitle(miniProgramPayload.title) }
    if (miniProgramPayload.username)    { pbMiniProgramPayload.setUsername(miniProgramPayload.username) }
    request.setMiniProgram(pbMiniProgramPayload)

    /**
     * Deprecated: will be removed after Dec 31, 2022
     */
    request.setMiniProgramDeprecated(JSON.stringify(miniProgramPayload))

    this.log.info('PuppetService', `messageSendMiniProgram(${conversationId}, ${miniProgramPayload.description}) about to call grpc`)
    const response = await util.promisify(
      this.grpcManager.client.messageSendMiniProgram
        .bind(this.grpcManager.client),
    )(request)

    const messageId = response.getId()
    this.log.info('PuppetService', `messageSendMiniProgram(${conversationId}, ${miniProgramPayload.description}) grpc called, messageId: ${messageId}`)

    if (messageId) {
      return messageId
    }

    {
      /**
       * Huan(202110): Deprecated: will be removed after Dec 31, 2022
       */
      const messageIdWrapper = response.getIdStringValueDeprecated()

      if (messageIdWrapper) {
        return messageIdWrapper.getValue()
      }
    }
  }

  override async messageSendLocation (
    conversationId: string,
    locationPayload: PUPPET.payloads.Location,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'messageSendLocation(%s)', conversationId, JSON.stringify(locationPayload))

    const request = new grpcPuppet.MessageSendLocationRequest()
    request.setConversationId(conversationId)

    const pbLocationPayload = new grpcPuppet.LocationPayload()
    pbLocationPayload.setAccuracy(locationPayload.accuracy)
    pbLocationPayload.setAddress(locationPayload.address)
    pbLocationPayload.setLatitude(locationPayload.latitude)
    pbLocationPayload.setLongitude(locationPayload.longitude)
    pbLocationPayload.setName(locationPayload.name)
    request.setLocation(pbLocationPayload)

    this.log.info('PuppetService', `messageSendLocation(${conversationId}, ${locationPayload.name}) about to call grpc`)
    const response = await util.promisify(
      this.grpcManager.client.messageSendLocation
        .bind(this.grpcManager.client),
    )(request)

    const id = response.getId()
    this.log.info('PuppetService', `messageSendMiniProgram(${conversationId}, ${locationPayload.name}) grpc called, messageId: ${id}`)

    if (id) {
      return id
    }
  }

  override async messageSendChannel (
    conversationId: string,
    channelPayload: PUPPET.payloads.Channel,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'messageSendChannel(%s, "%s")', conversationId, JSON.stringify(channelPayload))

    const request = new grpcPuppet.MessageSendChannelRequest()
    request.setConversationId(conversationId)

    const pbChannelPayload = channelPayloadToPb(grpcPuppet, channelPayload)

    request.setChannel(pbChannelPayload)

    this.log.info('PuppetService', `messageSendChannel(${conversationId}, ${channelPayload.desc}) about to call grpc`)
    const response = await util.promisify(
      this.grpcManager.client.messageSendChannel
        .bind(this.grpcManager.client),
    )(request)

    const messageId = response.getId()
    this.log.info('PuppetService', `messageSendChannel(${conversationId}, ${channelPayload.desc}) grpc called, messageId: ${messageId}`)

    if (messageId) {
      return messageId
    }
  }

  override async messageSendChannelCard (
    conversationId: string,
    channelCardPayload: PUPPET.payloads.ChannelCard,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'messageSendChannelCard(%s, "%s")', conversationId, JSON.stringify(channelCardPayload))

    const request = new grpcPuppet.MessageSendChannelCardRequest()
    request.setConversationId(conversationId)

    const pbChannelCardPayload = channelCardPayloadToPb(grpcPuppet, channelCardPayload)

    request.setChannelCard(pbChannelCardPayload)

    this.log.info('PuppetService', `messageSendChannelCard(${conversationId}, ${channelCardPayload.nickname}) about to call grpc`)
    const response = await util.promisify(
      this.grpcManager.client.messageSendChannelCard
        .bind(this.grpcManager.client),
    )(request)

    const messageId = response.getId()
    this.log.info('PuppetService', `messageSendChannelCard(${conversationId}, ${channelCardPayload.nickname}) grpc called, messageId: ${messageId}`)

    if (messageId) {
      return messageId
    }
  }

  override async messageRecall (
    messageId: string,
  ): Promise<boolean> {
    this.log.verbose('PuppetService', 'messageRecall(%s)', messageId)

    const request = new grpcPuppet.MessageRecallRequest()
    request.setId(messageId)

    const response = await util.promisify(
      this.grpcManager.client.messageRecall
        .bind(this.grpcManager.client),
    )(request)

    return response.getSuccess()
  }

  override async messageFile (id: string): Promise<FileBoxInterface> {
    this.log.verbose('PuppetService', 'messageFile(%s)', id)

    const request = new grpcPuppet.MessageFileRequest()
    request.setId(id)
    const Box = this.FileBoxUuid
    const response = await util.promisify(
      this.grpcManager.client.messageFile
        .bind(this.grpcManager.client),
    )(request)

    const jsonText = response.getFileBox()
    if (jsonText) {
      return Box.fromJSON(jsonText)
    }

    throw new Error(`failed to get filebox for message ${id}`)
  }

  override async messageVoice (id: string): Promise<FileBoxInterface> {
    this.log.verbose('PuppetService', 'messageVoice(%s)', id)

    const request = new grpcPuppet.MessageVoiceRequest()
    request.setId(id)
    const Box = this.FileBoxUuid
    const response = await util.promisify(
      this.grpcManager.client.messageVoice
        .bind(this.grpcManager.client),
    )(request)

    const jsonText = response.getFileBox()
    if (jsonText) {
      return Box.fromJSON(jsonText)
    }

    throw new Error(`failed to get voice filebox for message ${id}`)
  }

  override async messageVoiceText (id: string): Promise<PUPPET.payloads.VoiceText> {
    this.log.verbose('PuppetService', 'messageVoiceText(%s)', id)

    const request = new grpcPuppet.MessageVoiceTextRequest()
    request.setId(id)
    const response = await util.promisify(
      this.grpcManager.client.messageVoiceText
        .bind(this.grpcManager.client),
    )(request)

    return {
      text     : response.getText(),
      noSpeech : response.getNoSpeech(),
    }
  }

  override async messagePreview (id: string): Promise<FileBoxInterface | undefined> {
    this.log.verbose('PuppetService', 'messagePreview(%s)', id)

    const request = new grpcPuppet.MessagePreviewRequest()
    request.setId(id)
    const Box = this.FileBoxUuid
    const response = await util.promisify(
      this.grpcManager.client.messagePreview
        .bind(this.grpcManager.client),
    )(request)

    const jsonText = response.getFileBox()
    if (jsonText) {
      return Box.fromJSON(jsonText)
    }
    return undefined
  }

  override async messageForward (
    conversationId: string,
    messageIds: string | string[],
  ): Promise<string | void> {
    this.log.verbose('PuppetService', 'messageForward(%s, %s)', conversationId, messageIds)

    const request = new grpcPuppet.MessageForwardRequest()
    request.setConversationId(conversationId)
    if (Array.isArray(messageIds)) {
      request.setMessageIdsList(messageIds)
      if (messageIds.length === 1) {
        request.setMessageId(messageIds[0] as string)
      }
    } else {
      request.setMessageId(messageIds)
    }

    this.log.info('PuppetService', `messageForward(${conversationId}, ${messageIds}) about to call grpc`)
    const response = await util.promisify(
      this.grpcManager.client.messageForward
        .bind(this.grpcManager.client),
    )(request)

    const forwardedMessageId = response.getId()
    this.log.info('PuppetService', `messageForward(${conversationId}, ${messageIds}) grpc called, messageId: ${forwardedMessageId}`)

    if (forwardedMessageId) {
      return forwardedMessageId
    }

    {
      /**
       * Huan(202110): Deprecated: will be removed after Dec 31, 2022
       */
      const messageIdWrapper = response.getIdStringValueDeprecated()

      if (messageIdWrapper) {
        return messageIdWrapper.getValue()
      }
    }
  }

  override async messageRawPayload (id: string): Promise<PUPPET.payloads.Message> {
    this.log.verbose('PuppetService', 'messageRawPayload(%s)', id)

    // const cachedPayload = await this.payloadStore.message?.get(id)
    // if (cachedPayload) {
    //   this.log.silly('PuppetService', 'messageRawPayload(%s) cache HIT', id)
    //   return cachedPayload
    // }

    const request = new grpcPuppet.MessagePayloadRequest()
    request.setId(id)

    const response = await util.promisify(
      this.grpcManager.client.messagePayload
        .bind(this.grpcManager.client),
    )(request)

    let timestamp
    const receiveTime = response.getReceiveTime()
    if (receiveTime) {
      timestamp = millisecondsFromTimestamp(receiveTime)
    } else {
      // Deprecated: will be removed after Dec 31, 2022
      timestamp = response.getTimestampDeprecated()
    }

    const payload: PUPPET.payloads.Message = {
      filename      : response.getFilename(),
      id            : response.getId(),
      listenerId    : response.getListenerId(),
      mentionIdList : response.getMentionIdsList(),
      roomId        : response.getRoomId(),
      talkerId      : response.getTalkerId(),
      text          : response.getText(),
      timestamp,
      type          : response.getType() as number,
      quoteId       : response.getQuoteId(),
      additionalInfo: response.getAdditionalInfo(),
      textContent   : [],
    }

    const textContentListPb = response.getTextContentsList()
    for (const textContentPb of textContentListPb) {
      const type = textContentPb.getType()
      const contentData = {
        type,
        text: textContentPb.getText(),
      } as PUPPET.types.TextContent
      switch (contentData.type) {
        case PUPPET.types.TextContentType.Regular:
          break
        case PUPPET.types.TextContentType.At: {
          const data = textContentPb.getData()
          const contactId = data?.getContactId()
          contentData.data = {
            contactId: contactId || '',
          }
          break
        }
        default:
          this.log.warn('PuppetService', `unknown text content type ${type}`)
      }
      payload.textContent?.push(contentData)
    }

    // this.log.silly('PuppetService', 'messageRawPayload(%s) cache SET', id)
    // await this.payloadStore.message?.set(id, payload)

    return payload
  }

  override async messageRawPayloadParser (payload: PUPPET.payloads.Message): Promise<PUPPET.payloads.Message> {
    // this.log.silly('PuppetService', 'messagePayload({id:%s})', payload.id)
    // passthrough
    return payload
  }

  override async messageSendText (
    conversationId : string,
    text           : string,
    options?       : PUPPET.types.MessageSendTextOptions,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'messageSend(%s, %s)', conversationId, text)
    let mentionIdList
    let quoteId
    if (Array.isArray(options)) {
      mentionIdList = options
    } else {
      mentionIdList = options?.mentionIdList
      quoteId = options?.quoteId
    }
    const request = new grpcPuppet.MessageSendTextRequest()
    request.setConversationId(conversationId)
    request.setText(text)
    if (typeof mentionIdList !== 'undefined') {
      request.setMentionalIdsList(mentionIdList)
    }
    if (typeof quoteId !== 'undefined') {
      request.setQuoteId(quoteId)
    }

    this.log.info('PuppetService', `messageSend(${conversationId}, ${text}) about to call grpc`)
    const response = await util.promisify(
      this.grpcManager.client.messageSendText
        .bind(this.grpcManager.client),
    )(request)

    const messageId = response.getId()
    this.log.info('PuppetService', `messageSend(${conversationId}, ${text}) grpc called, messageId: ${messageId}`)

    if (messageId) {
      return messageId
    }

    {
      /**
       * Huan(202110): Deprecated: will be removed after Dec 31, 2022
       */
      const messageIdWrapper = response.getIdStringValueDeprecated()

      if (messageIdWrapper) {
        return messageIdWrapper.getValue()
      }
    }
  }

  override async messageBatchSendText (
    conversationIds : string[],
    text            : string,
    batchTaskId?    : string,
  ): Promise<MessageBatchSendResponse> {
    this.log.verbose('PuppetService', 'messageBatchSendText(%s)', conversationIds.join(','))

    const request = new grpcPuppet.MessageBatchSendTextRequest()
    request.setConversationIdsList(conversationIds)
    request.setText(text)
    if (batchTaskId) {
      request.setBatchTaskId(batchTaskId)
    }

    const response = await this.grpcUnary<grpcPuppet.MessageBatchSendTextRequest, grpcPuppet.MessageBatchSendTextResponse>(
      this.grpcManager.client.messageBatchSendText,
      request,
    )

    return grpcBatchResultsToPayload(response)
  }

  override async messageBatchSendFile (
    conversationIds : string[],
    fileBox         : FileBoxInterface,
    batchTaskId?    : string,
  ): Promise<MessageBatchSendResponse> {
    this.log.verbose('PuppetService', 'messageBatchSendFile(%s)', conversationIds.join(','))

    const manager = this.grpcManager
    const client = manager.client
    const assertCurrent = (): void => {
      if (this._grpcManager !== manager || manager.client !== client) {
        throw new Error('File send interrupted by stop or client replacement')
      }
    }
    const request = new grpcPuppet.MessageBatchSendFileRequest()
    request.setConversationIdsList(conversationIds)
    const files = this.fileBoxSerializer(stream => uploadFileBoxForRun(client, stream, assertCurrent))
    request.setFileBox(await files.serialize(fileBox))
    if (batchTaskId) {
      request.setBatchTaskId(batchTaskId)
    }

    files.assertCurrent()
    assertCurrent()
    const response = await util.promisify(client.messageBatchSendFile.bind(client))(request)

    return grpcBatchResultsToPayload(response)
  }

  override async messageBatchForward (
    conversationIds : string[],
    messageIds      : string | string[],
    batchTaskId?    : string,
  ): Promise<MessageBatchSendResponse> {
    this.log.verbose('PuppetService', 'messageBatchForward(%s, %s)', conversationIds.join(','), messageIds)

    const request = new grpcPuppet.MessageBatchForwardRequest()
    request.setConversationIdsList(conversationIds)
    if (Array.isArray(messageIds)) {
      request.setMessageIdsList(messageIds)
      if (messageIds.length === 1) {
        request.setMessageId(messageIds[0] as string)
      }
    } else {
      request.setMessageId(messageIds)
    }
    if (batchTaskId) {
      request.setBatchTaskId(batchTaskId)
    }

    const response = await this.grpcUnary<grpcPuppet.MessageBatchForwardRequest, grpcPuppet.MessageBatchForwardResponse>(
      this.grpcManager.client.messageBatchForward,
      request,
    )

    return grpcBatchResultsToPayload(response)
  }

  override async messageBatchSendContact (
    conversationIds : string[],
    contactId       : string,
    batchTaskId?    : string,
  ): Promise<MessageBatchSendResponse> {
    this.log.verbose('PuppetService', 'messageBatchSendContact(%s, %s)', conversationIds.join(','), contactId)

    const request = new grpcPuppet.MessageBatchSendContactRequest()
    request.setConversationIdsList(conversationIds)
    request.setContactId(contactId)
    if (batchTaskId) {
      request.setBatchTaskId(batchTaskId)
    }

    const response = await this.grpcUnary<grpcPuppet.MessageBatchSendContactRequest, grpcPuppet.MessageBatchSendContactResponse>(
      this.grpcManager.client.messageBatchSendContact,
      request,
    )

    return grpcBatchResultsToPayload(response)
  }

  override async messageBatchSendUrl (
    conversationIds : string[],
    urlLinkPayload  : PUPPET.payloads.UrlLink,
    batchTaskId?    : string,
  ): Promise<MessageBatchSendResponse> {
    this.log.verbose('PuppetService', 'messageBatchSendUrl(%s)', conversationIds.join(','))

    const request = new grpcPuppet.MessageBatchSendUrlRequest()
    request.setConversationIdsList(conversationIds)
    request.setUrlLink(urlLinkPayloadToPb(grpcPuppet, urlLinkPayload))
    if (batchTaskId) {
      request.setBatchTaskId(batchTaskId)
    }

    const response = await this.grpcUnary<grpcPuppet.MessageBatchSendUrlRequest, grpcPuppet.MessageBatchSendUrlResponse>(
      this.grpcManager.client.messageBatchSendUrl,
      request,
    )

    return grpcBatchResultsToPayload(response)
  }

  override async messageBatchSendMiniProgram (
    conversationIds     : string[],
    miniProgramPayload  : PUPPET.payloads.MiniProgram,
    batchTaskId?        : string,
  ): Promise<MessageBatchSendResponse> {
    this.log.verbose('PuppetService', 'messageBatchSendMiniProgram(%s)', conversationIds.join(','))

    const request = new grpcPuppet.MessageBatchSendMiniProgramRequest()
    request.setConversationIdsList(conversationIds)
    request.setMiniProgram(miniProgramPayloadToPb(grpcPuppet, miniProgramPayload))
    if (batchTaskId) {
      request.setBatchTaskId(batchTaskId)
    }

    const response = await this.grpcUnary<grpcPuppet.MessageBatchSendMiniProgramRequest, grpcPuppet.MessageBatchSendMiniProgramResponse>(
      this.grpcManager.client.messageBatchSendMiniProgram,
      request,
    )

    return grpcBatchResultsToPayload(response)
  }

  override async messageBatchSendLocation (
    conversationIds  : string[],
    locationPayload  : PUPPET.payloads.Location,
    batchTaskId?     : string,
  ): Promise<MessageBatchSendResponse> {
    this.log.verbose('PuppetService', 'messageBatchSendLocation(%s)', conversationIds.join(','))

    const request = new grpcPuppet.MessageBatchSendLocationRequest()
    request.setConversationIdsList(conversationIds)
    request.setLocation(locationPayloadToPb(grpcPuppet, locationPayload))
    if (batchTaskId) {
      request.setBatchTaskId(batchTaskId)
    }

    const response = await this.grpcUnary<grpcPuppet.MessageBatchSendLocationRequest, grpcPuppet.MessageBatchSendLocationResponse>(
      this.grpcManager.client.messageBatchSendLocation,
      request,
    )

    return grpcBatchResultsToPayload(response)
  }

  override async messageBatchSendChannel (
    conversationIds : string[],
    channelPayload  : PUPPET.payloads.Channel,
    batchTaskId?    : string,
  ): Promise<MessageBatchSendResponse> {
    this.log.verbose('PuppetService', 'messageBatchSendChannel(%s)', conversationIds.join(','))

    const request = new grpcPuppet.MessageBatchSendChannelRequest()
    request.setConversationIdsList(conversationIds)
    request.setChannel(channelPayloadToPb(grpcPuppet, channelPayload))
    if (batchTaskId) {
      request.setBatchTaskId(batchTaskId)
    }

    const response = await this.grpcUnary<grpcPuppet.MessageBatchSendChannelRequest, grpcPuppet.MessageBatchSendChannelResponse>(
      this.grpcManager.client.messageBatchSendChannel,
      request,
    )

    return grpcBatchResultsToPayload(response)
  }

  override async messageBatchSendChannelCard (
    conversationIds     : string[],
    channelCardPayload  : PUPPET.payloads.ChannelCard,
    batchTaskId?        : string,
  ): Promise<MessageBatchSendResponse> {
    this.log.verbose('PuppetService', 'messageBatchSendChannelCard(%s)', conversationIds.join(','))

    const request = new grpcPuppet.MessageBatchSendChannelCardRequest()
    request.setConversationIdsList(conversationIds)
    request.setChannelCard(channelCardPayloadToPb(grpcPuppet, channelCardPayload))
    if (batchTaskId) {
      request.setBatchTaskId(batchTaskId)
    }

    const response = await this.grpcUnary<grpcPuppet.MessageBatchSendChannelCardRequest, grpcPuppet.MessageBatchSendChannelCardResponse>(
      this.grpcManager.client.messageBatchSendChannelCard,
      request,
    )

    return grpcBatchResultsToPayload(response)
  }

  override async messageSendFile (
    conversationId : string,
    fileBox        : FileBoxInterface,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'messageSendFile(%s, %s)', conversationId, fileBox)

    const manager = this.grpcManager
    const client = manager.client
    const assertCurrent = (): void => {
      if (this._grpcManager !== manager || manager.client !== client) {
        throw new Error('File send interrupted by stop or client replacement')
      }
    }
    const request = new grpcPuppet.MessageSendFileRequest()
    request.setConversationId(conversationId)

    const files = this.fileBoxSerializer(stream => uploadFileBoxForRun(client, stream, assertCurrent))
    request.setFileBox(await files.serialize(fileBox))

    this.log.info('PuppetService', `messageSendFile(${conversationId}, ${fileBox}) about to call grpc`)
    files.assertCurrent()
    assertCurrent()
    const response = await util.promisify(
      client.messageSendFile.bind(client),
    )(request)

    const messageId = response.getId()
    this.log.info('PuppetService', `messageSendFile(${conversationId}, ${fileBox}) grpc called, messageId: ${messageId}`)

    if (messageId) {
      return messageId
    } else {
      /**
       * Huan(202110): Deprecated: will be removed after Dec 31, 2022
       */
      const messageIdWrapper = response.getIdStringValueDeprecated()
      if (messageIdWrapper) {
        return messageIdWrapper.getValue()
      }
    }
  }

  override async messageSendContact (
    conversationId  : string,
    contactId       : string,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'messageSend("%s", %s)', conversationId, contactId)

    const request = new grpcPuppet.MessageSendContactRequest()
    request.setConversationId(conversationId)
    request.setContactId(contactId)

    this.log.info('PuppetService', `messageSendContact(${conversationId}, ${contactId}) about to call grpc`)
    const response = await util.promisify(
      this.grpcManager.client.messageSendContact
        .bind(this.grpcManager.client),
    )(request)

    const messageId = response.getId()
    this.log.info('PuppetService', `messageSendContact(${conversationId}, ${contactId}) grpc called, messageId: ${messageId}`)

    if (messageId) {
      return messageId
    }

    {
      /**
       * Huan(202110): Deprecated: will be removed after Dec 31, 2022
       */
      const messageIdWrapper = response.getIdStringValueDeprecated()

      if (messageIdWrapper) {
        return messageIdWrapper.getValue()
      }
    }
  }

  override async messageSendUrl (
    conversationId: string,
    urlLinkPayload: PUPPET.payloads.UrlLink,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'messageSendUrl("%s", %s)', conversationId, JSON.stringify(urlLinkPayload))

    const request = new grpcPuppet.MessageSendUrlRequest()
    request.setConversationId(conversationId)

    const pbUrlLinkPayload = new grpcPuppet.UrlLinkPayload()
    pbUrlLinkPayload.setUrl(urlLinkPayload.url)
    pbUrlLinkPayload.setTitle(urlLinkPayload.title)
    if (urlLinkPayload.description)   { pbUrlLinkPayload.setDescription(urlLinkPayload.description) }
    if (urlLinkPayload.thumbnailUrl)  { pbUrlLinkPayload.setThumbnailUrl(urlLinkPayload.thumbnailUrl) }
    request.setUrlLink(pbUrlLinkPayload)

    // Deprecated: will be removed after Dec 31, 2022
    request.setUrlLinkDeprecated(JSON.stringify(urlLinkPayload))

    this.log.info('PuppetService', `messageSendUrl(${conversationId}, ${urlLinkPayload}) about to call grpc`)
    const response = await util.promisify(
      this.grpcManager.client.messageSendUrl
        .bind(this.grpcManager.client),
    )(request)

    const messageId = response.getId()
    this.log.info('PuppetService', `messageSendUrl(${conversationId}, ${urlLinkPayload}) grpc called, messageId: ${messageId}`)

    if (messageId) {
      return messageId
    }

    {
      /**
       * Huan(202110): Deprecated: will be removed after Dec 31, 2022
       */
      const messageIdWrapper = response.getIdStringValueDeprecated()

      if (messageIdWrapper) {
        return messageIdWrapper.getValue()
      }
    }
  }

  override async messageSendPost (
    conversationId: string,
    postPayload: PUPPET.payloads.PostClient,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'messageSendPost("%s", %s)', conversationId, JSON.stringify(postPayload))

    const request = new grpcPuppet.MessageSendPostRequest()
    const files = this.fileBoxSerializer()
    const post = await postPayloadToPb(grpcPuppet, postPayload, files.serialize)
    request.setContent(post)
    request.setConversationId(conversationId)

    this.log.info('PuppetService', `messageSendPost(${conversationId}, ${postPayload}) about to call grpc`)
    files.assertCurrent()
    const response = await util.promisify(
      this.grpcManager.client.messageSendPost
        .bind(this.grpcManager.client),
    )(request)

    const messageId = response.getId()
    this.log.info('PuppetService', `messageSendPost(${conversationId}, ${postPayload}) grpc called, messageId: ${messageId}`)

    if (messageId) {
      return messageId
    }
  }

  override async messageUrl (messageId: string): Promise<PUPPET.payloads.UrlLink> {
    this.log.verbose('PuppetService', 'messageUrl(%s)', messageId)

    const request = new grpcPuppet.MessageUrlRequest()
    request.setId(messageId)

    const response = await util.promisify(
      this.grpcManager.client.messageUrl
        .bind(this.grpcManager.client),
    )(request)

    let pbUrlLinkPayload = response.getUrlLink()?.toObject()
    if (!pbUrlLinkPayload) {
      // Deprecated: will be removed after Dec 31, 2022
      const jsonText = response.getUrlLinkDeprecated()
      pbUrlLinkPayload = JSON.parse(jsonText)
    }

    const payload: PUPPET.payloads.UrlLink = {
      title : 'NOTITLE',
      url   : 'NOURL',
      ...pbUrlLinkPayload,
    }
    return payload
  }

  override async getMessageBroadcastTarget (): Promise<MessageBroadcastTargets> {
    this.log.verbose('PuppetService', 'getMessageBroadcastTarget()')

    const request = new grpcPuppet.GetMessageBroadcastTargetRequest()

    const response = await util.promisify(
      this.grpcManager.client.getMessageBroadcastTarget.bind(this.grpcManager.client),
    )(request)

    return {
      contactIds: response.getContactIdsList(),
      roomIds: response.getRoomIdsList(),
    }
  }

  override async createMessageBroadcast (targets: string[], content: PUPPET.payloads.Post): Promise<string | void> {
    this.log.verbose('PuppetService', 'createMessageBroadcast()')

    if (!PUPPET.payloads.isPostClient(content)) {
      throw new Error('can only create broadcast with client post')
    }

    const request = new grpcPuppet.CreateMessageBroadcastRequest()
    const files = this.fileBoxSerializer()
    const post = await postPayloadToPb(grpcPuppet, content, files.serialize)
    request.setContent(post)
    request.setTargetIdsList(targets)

    files.assertCurrent()
    const response = await util.promisify(
      this.grpcManager.client.createMessageBroadcast.bind(this.grpcManager.client),
    )(request)

    return response.getId()
  }

  override async getMessageBroadcastStatus (id: string): Promise<{ status: PUPPET.types.BroadcastStatus; detail: { contactId?: string | undefined; roomId?: string | undefined; status: PUPPET.types.BroadcastTargetStatus }[] }> {
    this.log.verbose('PuppetService', 'getMessageBroadcastStatus()')

    const request = new grpcPuppet.GetMessageBroadcastStatusRequest()
    request.setId(id)

    const response = await util.promisify(
      this.grpcManager.client.getMessageBroadcastStatus.bind(this.grpcManager.client),
    )(request)

    const result: {
      status: PUPPET.types.BroadcastStatus;
      detail: {
        contactId?: string | undefined;
        roomId?: string | undefined;
        status: PUPPET.types.BroadcastTargetStatus
      }[]
    } = {
      status: response.getStatus(),
      detail: [],
    }
    const detailList = response.getDetailList()
    for (const detail of detailList) {
      result.detail.push({
        contactId: detail.getContactId(),
        roomId: detail.getRoomId(),
        status: detail.getStatus(),
      })
    }

    return result
  }

  /**
   *
   * Room
   *
   */
  override async roomRawPayload (
    id: string,
  ): Promise<PUPPET.payloads.Room> {
    this.log.verbose('PuppetService', 'roomRawPayload(%s)', id)
    const generation = this.roomCache.generation(id)
    const cachedPayload = await this.roomCache.run(id, async () => this._payloadStore.room?.get(id))
    if (cachedPayload && generation === this.roomCache.generation(id)) {
      this.log.silly('PuppetService', 'roomRawPayload(%s) cache HIT', id)
      return cachedPayload
    }

    const request = new grpcPuppet.RoomPayloadRequest()
    request.setId(id)

    const response = await util.promisify(
      this.grpcManager.client.roomPayload
        .bind(this.grpcManager.client),
    )(request)

    const payload = roomPbToPayload(response)

    await this.roomCache.commit(id, generation, async () => this._payloadStore.room?.set(id, payload))
    this.log.silly('PuppetService', 'roomRawPayload(%s) cache SET', id)

    return payload
  }

  override async roomMemberLazyLoadNow (): Promise<void> {
    this.log.verbose('PuppetService', 'roomMemberLazyLoadNow()')
    await util.promisify(
      this.grpcManager.client.roomMemberLazyLoadNow.bind(this.grpcManager.client),
    )(new grpcPuppet.RoomMemberLazyLoadNowRequest())
  }

  override async roomRawPayloadParser (payload: PUPPET.payloads.Room): Promise<PUPPET.payloads.Room> {
    // this.log.silly('PuppetService', 'roomRawPayloadParser({id:%s})', payload.id)
    // passthrough
    return payload
  }

  override async batchRoomRawPayload (roomIdList: string[]): Promise<Map<string, PUPPET.payloads.Room>> {
    this.log.verbose('PuppetService', 'batchRoomRawPayload(%s)', roomIdList)

    const result = new Map<string, PUPPET.payloads.Room>()
    const roomIdSet = new Set<string>(roomIdList)
    const generations = new Map(Array.from(roomIdSet, id => [ id, this.roomCache.generation(id) ] as const))
    const needGetSet = new Set<string>()
    for (const roomId of roomIdSet) {
      const cachedRoomPayload = await this.roomCache.run(roomId, async () => this._payloadStore.room?.get(roomId))
      if (cachedRoomPayload && generations.get(roomId) === this.roomCache.generation(roomId)) {
        result.set(roomId, cachedRoomPayload)
      } else {
        needGetSet.add(roomId)
      }
    }

    if (needGetSet.size > 0) {
      try {
        const request = new grpcPuppet.BatchRoomPayloadRequest()
        request.setIdsList(Array.from(needGetSet))

        const response = await util.promisify(
          this.grpcManager.client.batchRoomPayload
            .bind(this.grpcManager.client),
        )(request)

        const payloads = response.getRoomPayloadsList()
        for (const payload of payloads) {
          const roomId = payload.getId()
          const puppetPayload = roomPbToPayload(payload)
          result.set(roomId, puppetPayload)
          const generation = generations.get(roomId)
          if (generation !== undefined) {
            await this.roomCache.commit(roomId, generation, async () => this._payloadStore.room?.set(roomId, puppetPayload))
          }
        }
      } catch (e) {
        if (e instanceof RoomCacheOperationError) { throw e }
        this.log.error('PuppetService', 'batchRoomRawPayload(%s, %s) error: %s, use one by one method', roomIdList, needGetSet, e)
        let fallbackSuccessCount = 0
        for (const roomId of needGetSet) {
          try {
            const payload = await this.roomRawPayload(roomId)
            result.set(roomId, payload)
            fallbackSuccessCount++
          } catch (fallbackError) {
            this.log.warn('PuppetService', 'roomRawPayload(%s) failed during batch fallback, skip this room: %s', roomId, fallbackError)
          }
        }
        if (fallbackSuccessCount === 0) {
          throw e
        }
      }
    }
    return result
  }

  override async roomList (): Promise<string[]> {
    this.log.verbose('PuppetService', 'roomList()')

    const response = await util.promisify(
      this.grpcManager.client.roomList
        .bind(this.grpcManager.client),
    )(new grpcPuppet.RoomListRequest())

    return response.getIdsList()
  }

  override async roomDel (
    roomId    : string,
    contactIds : string | string[],
  ): Promise<void> {
    this.log.verbose('PuppetService', 'roomDel(%s, %s)', roomId, contactIds)

    const request = new grpcPuppet.RoomDelRequest()
    request.setId(roomId)
    if (Array.isArray(contactIds)) {
      request.setContactIdsList(contactIds)
      if (contactIds.length === 1) {
        request.setContactId(contactIds[0] as string)
      }
    } else {
      request.setContactId(contactIds)
    }

    await util.promisify(
      this.grpcManager.client.roomDel
        .bind(this.grpcManager.client),
    )(request)
  }

  override async roomDelV2 (roomId: string, contactIds: string[]): Promise<{ successList: string[]; failList: string[]; failReasonList: string[] }> {
    this.log.verbose('PuppetService', 'roomDelV2(%s, %s)', roomId, contactIds)

    const request = new grpcPuppet.RoomDelV2Request()
    request.setId(roomId)
    request.setContactIdsList(contactIds)

    const response = await util.promisify(
      this.grpcManager.client.roomDelV2
        .bind(this.grpcManager.client),
    )(request)

    return {
      successList: response.getSuccessIdsList(),
      failList: response.getFailedIdsList(),
      failReasonList: response.getFailedReasonsList(),
    }
  }

  override async roomAvatar (roomId: string): Promise<FileBoxInterface> {
    this.log.verbose('PuppetService', 'roomAvatar(%s)', roomId)

    const request = new grpcPuppet.RoomAvatarRequest()
    request.setId(roomId)

    const Box = this.FileBoxUuid
    const response = await util.promisify(
      this.grpcManager.client.roomAvatar
        .bind(this.grpcManager.client),
    )(request)

    const jsonText = response.getFileBox()
    return Box.fromJSON(jsonText)
  }

  override async roomAdd (
    roomId     : string,
    contactId  : string | string[],
    inviteOnly : boolean,
    quoteIds   : string[],
  ): Promise<void> {
    this.log.verbose('PuppetService', 'roomAdd(%s, %s)', roomId, contactId)

    const request = new grpcPuppet.RoomAddRequest()
    request.setId(roomId)
    if (Array.isArray(contactId)) {
      request.setContactIdsList(contactId)
    } else {
      request.setContactId(contactId)
    }
    request.setInviteOnly(inviteOnly)
    request.setQuoteIdsList(quoteIds)
    await util.promisify(
      this.grpcManager.client.roomAdd
        .bind(this.grpcManager.client),
    )(request)
  }

  override async roomAddV2 (
    roomId: string,
    contactIds: string[],
    inviteOnly: boolean,
    quoteIds: string[],
  ): Promise<{ successList: string[]; failList: string[]; failReasonList: string[]; }> {
    this.log.verbose('PuppetService', 'roomAddV2(%s, %s)', roomId, contactIds)

    const request = new grpcPuppet.RoomAddV2Request()
    request.setId(roomId)
    request.setContactIdsList(contactIds)
    request.setInviteOnly(inviteOnly)
    request.setQuoteIdsList(quoteIds)

    const response = await util.promisify(
      this.grpcManager.client.roomAddV2
        .bind(this.grpcManager.client),
    )(request)

    return {
      successList: response.getSuccessIdsList(),
      failList: response.getFailedIdsList(),
      failReasonList: response.getFailedReasonsList(),
    }
  }

  override async roomTopic (roomId: string)                : Promise<string>
  override async roomTopic (roomId: string, topic: string) : Promise<void>

  override async roomTopic (
    roomId: string,
    topic?: string,
  ): Promise<void | string> {
    this.log.verbose('PuppetService', 'roomTopic(%s, %s)', roomId, topic)

    /**
     * Get
     */
    if (typeof topic === 'undefined') {
      const request = new grpcPuppet.RoomTopicRequest()
      request.setId(roomId)

      const response = await util.promisify(
        this.grpcManager.client.roomTopic
          .bind(this.grpcManager.client),
      )(request)

      const result = response.getTopic()
      if (result) {
        return result
      }

      {
        // DEPRECATED, will be removed after Dec 31, 2022
        const topicWrapper = response.getTopicStringValueDeprecated()
        if (topicWrapper) {
          return topicWrapper.getValue()
        }
      }

      return ''
    }

    /**
     * Set
     */
    const request = new grpcPuppet.RoomTopicRequest()
    request.setId(roomId)
    request.setTopic(topic)

    {
      // DEPRECATED, will be removed after Dec 31, 2022
      const topicWrapper = new StringValue()
      topicWrapper.setValue(topic)

      request.setTopicStringValueDeprecated(topicWrapper)
    }

    await util.promisify(
      this.grpcManager.client.roomTopic
        .bind(this.grpcManager.client),
    )(request)
  }

  override async roomRemark (roomId: string, remark: string): Promise<void> {
    this.log.verbose('PuppetService', 'roomRemark(%s)', roomId)

    const request = new grpcPuppet.RoomRemarkRequest()
    request.setId(roomId)
    request.setRemark(remark)

    await util.promisify(
      this.grpcManager.client.roomRemark
        .bind(this.grpcManager.client),
    )(request)
  }

  override async roomCreate (
    contactIdList : string[],
    topic         : string,
  ): Promise<string> {
    this.log.verbose('PuppetService', 'roomCreate(%s, %s)', contactIdList, topic)

    const request = new grpcPuppet.RoomCreateRequest()
    request.setContactIdsList(contactIdList)
    request.setTopic(topic)

    const response = await util.promisify(
      this.grpcManager.client.roomCreate
        .bind(this.grpcManager.client),
    )(request)

    return response.getId()
  }

  override async roomQuit (roomId: string): Promise<void> {
    this.log.verbose('PuppetService', 'roomQuit(%s)', roomId)

    const request = new grpcPuppet.RoomQuitRequest()
    request.setId(roomId)

    await util.promisify(
      this.grpcManager.client.roomQuit
        .bind(this.grpcManager.client),
    )(request)
  }

  override async roomQRCode (roomId: string): Promise<string> {
    this.log.verbose('PuppetService', 'roomQRCode(%s)', roomId)

    const request = new grpcPuppet.RoomQRCodeRequest()
    request.setId(roomId)

    const response = await util.promisify(
      this.grpcManager.client.roomQRCode
        .bind(this.grpcManager.client),
    )(request)

    return response.getQrcode()
  }

  override async roomParseDynamicQRCode (url: string): Promise<PUPPET.types.RoomParseDynamicQRCode> {
    this.log.verbose('PuppetService', 'roomParseDynamicQRCode(%s)', url)

    const request = new grpcPuppet.RoomParseDynamicQRCodeRequest()
    request.setUrl(url)

    const response = await util.promisify(
      this.grpcManager.client.roomParseDynamicQRCode
        .bind(this.grpcManager.client),
    )(request)

    return {
      qrcode: response.getQrcode(),
      qrcodeImageUrl: response.getQrcodeImageUrl(),
      roomName: response.getRoomName(),
    }
  }

  override async roomMemberList (roomId: string) : Promise<string[]> {
    this.log.verbose('PuppetService', 'roomMemberList(%s)', roomId)

    const request = new grpcPuppet.RoomMemberListRequest()
    request.setId(roomId)

    const response = await util.promisify(
      this.grpcManager.client.roomMemberList
        .bind(this.grpcManager.client),
    )(request)

    return response.getMemberIdsList()
  }

  override async roomMemberRawPayload (roomId: string, contactId: string): Promise<PUPPET.payloads.RoomMember>  {
    this.log.verbose('PuppetService', 'roomMemberRawPayload(%s, %s)', roomId, contactId)
    const generation = this.roomCache.generation(roomId)
    const cachedPayload = await this.roomCache.run(roomId, async () => this._payloadStore.roomMember?.get(roomId))
    const cachedRoomMemberPayload = cachedPayload && cachedPayload[contactId]

    if (cachedRoomMemberPayload && generation === this.roomCache.generation(roomId)) {
      this.log.silly('PuppetService', 'roomMemberRawPayload(%s, %s) cache HIT', roomId, contactId)
      return cachedRoomMemberPayload
    }

    const request = new grpcPuppet.RoomMemberPayloadRequest()
    request.setId(roomId)
    request.setMemberId(contactId)

    const response = await util.promisify(
      this.grpcManager.client.roomMemberPayload
        .bind(this.grpcManager.client),
    )(request)

    const payload: PUPPET.payloads.RoomMember = {
      avatar        : response.getAvatar(),
      id            : response.getId(),
      inviterId     : response.getInviterId(),
      name          : response.getName(),
      roomAlias     : response.getRoomAlias(),
      additionalInfo: response.getAdditionalInfo(),
      joinScene     : response.getJoinScene(),
      joinTime      : response.getJoinTime(),
    }

    await this.roomCache.commit(roomId, generation, async (): Promise<void> => {
      const current = await this._payloadStore.roomMember?.get(roomId)
      await this._payloadStore.roomMember?.set(roomId, { ...current, [contactId]: payload })
    })
    this.log.silly('PuppetService', 'roomMemberRawPayload(%s, %s) cache SET', roomId, contactId)

    return payload
  }

  override async roomMemberRawPayloadParser (payload: PUPPET.payloads.RoomMember): Promise<PUPPET.payloads.RoomMember>  {
    // this.log.silly('PuppetService', 'roomMemberRawPayloadParser({id:%s})', payload.id)
    // passthrough
    return payload
  }

  override async batchRoomMemberRawPayload (roomId: string, contactIdList: string[]): Promise<Map<string, PUPPET.payloads.RoomMember>> {
    this.log.verbose('PuppetService', 'batchRoomMemberRawPayload(%s, %s)', roomId, contactIdList)
    const generation = this.roomCache.generation(roomId)

    const result = new Map<string, PUPPET.payloads.RoomMember>()
    const contactIdSet = new Set<string>(contactIdList)
    let needGetSet = new Set<string>()
    const cached = await this.roomCache.run(roomId, async () => this._payloadStore.roomMember?.get(roomId))
    const cachedPayload = generation === this.roomCache.generation(roomId) ? cached || {} : {}
    if (Object.keys(cachedPayload).length > 0) {
      for (const contactId of contactIdSet) {
        const cachedRoomMemberPayload = cachedPayload[contactId]
        if (cachedRoomMemberPayload) {
          result.set(contactId, cachedRoomMemberPayload)
        } else {
          needGetSet.add(contactId)
        }
      }
    } else {
      needGetSet = contactIdSet
    }

    if (needGetSet.size > 0) {
      try {
        const request = new grpcPuppet.BatchRoomMemberPayloadRequest()
        request.setId(roomId)
        request.setMemberIdsList(Array.from(needGetSet))

        const response = await util.promisify(
          this.grpcManager.client.batchRoomMemberPayload
            .bind(this.grpcManager.client),
        )(request)

        const payloads = response.getMemberPayloadsList()
        const fetched: Record<string, PUPPET.payloads.RoomMember> = {}
        for (const payload of payloads) {
          const contactId = payload.getId()
          const puppetPayload = roomMemberPbToPayload(payload)
          result.set(contactId, puppetPayload)
          fetched[contactId] = puppetPayload
        }
        await this.roomCache.commit(roomId, generation, async (): Promise<void> => {
          const current = await this._payloadStore.roomMember?.get(roomId)
          await this._payloadStore.roomMember?.set(roomId, { ...current, ...fetched })
        })
      } catch (e) {
        if (e instanceof RoomCacheOperationError) { throw e }
        this.log.error('PuppetService', 'batchRoomMemberRawPayload(%s, %s) error: %s, use one by one method', roomId, needGetSet, e)
        for (const contactId of needGetSet) {
          const payload = await this.roomMemberRawPayload(roomId, contactId)
          result.set(contactId, payload)
        }
      }
    }
    return result
  }

  override async roomAnnounce (roomId: string)                : Promise<string>
  override async roomAnnounce (roomId: string, text: string)  : Promise<void>

  override async roomAnnounce (roomId: string, text?: string) : Promise<void | string> {
    this.log.verbose('PuppetService', 'roomAnnounce(%s%s)',
      roomId,
      typeof text === 'undefined'
        ? ''
        : `, ${text}`,
    )

    /**
     * Set
     */
    if (typeof text === 'string') {
      const request = new grpcPuppet.RoomAnnounceRequest()
      request.setId(roomId)
      request.setText(text)

      {
        // DEPRECATED, will be removed after Dec 31, 2022
        const textWrapper = new StringValue()
        textWrapper.setValue(text)
        request.setTextStringValueDeprecated(textWrapper)
      }

      await util.promisify(
        this.grpcManager.client.roomAnnounce
          .bind(this.grpcManager.client),
      )(request)

      return
    }

    /**
     * Get
     */
    const request = new grpcPuppet.RoomAnnounceRequest()
    request.setId(roomId)

    const response = await util.promisify(
      this.grpcManager.client.roomAnnounce
        .bind(this.grpcManager.client),
    )(request)

    const result = response.getText()
    if (result) {
      return result
    }

    {
      // DEPRECATED, will be removed after Dec 31, 2022
      const textWrapper = response.getTextStringValueDeprecated()
      if (textWrapper) {
        return textWrapper.getValue()
      }
    }

    return ''
  }

  override async roomInvitationAccept (
    roomInvitationId: string,
  ): Promise<void> {
    this.log.verbose('PuppetService', 'roomInvitationAccept(%s)', roomInvitationId)

    const request = new grpcPuppet.RoomInvitationAcceptRequest()
    request.setId(roomInvitationId)

    await util.promisify(
      this.grpcManager.client.roomInvitationAccept
        .bind(this.grpcManager.client),
    )(request)
  }

  override async roomInvitationAcceptByQRCode (
    qrcode: string,
  ): Promise<PUPPET.types.RoomInvitationAcceptByQRCode> {
    this.log.verbose('PuppetService', 'roomInvitationAcceptByQRCode(%s)', qrcode)

    const request = new grpcPuppet.RoomInvitationAcceptByQRCodeRequest()
    request.setQrcode(qrcode)

    const response = await util.promisify(
      this.grpcManager.client.roomInvitationAcceptByQRCode
        .bind(this.grpcManager.client),
    )(request)

    return {
      roomId: response.getRoomId(),
      chatId: response.getChatId(),
    }
  }

  override async roomInvitationRawPayload (
    id: string,
  ): Promise<PUPPET.payloads.RoomInvitation> {
    this.log.verbose('PuppetService', 'roomInvitationRawPayload(%s)', id)

    const request = new grpcPuppet.RoomInvitationPayloadRequest()
    request.setId(id)

    const response = await util.promisify(
      this.grpcManager.client.roomInvitationPayload
        .bind(this.grpcManager.client),
    )(request)

    let timestamp
    const receiveTime = response.getReceiveTime()
    if (receiveTime) {
      timestamp = millisecondsFromTimestamp(receiveTime)
    }

    {
      // Deprecated: will be removed after Dec 31, 2022
      const deprecated = true
      void deprecated

      if (!receiveTime) {
        timestamp = response.getTimestampUint64Deprecated()
      }
    }

    // FIXME: how to set it better?
    timestamp ??= 0

    const payload: PUPPET.payloads.RoomInvitation = {
      avatar       : response.getAvatar(),
      id           : response.getId(),
      invitation   : response.getInvitation(),
      inviterId    : response.getInviterId(),
      memberCount  : response.getMemberCount(),
      memberIdList : response.getMemberIdsList(),
      receiverId   : response.getReceiverId(),
      timestamp,
      topic        : response.getTopic(),
    }

    return payload
  }

  override async roomInvitationRawPayloadParser (payload: PUPPET.payloads.RoomInvitation): Promise<PUPPET.payloads.RoomInvitation> {
    // this.log.silly('PuppetService', 'roomInvitationRawPayloadParser({id:%s})', payload.id)
    // passthrough
    return payload
  }

  override async roomPermission (roomId: string, permission?: Partial<PUPPET.types.RoomPermission>): Promise<void | Partial<PUPPET.types.RoomPermission>> {
    this.log.verbose('PuppetService', 'roomPermission(%s, %s)', roomId, JSON.stringify(permission))

    const request = new grpcPuppet.RoomPermissionRequest()
    request.setId(roomId)

    let set = false

    if (permission) {
      set = true
      request.setInviteConfirm(OptionalBooleanWrapper(permission.inviteConfirm))
      request.setAdminOnlyManage(OptionalBooleanWrapper(permission.adminOnlyManage))
      request.setAdminOnlyAtAll(OptionalBooleanWrapper(permission.adminOnlyAtAll))
      request.setMuteAll(OptionalBooleanWrapper(permission.muteAll))
      request.setForbidRoomTopicEdit(OptionalBooleanWrapper(permission.forbidRoomTopicEdit))
      request.setDisableMemberMutualAdd(OptionalBooleanWrapper(permission.disableMemberMutualAdd))
    }

    const response = await util.promisify(
      this.grpcManager.client.roomPermission
        .bind(this.grpcManager.client),
    )(request)

    const result: Partial<PUPPET.types.RoomPermission> = {
      inviteConfirm: OptionalBooleanUnwrapper(response.getInviteConfirm()),
      adminOnlyManage: OptionalBooleanUnwrapper(response.getAdminOnlyManage()),
      adminOnlyAtAll: OptionalBooleanUnwrapper(response.getAdminOnlyAtAll()),
      muteAll: OptionalBooleanUnwrapper(response.getMuteAll()),
      forbidRoomTopicEdit: OptionalBooleanUnwrapper(response.getForbidRoomTopicEdit()),
      disableMemberMutualAdd: OptionalBooleanUnwrapper(response.getDisableMemberMutualAdd()),
    }

    return set ? undefined : result
  }

  override async roomOwnerTransfer (roomId: string, contactId: string): Promise<void> {
    this.log.verbose('PuppetService', 'roomOwnerTransfer(%s, %s)', roomId, contactId)

    const request = new grpcPuppet.RoomOwnerTransferRequest()
    request.setId(roomId)
    request.setContactId(contactId)

    await util.promisify(
      this.grpcManager.client.roomOwnerTransfer
        .bind(this.grpcManager.client),
    )(request)
  }

  override async roomAddAdmins (
    roomId     : string,
    contactIdList  : string[],
  ): Promise<void> {
    this.log.verbose('PuppetService', 'roomAddAdmins(%s, %s)', roomId, contactIdList)

    const request = new grpcPuppet.RoomAdminsRequest()
    request.setId(roomId)
    request.setContactIdsList(contactIdList)

    await util.promisify(
      this.grpcManager.client.roomAddAdmins
        .bind(this.grpcManager.client),
    )(request)
  }

  override async roomDelAdmins (
    roomId    : string,
    contactIdList : string[],
  ): Promise<void> {
    this.log.verbose('PuppetService', 'roomDelAdmins(%s, %s)', roomId, contactIdList)

    const request = new grpcPuppet.RoomAdminsRequest()
    request.setId(roomId)
    request.setContactIdsList(contactIdList)

    await util.promisify(
      this.grpcManager.client.roomDelAdmins
        .bind(this.grpcManager.client),
    )(request)
  }

  override async roomDismiss (roomId: string): Promise<void> {
    this.log.verbose('PuppetService', 'roomDelAdmins(%s)', roomId)

    const request = new grpcPuppet.RoomDismissRequest()
    request.setId(roomId)

    await util.promisify(
      this.grpcManager.client.roomDismiss
        .bind(this.grpcManager.client),
    )(request)
  }

  /**
   *
   * Friendship
   *
   */
  override async friendshipSearchPhone (
    phone: string,
    type?: Contact,
  ): Promise<string | null> {
    this.log.verbose('PuppetService', 'friendshipSearchPhone(%s)', phone)

    const request = new grpcPuppet.FriendshipSearchPhoneRequest()
    request.setPhone(phone)

    if (typeof (type) === 'undefined') {
      request.setType(grpcPuppet.ContactType.CONTACT_TYPE_PERSONAL)
    } else {
      request.setType(type)
    }

    const response = await util.promisify(
      this.grpcManager.client.friendshipSearchPhone
        .bind(this.grpcManager.client),
    )(request)

    const contactId = response.getContactId()
    if (contactId) {
      return contactId
    }

    {
      // DEPRECATED, will be removed after Dec 31, 2022
      const contactIdWrapper = response.getContactIdStringValueDeprecated()
      if (contactIdWrapper) {
        return contactIdWrapper.getValue()
      }
    }

    return null
  }

  override async friendshipSearchHandle (
    handle: string,
    type?: Contact,
  ): Promise<string | null> {
    this.log.verbose('PuppetService', 'friendshipSearchHandle(%s)', handle)

    const request = new grpcPuppet.FriendshipSearchHandleRequest()
    /**
     * TODO: use `setHandle()` in v2.0.0
     *  @link https://github.com/wechaty/grpc/issues/174
     */
    request.setWeixin(handle)
    if (typeof (type) === 'undefined') {
      request.setType(grpcPuppet.ContactType.CONTACT_TYPE_PERSONAL)
    } else {
      request.setType(type)
    }

    const response = await util.promisify(
      this.grpcManager.client.friendshipSearchHandle
        .bind(this.grpcManager.client),
    )(request)

    const contactId = response.getContactId()
    if (contactId) {
      return contactId
    }

    {
      // DEPRECATED, will be removed after Dec 31, 2022
      const contactIdWrapper = response.getContactIdStringValueDeprecated()
      if (contactIdWrapper) {
        return contactIdWrapper.getValue()
      }
    }

    return null
  }

  override async friendshipRawPayload (id: string): Promise<PUPPET.payloads.Friendship> {
    this.log.verbose('PuppetService', 'friendshipRawPayload(%s)', id)

    const request = new grpcPuppet.FriendshipPayloadRequest()
    request.setId(id)

    const response = await util.promisify(
      this.grpcManager.client.friendshipPayload
        .bind(this.grpcManager.client),
    )(request)

    const payload: PUPPET.payloads.Friendship = {
      contactId : response.getContactId(),
      hello: response.getHello(),
      id,
      scene     : response.getScene() as number,
      stranger  : response.getStranger(),
      ticket    : response.getTicket(),
      type      : response.getType() as number,
    } as any  // FIXME: Huan(202002)

    return payload
  }

  override async friendshipRawPayloadParser (payload: PUPPET.payloads.Friendship) : Promise<PUPPET.payloads.Friendship> {
    // this.log.silly('PuppetService', 'friendshipRawPayloadParser({id:%s})', payload.id)
    // passthrough
    return payload
  }

  override async friendshipAdd (
    contactId : string,
    options   : PUPPET.types.FriendshipAddOptions,
  ): Promise<void> {
    this.log.verbose('PuppetService', 'friendshipAdd(%s, %s)', contactId, JSON.stringify(options))

    const request = new grpcPuppet.FriendshipAddRequest()
    request.setContactId(contactId)

    // FIXME: for backward compatibility, need to be removed after all puppet has updated.
    if (typeof options === 'string') {
      request.setHello(options)
    } else {
      request.setHello(options.hello!)

      const referrer = new grpcPuppet.Referrer()
      if (options.contactId)  { referrer.setContactId(options.contactId) }
      if (options.roomId)     { referrer.setRoomId(options.roomId) }
      request.setReferrer(referrer)

      {
        // Deprecated: will be removed after Dec 31, 2022
        const contactIdWrapper = new StringValue()
        contactIdWrapper.setValue(options.contactId || '')
        const roomIdWrapper = new StringValue()
        roomIdWrapper.setValue(options.roomId || '')
        request.setSourceRoomIdStringValueDeprecated(roomIdWrapper)
        request.setSourceContactIdStringValueDeprecated(contactIdWrapper)
      }
    }

    await util.promisify(
      this.grpcManager.client.friendshipAdd
        .bind(this.grpcManager.client),
    )(request)
  }

  override async friendshipAccept (
    friendshipId : string,
  ): Promise<void> {
    this.log.verbose('PuppetService', 'friendshipAccept(%s)', friendshipId)

    const request = new grpcPuppet.FriendshipAcceptRequest()
    request.setId(friendshipId)

    await util.promisify(
      this.grpcManager.client.friendshipAccept
        .bind(this.grpcManager.client),
    )(request)
  }

  /**
   *
   * Tag
   *
   */

  override async tagContactTagAdd (
    tagIds: string[],
    contactIds: string[],
  ): Promise<void> {
    this.log.verbose('PuppetService', 'tagContactTagAdd(%s, %s)', tagIds, contactIds)

    const request = new grpcPuppet.TagContactTagAddRequest()

    request.setTagIdsList(tagIds)
    request.setContactIdsList(contactIds)

    await util.promisify(
      this.grpcManager.client.tagContactTagAdd
        .bind(this.grpcManager.client),
    )(request)
  }

  override async tagContactTagRemove (
    tagIds: string[],
    contactIds: string[],
  ): Promise<void> {
    this.log.verbose('PuppetService', 'tagContactTagRemove(%s, %s)', tagIds, contactIds)

    const request = new grpcPuppet.TagContactTagRemoveRequest()

    request.setTagIdsList(tagIds)
    request.setContactIdsList(contactIds)

    await util.promisify(
      this.grpcManager.client.tagContactTagRemove
        .bind(this.grpcManager.client),
    )(request)
  }

  override async tagGroupAdd (
    tagGroupName: string,
  ): Promise<string | void> {
    this.log.verbose('PuppetService', 'tagGroupAdd(%s)', tagGroupName)

    const request = new grpcPuppet.TagGroupAddRequest()

    request.setTagGroupName(tagGroupName)

    const result = await util.promisify(
      this.grpcManager.client.tagGroupAdd
        .bind(this.grpcManager.client),
    )(request)

    const id = result.getTagGroupId()

    return id
  }

  override async tagGroupDelete (
    tagGroupId: string,
  ): Promise<void> {
    this.log.verbose('PuppetService', 'tagGroupDelete(%s)', tagGroupId)

    const request = new grpcPuppet.TagGroupDeleteRequest()

    request.setTagGroupId(tagGroupId)

    await util.promisify(
      this.grpcManager.client.tagGroupDelete
        .bind(this.grpcManager.client),
    )(request)

  }

  override async tagTagAdd (
    tagNameList: string[],
    tagGroupId?: string,
  ): Promise<PUPPET.types.TagInfo[] | void> {
    this.log.verbose('PuppetService', 'tagTagAdd(%s, %s)', tagNameList, tagGroupId)

    const request = new grpcPuppet.TagTagAddRequest()

    if (typeof tagGroupId !== 'undefined') {
      request.setTagGroupId(tagGroupId)
    }
    request.setTagNameList(tagNameList)

    const result = await util.promisify(
      this.grpcManager.client.tagTagAdd
        .bind(this.grpcManager.client),
    )(request)

    const tagInfoList:PUPPET.types.TagInfo[] = result.getTagInfoList().map(i => ({
      id  : i.getTagId(),
      name: i.getTagName(),
    }))

    return tagInfoList
  }

  override async tagTagDelete (
    tagIdList: string[],
  ): Promise<void> {
    this.log.verbose('PuppetService', 'tagTagDelete(%s)', tagIdList)

    const request = new grpcPuppet.TagTagDeleteRequest()
    request.setTagIdList(tagIdList)

    await util.promisify(
      this.grpcManager.client.tagTagDelete
        .bind(this.grpcManager.client),
    )(request)

  }

  override async tagTagModify (
    tagNewInfoList: PUPPET.types.TagInfo[],
  ): Promise<PUPPET.types.TagInfo[] | void> {
    this.log.verbose('PuppetService', 'tagTagModify(%o)', tagNewInfoList)

    const request = new grpcPuppet.TagTagModifyRequest()
    const newInfoList = tagNewInfoList.map(i => {
      const tagInfo = new grpcPuppet.TagTagInfo()
      tagInfo.setTagId(i.id)
      tagInfo.setTagName(i.name)
      return tagInfo
    })
    request.setTagNewInfoList(newInfoList)

    const result = await util.promisify(
      this.grpcManager.client.tagTagModify
        .bind(this.grpcManager.client),
    )(request)

    const tagInfoList:PUPPET.types.TagInfo[] = result.getTagInfoList().map(i => ({
      id  : i.getTagId(),
      name: i.getTagName(),
    }))

    return tagInfoList
  }

  override async tagGroupList (): Promise<string[]> {
    this.log.verbose('PuppetService', 'tagGroupList()')

    const request = new grpcPuppet.TagGroupListRequest()

    const result = await util.promisify(
      this.grpcManager.client.tagGroupList
        .bind(this.grpcManager.client),
    )(request)

    const groupIds = result.getTagGroupIdsList()
    return groupIds
  }

  override async tagGroupTagList (
    tagGroupId?: string,
  ): Promise<string[]> {
    this.log.verbose('PuppetService', 'tagGroupTagList(%s)', tagGroupId)

    const request = new grpcPuppet.TagGroupTagListRequest()
    if (typeof tagGroupId !== 'undefined') {
      request.setTagGroupId(tagGroupId)
    }

    const result = await util.promisify(
      this.grpcManager.client.tagGroupTagList
        .bind(this.grpcManager.client),
    )(request)

    const tagIds = result.getTagIdsList()
    return tagIds
  }

  override async tagTagList (
  ): Promise<string[]> {
    this.log.verbose('PuppetService', 'tagTagList()')

    const request = new grpcPuppet.TagTagListRequest()

    const result = await util.promisify(
      this.grpcManager.client.tagTagList
        .bind(this.grpcManager.client),
    )(request)

    const tagIds = result.getTagIdsList()
    return tagIds
  }

  override async tagContactTagList (
    contactId: string,
  ): Promise<string[]> {
    this.log.verbose('PuppetService', 'tagContactTagList(%s)', contactId)

    const request = new grpcPuppet.TagContactTagListRequest()
    request.setContactId(contactId)

    const result = await util.promisify(
      this.grpcManager.client.tagContactTagList
        .bind(this.grpcManager.client),
    )(request)

    const tagIds = result.getTagIdsList()
    return tagIds
  }

  override async tagTagContactList (
    tagId: string,
  ): Promise<string[]> {
    this.log.verbose('PuppetService', 'tagTagContactList(%s)', tagId)

    const request = new grpcPuppet.TagTagContactListRequest()
    request.setTagId(tagId)

    const result = await util.promisify(
      this.grpcManager.client.tagTagContactList
        .bind(this.grpcManager.client),
    )(request)

    const contactIds = result.getContactIdsList()
    return contactIds
  }

  override async tagGroupPayloadPuppet (id: string): Promise<PUPPET.payloads.TagGroup> {
    this.log.verbose('PuppetService', 'tagGroupPayload(%s)', id)

    const cachedPayload = await this._payloadStore.tagGroup?.get(id)
    if (cachedPayload) {
      this.log.silly('PuppetService', 'tagGroupPayload(%s) cache HIT', id)
      return cachedPayload
    }

    const request = new grpcPuppet.TagGroupPayloadRequest()
    request.setGroupId(id)

    const response = await util.promisify(
      this.grpcManager.client.tagGroupPayload
        .bind(this.grpcManager.client),
    )(request)
    const grpcPayload = response.getPayload()

    if (!grpcPayload) {
      throw new Error(`tagGroup ${id} got no payload!`)
    }

    const payload: PUPPET.payloads.TagGroup = {
      id: grpcPayload.getId(),
      name: grpcPayload.getName(),
      type: grpcPayload.getType(),
    }

    await this._payloadStore.tagGroup?.set(id, payload)
    this.log.silly('PuppetService', 'tagGroupPayloadPuppet(%s) cache SET', id)

    return payload
  }

  override async tagPayloadPuppet (tagId: string): Promise<PUPPET.payloads.Tag> {
    this.log.verbose('PuppetService', 'tagPayloadPuppet(%s)', tagId)

    const cachedPayload = await this._payloadStore.tag?.get(tagId)
    if (cachedPayload) {
      this.log.silly('PuppetService', 'tagPayloadPuppet(%s) cache HIT', tagId)
      return cachedPayload
    }

    const request = new grpcPuppet.TagPayloadRequest()
    request.setTagId(tagId)

    const response = await util.promisify(
      this.grpcManager.client.tagPayload
        .bind(this.grpcManager.client),
    )(request)
    const grpcPayload = response.getPayload()

    if (!grpcPayload) {
      throw new Error(`tag ${tagId} got no payload!`)
    }

    const payload: PUPPET.payloads.Tag = {
      id: grpcPayload.getId(),
      name: grpcPayload.getName(),
      groupId: grpcPayload.getGroupId(),
      type: grpcPayload.getType(),
    }

    await this._payloadStore.tag?.set(tagId, payload)
    this.log.silly('PuppetService', 'tagPayloadPuppet(%s) cache SET', tagId)

    return payload
  }

  /**
   *
   * Post & Moment Section
   *
   */

  override async postPublish (payload: PUPPET.payloads.Post): Promise<void | string> {
    this.log.verbose('PuppetService', 'postPublish(%s)', payload)

    if (!PUPPET.payloads.isPostClient(payload)) {
      throw new Error('can only publish client post now')
    }
    const request = new grpcPuppet.MomentPublishRequest()
    const files = this.fileBoxSerializer()
    const post = await postPayloadToPb(grpcPuppet, payload, files.serialize)
    request.setPost(post)

    files.assertCurrent()
    const result = await util.promisify(
      this.grpcManager.client.momentPublish
        .bind(this.grpcManager.client),
    )(request)

    const momentId = result.getMomentId()

    return momentId
  }

  override async postUnpublish (id: string): Promise<void> {
    this.log.verbose('PuppetService', 'postUnpublish(%s)', id)

    const request = new grpcPuppet.MomentUnpublishRequest()
    request.setMomentId(id)

    await util.promisify(
      this.grpcManager.client.momentUnpublish.bind(this.grpcManager.client),
    )(request)
  }

  override async momentSignature (text?: string): Promise<void | string> {
    this.log.verbose('PuppetService', 'momentSignature(%s)', text)

    const request = new grpcPuppet.MomentSignatureRequest()
    if (text) {
      request.setText(text)
    }

    const response = await util.promisify(
      this.grpcManager.client.momentSignature
        .bind(this.grpcManager.client),
    )(request)

    const signature = response.getText()

    return signature
  }

  override async momentCoverage (cover?: FileBoxInterface | undefined): Promise<void | FileBoxInterface> {
    this.log.verbose('PuppetService', 'momentCoverage(%s)', JSON.stringify(cover))

    const request = new grpcPuppet.MomentCoverageRequest()
    const files = this.fileBoxSerializer()
    if (cover) {
      request.setFileBox(await files.serialize(cover))
    }

    files.assertCurrent()
    const Box = this.FileBoxUuid
    const response = await util.promisify(
      this.grpcManager.client.momentCoverage
        .bind(this.grpcManager.client),
    )(request)

    const jsonText = response.getFileBox()
    if (jsonText) {
      return Box.fromJSON(jsonText)
    }
  }

  override async postPayloadSayable (postId: string, sayableId: string): Promise<PUPPET.payloads.Sayable> {
    this.log.verbose('PuppetService', 'postPayloadSayable(%s, %s)', postId, sayableId)

    const request = new grpcPuppet.PostPayloadSayableRequest()
    request.setPostId(postId)
    request.setSayableId(sayableId)

    const Box = this.FileBoxUuid
    const response = await util.promisify(
      this.grpcManager.client.postPayloadSayable
        .bind(this.grpcManager.client),
    )(request)

    const sayable = response.getSayable()
    let sayablePayload: PUPPET.payloads.Sayable | undefined

    if (sayable) {
      switch (sayable.getType()) {
        case grpcPuppet.SayableType.SAYABLE_TYPE_TEXT:
          sayablePayload = PUPPET.payloads.sayable.text(sayable.getText() || '', sayable.getMentionIdListList())
          break
        case grpcPuppet.SayableType.SAYABLE_TYPE_FILE: {
          const fileJsonStr = sayable.getFileBox()
          if (!fileJsonStr) {
            break
          }
          const file = Box.fromJSON(fileJsonStr)
          sayablePayload = PUPPET.payloads.sayable.attachment(file)
          break
        }
        case grpcPuppet.SayableType.SAYABLE_TYPE_URL: {
          const urlLinkPayloadPb = sayable.getUrlLink()
          if (!urlLinkPayloadPb) {
            break
          }
          const urlLinkPayload = urlLinkPbToPayload(urlLinkPayloadPb)
          sayablePayload = PUPPET.payloads.sayable.url(urlLinkPayload)
          break
        }
        case grpcPuppet.SayableType.SAYABLE_TYPE_CHANNEL: {
          const channelPayloadPb = sayable.getChannel()
          if (!channelPayloadPb) {
            break
          }
          const channelPayload = channelPbToPayload(channelPayloadPb!)
          sayablePayload = PUPPET.payloads.sayable.channel(channelPayload)
          break
        }
        default:
          throw new Error(`unsupported postSayableType type ${sayable.getType()}`)
      }
    }
    if (!sayablePayload) {
      throw new Error(`cannot get sayable ${sayableId} from post ${postId}`)
    } else {
      return sayablePayload
    }
  }

  override async postRawPayload (id: string): Promise<PUPPET.payloads.Post> {
    this.log.verbose('PuppetService', 'postRawPayload(%s)', id)

    const request = new grpcPuppet.PostPayloadRequest()
    request.setPostId(id)

    const response = await util.promisify(
      this.grpcManager.client.postPayload
        .bind(this.grpcManager.client),
    )(request)

    const postPb = response.getPost()
    if (!postPb) {
      throw new Error(`failed to get post for id ${id}`)
    }
    const timestamp = postPb.getTimestamp()
    const payload: PUPPET.payloads.PostServer = {
      id,
      parentId: postPb.getParentId(),
      rootId: postPb.getRootId(),
      type: postPb.getType() || PUPPET.types.Post.Unspecified,
      sayableList: [],
      contactId: postPb.getContactId(),
      timestamp: timestamp ? millisecondsFromTimestamp(timestamp) : Date.now(),
      counter: {
        children: postPb.getChildren(),
        descendant: postPb.getDescendant(),
        taps: {
          [PUPPET.types.Tap.Like]: postPb.getLike(),
        },
      },
      visibleList: postPb.getVisibleListList(),
    }
    const sayablePbList = postPb.getSayableListList()
    for (const sayablePb of sayablePbList) {
      payload.sayableList.push(sayablePb.getId())
    }
    const location = postPb.getLocation()
    if (location) {
      payload.location = {
        latitude: location.getLatitude(),
        longitude: location.getLongitude(),
        accuracy: location.getAccuracy(),
        address: location.getAddress(),
        name: location.getName(),
      }
    }

    return payload
  }

  override async postRawPayloadParser (payload: PUPPET.payloads.Post): Promise<PUPPET.payloads.Post> {
    // this.log.silly('PuppetService', 'postRawPayloadParser({id:%s})', payload.id)
    // passthrough
    return payload
  }

  override async tap (postId: string, type?: PUPPET.types.Tap, tap = true): Promise<boolean | void> {
    this.log.verbose('PuppetService', 'tap(%s, %s, %s)', postId, type, tap)

    const request = new grpcPuppet.PostTapRequest()
    request.setPostId(postId)
    if (type) { request.setType(type) }
    request.setTap(tap)

    const response = await util.promisify(
      this.grpcManager.client.postTap
        .bind(this.grpcManager.client),
    )(request)

    const result = response.getTap()

    return result
  }

  override async momentVisibleList (): Promise<string[]> {
    this.log.verbose('PuppetService', 'momentVisibleList()')

    const request = new grpcPuppet.MomentVisibleListRequest()

    const response = await util.promisify(
      this.grpcManager.client.momentVisibleList.bind(this.grpcManager.client),
    )(request)

    const contactIdsList = response.getContactIdsList()

    return contactIdsList
  }

  override async getContactExternalUserId (
    contactIds: string[],
    serviceProviderId?: string,
  ): Promise<PUPPET.types.ContactIdExternalUserIdPair[]> {
    this.log.verbose('PuppetService', 'getContactExternalUserId(%s, %s)', JSON.stringify(contactIds), serviceProviderId)

    const request = new grpcPuppet.GetContactExternalUserIdRequest()

    request.setContactIdsList(contactIds)
    if (serviceProviderId) {
      request.setServiceProviderId(serviceProviderId)
    }
    const response = await util.promisify(
      this.grpcManager.client.getContactExternalUserId.bind(this.grpcManager.client),
    )(request)

    const pairs = response.getContactExternalUserIdPairsList()
    const result: PUPPET.types.ContactIdExternalUserIdPair[] = []
    for (const pair of pairs) {
      result.push({
        contactId: pair.getContactId(),
        externalUserId: pair.getExternalUserId(),
      })
    }

    return result
  }

  override async getRoomAntiSpamStrategyList (): Promise<PUPPET.types.RoomAntiSpamStrategy[]> {
    this.log.verbose('PuppetService', 'getRoomAntiSpamStrategyList()')

    const request = new grpcPuppet.GetRoomAntiSpamStrategyListRequest()

    const response = await util.promisify(
      this.grpcManager.client.getRoomAntiSpamStrategyList.bind(this.grpcManager.client),
    )(request)

    const result: PUPPET.types.RoomAntiSpamStrategy[] = []
    const strategies = response.getStrategiesList()

    for (const strategy of strategies) {
      result.push({
        id: strategy.getId(),
        name: strategy.getName(),
      })
    }

    return result
  }

  override async getRoomAntiSpamStrategyEffectRoomList (strategyId: string): Promise<string[]> {
    this.log.verbose('PuppetService', 'getRoomAntiSpamStrategyEffectRoomList(%s)', strategyId)

    const request = new grpcPuppet.GetRoomAntiSpamStrategyEffectRoomListRequest()
    request.setStrategyId(strategyId)

    const response = await util.promisify(
      this.grpcManager.client.getRoomAntiSpamStrategyEffectRoomList.bind(this.grpcManager.client),
    )(request)

    const result = response.getRoomIdsList()

    return result
  }

  override async applyRoomAntiSpamStrategy (strategyId: string, roomIds: string[], active: boolean): Promise<void> {
    this.log.verbose('PuppetService', 'applyRoomAntiSpamStrategy(%s, %s, %s)', strategyId, roomIds, active)

    const request = new grpcPuppet.ApplyRoomAntiSpamStrategyRequest()
    request.setStrategyId(strategyId)
    request.setRoomIdsList(roomIds)
    request.setActive(active)

    await util.promisify(
      this.grpcManager.client.applyRoomAntiSpamStrategy.bind(this.grpcManager.client),
    )(request)
  }

  override async getCorpMessageInterceptionStrategies (): Promise<PUPPET.types.CorpMessageInterceptionStrategy[]> {
    this.log.verbose('PuppetService', 'getCorpMessageInterceptionStrategies()')

    const request = new grpcPuppet.GetCorpMessageInterceptionStrategiesRequest()

    const response = await util.promisify(
      this.grpcManager.client.getCorpMessageInterceptionStrategies.bind(this.grpcManager.client),
    )(request)

    const result: PUPPET.types.CorpMessageInterceptionStrategy[] = []

    for (const strategyPb of response.getStrategiesList()) {
      const strategy: PUPPET.types.CorpMessageInterceptionStrategy = {
        name: strategyPb.getName(),
        words: strategyPb.getWordsList(),
        phoneNumber: strategyPb.getPhoneNumber(),
        email: strategyPb.getEmail(),
        redPacket: strategyPb.getRedPacket(),
        type: strategyPb.getType(),
      }
      result.push(strategy)
    }

    return result
  }

  override async orgBroadcastPayload (orgBroadcastId: string): Promise<PUPPET.payloads.OrgBroadcast> {
    this.log.verbose('PuppetService', 'orgBroadcastPayload(%s)', orgBroadcastId)

    const request = new grpcPuppet.OrgBroadcastPayloadRequest()
    request.setId(orgBroadcastId)

    const response = await util.promisify(
      this.grpcManager.client.orgBroadcastPayload.bind(this.grpcManager.client),
    )(request)

    return {
      id               : response.getId(),
      sendType         : response.getSendType(),
      conversationType : response.getConversationType() as PUPPET.types.OrgBroadcastConversationType,
      creatorId        : response.getCreatorId() || undefined,
      execTime         : response.getExecTime(),
      status           : response.getStatus(),
      canCancel        : response.getCanCancel(),
      allowSelect      : response.getAllowSelect(),
      sent             : response.getSent(),
      totalCount       : response.getTotalCount(),
      sentCount        : response.getSentCount(),
      contentListJson  : response.getContentListJson(),
      targets          : response.getTargetsList().map(targetPb => ({
        contactId : targetPb.getContactId() || undefined,
        roomId    : targetPb.getRoomId() || undefined,
        status    : targetPb.getStatus() as number as PUPPET.types.OrgBroadcastTargetStatus,
      })),
    }
  }

  override async orgBroadcastExecute (orgBroadcastId: string, targetIds?: string[]): Promise<void> {
    this.log.verbose('PuppetService', 'orgBroadcastExecute(%s, %s)', orgBroadcastId, targetIds?.length)

    // on the wire an empty target_ids means all targets, so an explicit empty list must not pass through
    if (targetIds && targetIds.length === 0) {
      throw new Error('targetIds is empty, omit it to send to all targets of the org broadcast')
    }

    const request = new grpcPuppet.OrgBroadcastExecuteRequest()
    request.setId(orgBroadcastId)
    request.setTargetIdsList(targetIds ?? [])

    await util.promisify(
      this.grpcManager.client.orgBroadcastExecute.bind(this.grpcManager.client),
    )(request)
  }

  healthCheckInterval?: NodeJS.Timeout
  startHealthCheck () {
    if (this.recovery.enabled || this.restartRequested) { return }
    this.healthCheckInterval = setInterval(() => {
      this.ding('healthCheck')
    }, 60 * 1000)
  }

  stopHealthCheck () {
    clearInterval(this.healthCheckInterval!)
  }

  // handle watchdog reset
  // goal: pain free reset of reconnect within threshold (like 30 seconds?)

  private waitingForLogin = false
  private waitingForReady = false
  private reconnectIndicator: BooleanIndicator

  /**
   * Ordinary mode has no transport-owned recovery, and a stream that ends with an OK status (e.g. the
   * provider process exiting) emits no `error`. Without this an ended stream stays dead until the watchdog.
   */
  private scheduleOrdinaryStreamReset (client: GrpcManager, reason: 'end' | 'cancel'): void {
    if (this.ordinaryStreamResetTimer) { return }
    this.ordinaryStreamResetTimer = setTimeout((): void => {
      this.ordinaryStreamResetTimer = undefined
      const stream = client.eventStream
      // A destroyed stream's late end, or one already replaced by a reconnect, must not reset again.
      const streamAlive = !!stream && !stream.destroyed && !stream.readableEnded
      if (client !== this._grpcManager || this.restartRequested || this.endpointReplacement || this.recovery.enabled
        || !this.isLoggedIn || this.reconnectIndicator.value() || streamAlive) {
        this.log.info('PuppetService', 'ordinary event stream %s, reset skipped', reason)
        return
      }
      this.log.warn('PuppetService', 'ordinary event stream %s, resetting event stream', reason)
      this.reset().catch((error: unknown): void => {
        this.log.error('PuppetService', 'ordinary event stream reset failed: %s', error)
      })
    }, OrdinaryStreamResetDelay)
  }

  private cancelOrdinaryStreamReset (): void {
    clearTimeout(this.ordinaryStreamResetTimer)
    this.ordinaryStreamResetTimer = undefined
  }

  override async reset (): Promise<void> {
    if (this.endpointReplacement) { return }
    if (this.restartRequested) { return }
    if (this.recovery.enabled) {
      if (this._grpcManager) { this.requestRecovery(this._grpcManager) }
      return
    }
    if (this.reconnectIndicator.value()) {
      this.log.warn('PuppetService', 'already trying to reconnect, pass this one')
      return
    }
    this.reconnectIndicator.value(true)
    this.suspendEventProcessing()
    const epoch = this.eventEpoch
    const manager = this._grpcManager
    try {
      await this.checkpointQueue
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Endpoint replacement can begin while the checkpoint queue is awaited.
      if (epoch !== this.eventEpoch || this.isPreparingForRestart() || this.endpointReplacement) { return }
      if (!manager || !this.isLoggedIn) {
        this.log.warn('PuppetService', 'grpc manager unavailable or puppet logged out, perform regular reset')
        return await super.reset()
      }
      await this.resetEventStream(manager, epoch)
    } finally {
      this.reconnectIndicator.value(false)
    }
  }

  // Until sealing, the old stream is still the live one: losses are kept for a failed replacement.
  private deferOldStreamLoss (error?: unknown): void {
    const operation = this.endpointReplacement
    if (!operation || operation.sealed) { return }
    operation.oldLost = true
    if (error !== undefined) { operation.oldError ??= error }
  }

  private touchRecoveryStream (): void {
    if (this.endpointReplacement?.sealed) { return }
    if (!this.recovery.enabled || this.recoveryStopped) { return }
    clearTimeout(this.inactivityTimer)
    this.inactivityTimer = setTimeout((): void => {
      if (this._grpcManager) { this.requestRecovery(this._grpcManager) }
    }, this.recovery.inactivity)
  }

  private stopRecovery (reason: string, stopStream = true): void {
    if (!this.recovery.enabled) { return }
    this.recoveryStopped = true
    clearTimeout(this.recoveryTimer)
    clearTimeout(this.inactivityTimer)
    this.recoveryTimer = undefined
    this.recovery.fail(reason)
    if (stopStream) {
      this.suspendEventProcessing()
      this._grpcManager?.stopStream()
    }
  }

  private requestRecovery (manager: GrpcManager): void {
    if (this.endpointReplacement) {
      if (manager === this.endpointReplacement.old) { this.deferOldStreamLoss() }
      return
    }
    if (this.restartRequested || this.recoveryStopped || manager !== this._grpcManager || this.recoveryTimer) { return }
    if (this.startInProgress) {
      this.transportStart?.fail(new Error('Initial transport stream interrupted'))
      return
    }
    this.recovery.begin()
    // Preserve only a correction that actually entered local logout on this manager.
    // LOGIN replaces arrivedAccount and stop/start or provider replacement changes epoch.
    const correction = this.arrivedAccount?.epoch === this.eventEpoch ? this.arrivedAccount.correction : undefined
    this.suspendEventProcessing()
    if (correction?.cleanup) {
      this.arrivedAccount = { epoch: this.eventEpoch, contactId: null, correction }
    }
    manager.stopStream()
    this.recovery.replaceControls()
    clearTimeout(this.inactivityTimer)
    const epoch = this.eventEpoch
    this.recoveryTimer = setTimeout((): void => {
      this.recoveryTimer = undefined
      void this.recovery.runDetached(async (): Promise<void> => this.connectRecoveryStream(manager, epoch)).catch((error: unknown): void => {
        this.log.warn('PuppetService', 'recovery connection failed: %s', error)
        if (epoch === this.eventEpoch) { this.requestRecovery(manager) }
      })
    }, this.recoveryReconnectDelayMs)
  }

  private async connectRecoveryStream (manager: GrpcManager, epoch: number): Promise<void> {
    const { lastEventSeq, accountId } = await this.eventResumePosition(epoch)
    if (this.endpointReplacement?.old === manager) { this.deferOldStreamLoss(); return }
    if (epoch !== this.eventEpoch || this.recoveryStopped || manager !== this._grpcManager || this.endpointReplacement) { return }
    this.recovery.begin(accountId)
    this.recoveryProcessedSeq = Number(lastEventSeq ?? 0)
    this.eventsBlocked = false
    this.touchRecoveryStream()
    await manager.startStream(lastEventSeq, accountId)
    const replacement = this.endpointReplacement as PuppetService['endpointReplacement']
    if (this.restartRequested || replacement) {
      if (replacement?.old === manager) { this.deferOldStreamLoss() }
      manager.stopStream(); return
    }
    // An account switch on this new stream advances the epoch but keeps the stream: still Start it.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Both can change while startStream is awaited.
    if (manager !== this._grpcManager || this.eventsBlocked || this.recoveryStopped) { return }
    await util.promisify(manager.client.start.bind(manager.client))(new grpcPuppet.StartRequest())
  }

  private async resetEventStream (manager: GrpcManager, epoch: number): Promise<void> {
    manager.stopStream()
    const { lastEventSeq, accountId } = await this.eventResumePosition(epoch)
    if (epoch !== this.eventEpoch || manager !== this._grpcManager || this.restartRequested || this.endpointReplacement) { return }

    const onLoginResolve = (resolve: () => void) => {
      const onLogin = (event: grpcPuppet.EventResponse) => {
        if (!this.ownsEventWorker(manager, epoch)) { return }
        const type = event.getType()
        const payload = event.getPayload()
        if (this.waitingForLogin && type === grpcPuppet.EventType.EVENT_TYPE_LOGIN) {
          const payloadObj = JSON.parse(payload) as PUPPET.payloads.EventLogin
          this.waitingForLogin = false
          if (accountId && payloadObj.contactId !== accountId) {
            throw new Error('login with a different account, perform regular reset')
          }
          resolve()
        }
      }
      return onLogin
    }
    const onReadyResolve = (resolve: () => void) => {
      const onReady = (event: grpcPuppet.EventResponse) => {
        if (!this.ownsEventWorker(manager, epoch)) { return }
        const type = event.getType()
        if (this.waitingForReady && type === grpcPuppet.EventType.EVENT_TYPE_READY) {
          this.waitingForReady = false
          resolve()
        }
      }
      return onReady
    }

    const removeListeners: (() => void)[] = []
    const loginFuture = new Promise<void>(resolve => {
      const onLogin = onLoginResolve(resolve)
      manager.on('data', onLogin)
      removeListeners.push((): void => { manager.off('data', onLogin) })
    })
    const readyFuture = new Promise<void>(resolve => {
      const onReady = onReadyResolve(resolve)
      manager.on('data', onReady)
      removeListeners.push((): void => { manager.off('data', onReady) })
    })

    const startTime = Date.now()
    const timeoutMilliseconds = this.timeoutMilliseconds / 10 // 2 min default, 4 min xiaoju-bot
    this.waitingForLogin = true
    this.waitingForReady = true
    this.eventsBlocked = false
    try {
      while (true) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Endpoint replacement can begin during an earlier retry await.
          if (!this.ownsEventWorker(manager, epoch) || this.isPreparingForRestart() || this.endpointReplacement) { return }
          await timeoutPromise(manager.startStream(lastEventSeq, accountId), 30 * 1000)
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Endpoint replacement can begin while startStream is awaited.
          if (this.isPreparingForRestart() || this.endpointReplacement) { manager.stopStream(); return }
          if (!this.ownsEventWorker(manager, epoch)) { return }
          break
        } catch (e) {
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Endpoint replacement can begin before an awaited stream error is caught.
          if (!this.ownsEventWorker(manager, epoch) || this.isPreparingForRestart() || this.endpointReplacement) { return }
          if (Date.now() - startTime < timeoutMilliseconds) {
            this.log.warn('failed to start stream, will try again in 15 seconds')
            await new Promise(resolve => {
              setTimeout(resolve, 5000)
            })
          } else {
            this.log.warn('failed to start stream and reaches timeout, will perform regular reset')
            return super.reset()
          }
        }
      }

      try {
        await timeoutPromise(loginFuture, ResetLoginTimeout)
          .finally(() => {
            if (epoch === this.eventEpoch) { this.waitingForLogin = false }
          })
      } catch (e) {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Endpoint replacement can begin while loginFuture is awaited.
        if (!this.ownsEventWorker(manager, epoch) || this.isPreparingForRestart() || this.endpointReplacement) { return }
        this.log.warn('PuppetService', 'waiting for event reset login error, will perform regular reset')
        return super.reset()
      }
      try {
        await timeoutPromise(readyFuture, ResetReadyTimeout)
          .finally(() => {
            if (epoch === this.eventEpoch) { this.waitingForReady = false }
          })
      } catch (e) {
        this.log.warn('PuppetService', 'waiting for event reset ready error, will do nothing')
      }
    } finally {
      for (const removeListener of removeListeners) { removeListener() }
      if (epoch === this.eventEpoch) {
        this.waitingForLogin = false
        this.waitingForReady = false
      }
    }
  }

  async getMiscellaneousStoreData () {
    if (!this.eventMetadataEnabled) {
      return {
        lastEventSeq: undefined,
        lastEventTimestamp: undefined,
        accountId: '',
      }
    }
    const lastEventTimestamp = await this._payloadStore.miscellaneous?.get('lastEventTimestamp')
    let lastEventSeq = await this._payloadStore.miscellaneous?.get('lastEventSeq')
    if (!this.recovery.enabled && (Date.now() - Number(lastEventTimestamp || 0)) > this.timeoutMilliseconds) {
      this.log.warn(`last event was ${(Date.now() - Number(lastEventTimestamp || 0)) / 1000} seconds ago, will not request event cache`)
      lastEventSeq = undefined
    }
    const accountId = await this._payloadStore.miscellaneous?.get('accountId')

    return {
      lastEventSeq,
      lastEventTimestamp,
      accountId,
    }
  }

  async setMiscellaneousStoreData (data: {
    lastEventSeq?: string,
    lastEventTimestamp?: string,
    accountId?: string,
  }, epoch?: number): Promise<void> {
    if (!this.eventMetadataEnabled) {
      return
    }
    const changes = new Map<string, string | undefined>()
    if (data.lastEventTimestamp !== undefined) { changes.set('lastEventTimestamp', data.lastEventTimestamp) }
    if (data.accountId !== undefined) { changes.set('accountId', data.accountId) }
    if (data.lastEventSeq !== undefined) { changes.set('lastEventSeq', data.lastEventSeq) }
    await this.withEventCheckpoint(async (): Promise<void> => this.writeEventMetadata(changes, epoch))
  }

  async resetMiscellaneousStoreData (epoch?: number): Promise<void> {
    if (!this.eventMetadataEnabled) {
      return
    }
    // The previous account's cursor no longer applies.
    this.uncommittedCheckpoint = undefined
    await this.withEventCheckpoint(async (): Promise<void> => this.writeEventMetadata(CLEAR_EVENT_METADATA, epoch))
  }

}

export {
  PuppetService,
}
export default PuppetService
