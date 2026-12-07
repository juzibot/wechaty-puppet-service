import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { grpc, puppet } from '@juzi/wechaty-grpc'
import { test, sinon } from 'tstest'

import { GrpcManager } from './grpc-manager.js'
import { PuppetService } from './puppet-service.js'

class StreamLossService extends PuppetService {

  async cleanup (): Promise<void> { await this.onStop(); await this._payloadStore.destroy() }

}

interface Internals {
  __currentUserId?: string
  restartRequested: boolean
  reconnectIndicator: { value: (next?: boolean) => boolean }
}

async function startOrdinary (): Promise<{ service: StreamLossService, manager: GrpcManager, reset: sinon.SinonStub, clock: sinon.SinonFakeTimers }> {
  sinon.stub(GrpcManager.prototype, 'start').resolves()
  sinon.stub(GrpcManager.prototype, 'stop').resolves()
  sinon.stub(GrpcManager.prototype, 'stopStream')
  const service = new StreamLossService({ token: `insecure_${randomUUID()}`, recovery: { enabled: false } })
  await Promise.all([ service.waitForTransportStart({ deadline: Date.now() + 2000 }), service.onStart() ])
  ;(service as unknown as Internals).__currentUserId = 'self'
  const reset = sinon.stub(service, 'reset').resolves()
  const clock = sinon.useFakeTimers({ toFake: [ 'setTimeout', 'clearTimeout' ] })
  return { service, manager: service.grpcManager, reset, clock }
}

async function settle (service: StreamLossService, clock: sinon.SinonFakeTimers): Promise<void> {
  // Real timers armed during onStart must be cleared by the real clearTimeout.
  clock.restore()
  try { await service.cleanup() } finally { sinon.restore() }
}

for (const event of [ 'end', 'cancel' ] as const) {
  test(`ordinary stream ${event} resets the event stream once after the debounce`, async t => {
    const { service, manager, reset, clock } = await startOrdinary()
    try {
      manager.emit(event)
      manager.emit(event)
      manager.emit(event)
      await clock.tickAsync(2_999)
      assert.equal(reset.callCount, 0, 'waits for the debounce')
      await clock.tickAsync(1)
      assert.equal(reset.callCount, 1, 'repeated losses within the debounce reset once')
      t.pass('ended ordinary stream reconnects without waiting for the watchdog')
    } finally { await settle(service, clock) }
  })
}

test('ordinary stream loss does not reset when it no longer applies', async t => {
  const cases: Array<[string, (service: StreamLossService, manager: GrpcManager) => void]> = [
    [ 'logged out', service => { (service as unknown as Internals).__currentUserId = undefined } ],
    [ 'already reconnecting', service => { (service as unknown as Internals).reconnectIndicator.value(true) } ],
    [ 'restart requested', service => { (service as unknown as Internals).restartRequested = true } ],
    [ 'new stream alive', (_service, manager) => {
      manager.eventStream = { destroyed: false, readableEnded: false } as unknown as GrpcManager['eventStream']
    } ],
  ]
  for (const [ name, arrange ] of cases) {
    const { service, manager, reset, clock } = await startOrdinary()
    try {
      manager.emit('end')
      arrange(service, manager)
      await clock.tickAsync(3_000)
      assert.equal(reset.callCount, 0, name)
      manager.eventStream = undefined
      ;(service as unknown as Internals).restartRequested = false
      ;(service as unknown as Internals).reconnectIndicator.value(false)
    } finally { await settle(service, clock) }
  }
  t.pass('late or inapplicable stream losses are ignored')
})

test('stop cancels a pending ordinary stream reset', async t => {
  const { service, manager, reset, clock } = await startOrdinary()
  try {
    manager.emit('end')
    await service.onStop()
    await clock.tickAsync(3_000)
    assert.equal(reset.callCount, 0)
    t.pass('stopping the puppet clears the debounce timer')
  } finally { await settle(service, clock) }
})

test('recovery mode stream loss keeps the recovery path', async t => {
  sinon.stub(GrpcManager.prototype, 'start').resolves()
  sinon.stub(GrpcManager.prototype, 'stop').resolves()
  sinon.stub(GrpcManager.prototype, 'stopStream')
  const service = new StreamLossService({ token: `insecure_${randomUUID()}`, recovery: { enabled: true } })
  await Promise.all([ service.waitForTransportStart({ deadline: Date.now() + 2000 }), service.onStart() ])
  ;(service as unknown as Internals).__currentUserId = 'self'
  const reset = sinon.stub(service, 'reset').resolves()
  const clock = sinon.useFakeTimers({ toFake: [ 'setTimeout', 'clearTimeout' ] })
  try {
    service.grpcManager.emit('end')
    await clock.tickAsync(3_000)
    assert.equal(reset.callCount, 0)
    t.pass('recovery-enabled streams are not reset by the ordinary path')
  } finally { await settle(service, clock) }
})

test('real gRPC: an ordinary stream ended by the server reconnects once and does not loop', async t => {
  const server = new grpc.Server()
  const calls: Array<grpc.ServerWritableStream<puppet.EventRequest, puppet.EventResponse>> = []
  const write = (call: grpc.ServerWritableStream<puppet.EventRequest, puppet.EventResponse>, type: puppet.EventTypeMap[keyof puppet.EventTypeMap], payload: object): void => {
    const event = new puppet.EventResponse()
    event.setType(type)
    event.setPayload(JSON.stringify(payload))
    call.write(event)
  }
  server.addService(puppet.PuppetService, {
    event: (call: grpc.ServerWritableStream<puppet.EventRequest, puppet.EventResponse>): void => {
      calls.push(call)
      write(call, puppet.EventType.EVENT_TYPE_HEARTBEAT, { data: 'connected' })
      if (calls.length > 1) { write(call, puppet.EventType.EVENT_TYPE_LOGIN, { contactId: 'self' }) }
    },
    start: (_call: grpc.ServerUnaryCall<puppet.StartRequest, puppet.StartResponse>, callback: grpc.sendUnaryData<puppet.StartResponse>): void => {
      callback(null, new puppet.StartResponse())
    },
    stop: (_call: grpc.ServerUnaryCall<puppet.StopRequest, puppet.StopResponse>, callback: grpc.sendUnaryData<puppet.StopResponse>): void => {
      callback(null, new puppet.StopResponse())
    },
    ding: (_call: grpc.ServerUnaryCall<puppet.DingRequest, puppet.DingResponse>, callback: grpc.sendUnaryData<puppet.DingResponse>): void => {
      callback(null, new puppet.DingResponse())
    },
  })
  const port = await new Promise<number>((resolve, reject): void => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, value): void => { error ? reject(error) : resolve(value) })
  })
  const service = new StreamLossService({ token: `insecure_${randomUUID()}`, endpoint: `127.0.0.1:${port}`, tls: { disable: true }, recovery: { enabled: false } })
  const sleep = async (ms: number): Promise<void> => new Promise((resolve): void => { setTimeout(resolve, ms) })
  try {
    await Promise.all([ service.waitForTransportStart({ deadline: Date.now() + 2000 }), service.onStart() ])
    ;(service as unknown as Internals).__currentUserId = 'self'
    assert.equal(calls.length, 1)
    calls[0]!.end()
    await sleep(4_500)
    assert.equal(calls.length, 2, 'the ended stream is replaced once after the debounce')
    await sleep(4_000)
    assert.equal(calls.length, 2, 'the destroyed stream does not trigger another reset')
    t.pass('server-ended ordinary stream is re-established without a reconnect loop')
  } finally { await service.cleanup(); server.forceShutdown() }
})
