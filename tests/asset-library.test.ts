import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { chmod, mkdir, writeFile, readFile, rm, symlink, stat } from 'node:fs/promises';
import { fixture } from './fixtures.ts';
import { transport } from './http.ts';
import { execute, pluginRoot } from '../hyperframes.ts';
import { verificationBinaries } from '../scripts/verify-export.ts';
import { AssetLibrary, assetHash } from '../gateway/asset-library.ts';
import { audioAssetTitle, classifyAudioKind } from '../shared/audio-kind.ts';
import { probeLibraryMedia } from '../gateway/asset-probe.ts';
import { clearLearnedOpenDesignUploadLimits } from '../gateway/reference-upload.ts';
import { OPEN_DESIGN_LEGACY_UPLOAD_LIMIT_BYTES } from '../shared/asset-limits.ts';
import { ModelGateway, gatewayFor } from '../gateway/service.ts';
import { assetOperation } from '../gateway/asset-operations.ts';
import { AssetConversations, type AssetAgentRpc } from '../gateway/asset-chat.ts';
import { Phase1Service } from '../phase1.ts';
import { assetDownloadUrl } from '../shared/asset-library.ts';
import { mediaFilename } from '../shared/render-name.ts';
import { createTracker, type PendingEvent } from '../tracking/core.ts';
import { omEvents } from '../tracking/events.ts';

async function image(dir: string, name = 'image.png', color = 'red') {
  const file = path.join(dir, name);
  const result = await execute(verificationBinaries().ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=32x24`, '-frames:v', '1', '-y', file], dir, 20_000);
  assert.equal(result.code, 0, result.stderr); return file;
}
const agents = async () => [{ id: 'codex', label: 'Codex', installed: true, authenticated: true, imageGeneration: true, available: true, reason: 'ready' }];
const until = async (predicate: () => boolean | Promise<boolean>) => { for (let i = 0; i < 100; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error('Timed out'); };

test('media download names preserve Unicode and keep version suffixes within portable limits', () => {
  assert.equal(mediaFilename('测试.PNG', '.png'), '测试.png');
  assert.equal(mediaFilename('CON', '.mp4'), '_CON.mp4');
  assert.equal(mediaFilename('../配乐:春天 v3', '.mp3'), '__配乐_春天 v3.mp3');
  const longName = mediaFilename('夏'.repeat(120) + ' v4', '.mp3');
  assert.match(longName, / v4\.mp3$/u);
  assert.ok(Buffer.byteLength(longName, 'utf8') < 255);
});

test('missing media tools reject generation pre-queue without creating jobs, allow retry once restored, and preserve exact replays during outages', () => fixture(async store => {
  const original = process.env.HYPERFRAMES_FFPROBE_PATH;
  process.env.HYPERFRAMES_FFPROBE_PATH = path.join(store.directory, 'missing-ffprobe');
  let calls = 0;
  const events: PendingEvent[] = [];
  const tracking = createTracker({
    registry: omEvents,
    entrypoint: 'mcp',
    enabled: true,
    flushIntervalMs: 0,
    send: async batch => { events.push(...batch); return 'accepted'; },
  });
  const gateway = new ModelGateway(store, { tracking, detect: agents, codex: async () => { calls++; return Buffer.alloc(0); } });
  try {
    const input = { modality: 'image' as const, model: 'codex:image-generation', prompt: 'A lake', library: {}, idempotencyKey: 'missing-media' };
    // 1) Missing ffprobe rejects pre-queue as NATIVE_RUNTIME_MISSING with 0 jobs and 0 model calls.
    await assert.rejects(() => gateway.submit(input), /ASSET_MEDIA_RUNTIME_NOT_READY.*ffprobe/);
    assert.equal((await gateway.listJobs()).length, 0);
    assert.equal(calls, 0);
    assert.equal((await new AssetLibrary(store).list()).total, 0);

    while (tracking.pending() > 0) await tracking.flush();
    assert.equal(events.filter(e => e.event === 'media_generation_requested').length, 1);
    assert.equal(events.filter(e => e.event === 'media_generation_submitted').length, 0);
    const rejected = events.filter(e => e.event === 'media_generation_rejected');
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].properties.rejection_reason, 'NATIVE_RUNTIME_MISSING');
    assert.equal(rejected[0].properties.rejection_category, 'runtime_unavailable');

    // 2) After restoring ffprobe, retrying with the exact same idempotencyKey succeeds (no stale negative cache, no consumed key).
    if (original === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH; else process.env.HYPERFRAMES_FFPROBE_PATH = original;
    const job = await gateway.submit(input);
    assert.equal(job.state, 'queued');
    assert.equal((await gateway.listJobs()).length, 1);

    // 3) Even if ffprobe later becomes unavailable again, an exact replay of the existing job still resolves cleanly.
    process.env.HYPERFRAMES_FFPROBE_PATH = path.join(store.directory, 'missing-ffprobe');
    const replayed = await gateway.submit(input);
    assert.equal(replayed.id, job.id);
    while (tracking.pending() > 0) await tracking.flush();
    assert.equal(events.filter(e => e.event === 'media_generation_replayed').length, 1);
    assert.equal(events.filter(e => e.event === 'media_generation_rejected').length, 1);
    assert.equal(calls, 0);
  } finally {
    await gateway.close();
    tracking.close();
    if (original === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH; else process.env.HYPERFRAMES_FFPROBE_PATH = original;
  }
}, false));

test('slow media runtime probe does not hold the workspace store lock while waiting on ffmpeg/ffprobe', () => fixture(async store => {
  if (process.platform === 'win32') return;
  const original = process.env.HYPERFRAMES_FFPROBE_PATH;
  const slowProbe = path.join(store.directory, 'slow-ffprobe.sh');
  await writeFile(slowProbe, '#!/bin/sh\nsleep 0.35\nexit 1\n', { mode: 0o755 });
  await chmod(slowProbe, 0o755);
  process.env.HYPERFRAMES_FFPROBE_PATH = slowProbe;
  const gateway = new ModelGateway(store, { detect: agents, codex: async () => Buffer.alloc(0) });
  try {
    const submitPromise = gateway.submit({
      modality: 'image',
      model: 'codex:image-generation',
      prompt: 'Slow probe lock test',
      library: {},
      idempotencyKey: 'slow-probe-lock',
    });
    // Wait briefly for the probe subprocess to start, then acquire the global store lock.
    await new Promise(resolve => setTimeout(resolve, 60));
    const lockStart = Date.now();
    await store.lock(async () => 'unlocked');
    const lockWaitMs = Date.now() - lockStart;
    assert.ok(lockWaitMs < 200, `expected store.lock to remain unblocked during slow probe, waited ${lockWaitMs}ms`);
    await assert.rejects(() => submitPromise, /ASSET_MEDIA_RUNTIME_NOT_READY.*ffprobe/);
  } finally {
    await gateway.close();
    if (original === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH; else process.env.HYPERFRAMES_FFPROBE_PATH = original;
  }
}, false));

test('provider edits during a slow media runtime probe never mix stale model defaults with replacement credentials or endpoints', () => fixture(async store => {
  if (process.platform === 'win32') return;
  const original = process.env.HYPERFRAMES_FFPROBE_PATH;
  const realFfprobe = verificationBinaries().ffprobe;
  const marker = path.join(store.directory, 'probe-started');
  const gate = path.join(store.directory, 'probe-release');
  const pausedProbe = path.join(store.directory, 'paused-ffprobe.sh');
  await writeFile(pausedProbe, `#!/bin/sh
touch ${JSON.stringify(marker)}
while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done
exec ${JSON.stringify(realFfprobe)} "$@"
`, { mode: 0o755 });
  await chmod(pausedProbe, 0o755);
  process.env.HYPERFRAMES_FFPROBE_PATH = pausedProbe;

  const sentRequests: Array<{ url: string; auth: string | null; body: any }> = [];
  const gateway = new ModelGateway(store, {
    detect: async () => [],
    fetcher: (async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const auth = new Headers(init.headers).get('authorization');
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      sentRequests.push({ url, auth, body });
      if (url.endsWith('/models')) {
        return Response.json({ data: [{ id: 'tts-swap', architecture: { output_modalities: ['audio'] } }] });
      }
      return new Response(Buffer.from('ID3mock'), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    }) as typeof fetch,
  });

  try {
    const providerId = await gateway.connections.configure(null, {
      label: 'Swap TTS',
      protocol: 'openai',
      baseUrl: 'https://old-tts.example.test/v1',
      apiKey: 'sk-old-key',
      enabled: true,
    });
    await gateway.connections.saveModel(providerId, {
      modelId: 'tts-swap',
      label: 'Swap TTS',
      kind: 'audio',
      defaults: { voice: 'old-voice' },
    });
    const modelId = `${providerId}:tts-swap`;

    // Start submit while ffprobe is paused
    const submitPromise = gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Speak safely',
      idempotencyKey: 'paused-probe-swap',
      library: {},
    });
    // Wait until ffprobe is running (proving submit is inside runtime probe)
    await until(() => stat(marker).then(() => true, () => false));

    // Mutate provider URL, key, and model default voice while probe is paused
    await gateway.connections.configure(providerId, {
      baseUrl: 'https://new-tts.example.test/v1',
      apiKey: 'sk-new-key',
      enabled: true,
    });
    await gateway.connections.saveModel(providerId, {
      modelId: 'tts-swap',
      label: 'Swap TTS',
      kind: 'audio',
      defaults: { voice: 'new-voice' },
    });

    // Release ffprobe
    await writeFile(gate, 'go');
    const job = await submitPromise;

    // Must NEVER pair old-voice with new-tts/sk-new-key; model defaults and endpoint binding stay strictly consistent.
    assert.equal(job.providerOrigin, 'https://new-tts.example.test/v1');
    assert.equal(job.parameters.voice, 'new-voice');
    assert.equal(job.model.defaults?.voice, 'new-voice');

    // Also verify post-resolution / pre-lock mutation guard catches edits before store.lock saves the job
    if (original === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH; else process.env.HYPERFRAMES_FFPROBE_PATH = original;
    const origResolve = gateway.resolveSubmitModel.bind(gateway);
    let mutatedOnce = false;
    gateway.resolveSubmitModel = async (...args) => {
      const resolved = await origResolve(...args);
      if (!mutatedOnce) {
        mutatedOnce = true;
        await gateway.connections.configure(providerId, {
          baseUrl: 'https://third-tts.example.test/v1',
          apiKey: 'sk-third-key',
          enabled: true,
        });
      }
      return resolved;
    };
    await assert.rejects(() => gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Must reject mid-flight provider swap',
      idempotencyKey: 'mid-flight-config-changed',
      library: {},
    }), /Provider or model configuration changed/);

    // Modality change (audio -> image) with same ID, defaults, and provider revision MUST be rejected at admission.
    let flippedOnce = false;
    gateway.resolveSubmitModel = async (...args) => {
      const resolved = await origResolve(...args);
      if (!flippedOnce) {
        flippedOnce = true;
        await gateway.connections.saveModel(providerId, {
          modelId: 'tts-swap',
          label: 'Swap TTS',
          kind: 'image',
          defaults: { voice: 'new-voice' },
        });
      }
      return resolved;
    };
    await assert.rejects(() => gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Must reject modality flip during submit',
      idempotencyKey: 'mid-flight-modality-flip',
      library: {},
    }), /Provider or model configuration changed/);

    // Restore audio model and verify worker atomic lock snapshot never sends a replacement key to the old endpoint
    // even when settings updates write connection-secrets.json before connections.json under store.lock.
    gateway.resolveSubmitModel = origResolve;
    await gateway.connections.saveModel(providerId, {
      modelId: 'tts-swap',
      label: 'Swap TTS',
      kind: 'audio',
      defaults: { voice: 'new-voice' },
    });
    const queuedForSwap = await gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Worker must not send replacement key to old endpoint',
      idempotencyKey: 'worker-atomic-swap',
      library: {},
    });
    // Cancel the earlier queued job so tick() executes only queuedForSwap
    await gateway.cancel(job.id);
    // Simulate the exact window inside connections.configure() between writing connections.json and connection-secrets.json:
    // pause the update right after run() checks status() so run() hits its credential/origin read mid-update.
    // The worker MUST block on store.lock until both writes finish, then reject with origin/config changed.
    const secretsFile = path.join(gateway.root, 'connection-secrets.json');
    const connectionsFile = path.join(gateway.root, 'connections.json');
    let enteredMidWrite!: () => void;
    let failMidWrite!: (error: unknown) => void;
    const midWriteReached = new Promise<void>((resolve, reject) => { enteredMidWrite = resolve; failMidWrite = reject; });
    let releaseMidWrite!: () => void;
    const midWriteGate = new Promise<void>(resolve => { releaseMidWrite = resolve; });
    let concurrentUpdate: Promise<void> | undefined;
    const origStatus = gateway.status.bind(gateway);
    let interceptedStatus = false;
    gateway.status = async (...args) => {
      const result = await origStatus(...args);
      if (!interceptedStatus) {
        interceptedStatus = true;
        concurrentUpdate = store.lock(async () => {
          const cfg = JSON.parse(await readFile(connectionsFile, 'utf8'));
          cfg.providers[providerId] = {
            ...cfg.providers[providerId],
            baseUrl: 'https://fourth-tts.example.test/v1',
            revision: 'rev-fourth',
            keyHash: createHash('sha256').update('sk-fourth-secret').digest('hex'),
          };
          await writeFile(connectionsFile, JSON.stringify(cfg));
          enteredMidWrite();
          await midWriteGate;
          const keys = JSON.parse(await readFile(secretsFile, 'utf8'));
          keys[providerId] = 'sk-fourth-secret';
          await writeFile(secretsFile, JSON.stringify(keys));
        }).catch(err => { failMidWrite(err); throw err; });
        await midWriteReached;
      }
      return result;
    };
    await gateway.tick();
    await midWriteReached;
    // Yield briefly while worker attempts credential/origin read; it MUST block on store.lock rather than sending sk-fourth-secret to third-tts.
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(sentRequests.length, 0);
    releaseMidWrite();
    await concurrentUpdate;
    await Promise.all([...gateway.active.values()].map(task => task.done));
    const failedSwap = await gateway.getJob(queuedForSwap.id);
    assert.equal(failedSwap.state, 'failed');
    assert.match(failedSwap.error!, /Provider API origin changed|Provider or model configuration changed/);
    assert.equal(sentRequests.length, 0);

    // Crash-interrupted update (Codex R4/R5 P1):
    // 1) Post-patch record: only connection-secrets.json overwritten while connections.json holds prior keyHash.
    gateway.status = origStatus;
    await gateway.connections.configure(providerId, {
      baseUrl: 'https://fifth-tts.example.test/v1',
      apiKey: 'sk-fifth-secret',
      enabled: true,
    });
    const queuedForCrash = await gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Crash interrupted secrets update',
      idempotencyKey: 'worker-crash-interrupted',
      library: {},
    });
    const crashKeys = JSON.parse(await readFile(secretsFile, 'utf8'));
    crashKeys[providerId] = 'sk-uncommitted-replacement';
    await writeFile(secretsFile, JSON.stringify(crashKeys));
    await gateway.tick();
    await Promise.all([...gateway.active.values()].map(task => task.done));
    const failedCrash = await gateway.getJob(queuedForCrash.id);
    assert.equal(failedCrash.state, 'failed');
    assert.match(failedCrash.error!, /Provider is no longer available|Provider or model configuration changed/);
    assert.equal(sentRequests.length, 0);

    // 2) Legacy record (no saved keyHash) + legacy queued job (no providerKeyHash):
    // configure() commits connections.json (with new URL, revision, and keyHash) BEFORE connection-secrets.json.
    // If process exits between those writes, connections.json holds the new keyHash while connection-secrets.json
    // still holds the legacy key. Fresh submissions, legacy queued jobs, credential reads, and sync() MUST all fail closed.
    await gateway.connections.configure(providerId, {
      baseUrl: 'https://fifth-tts.example.test/v1',
      apiKey: 'sk-legacy-fifth',
      enabled: true,
    });
    const legacyCfg = JSON.parse(await readFile(connectionsFile, 'utf8'));
    delete legacyCfg.providers[providerId].keyHash;
    await writeFile(connectionsFile, JSON.stringify(legacyCfg));
    const legacyQueued = await gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Legacy queued job without providerKeyHash',
      idempotencyKey: 'worker-legacy-crash-interrupted',
      library: {},
    });
    const legacyJobFile = path.join(gateway.root, 'jobs', `${legacyQueued.id}.json`);
    const legacyJobData = JSON.parse(await readFile(legacyJobFile, 'utf8'));
    delete legacyJobData.providerKeyHash;
    await writeFile(legacyJobFile, JSON.stringify(legacyJobData));
    // Simulate crash right after configure()'s first write (connections.json updated with new URL/revision/keyHash)
    // and before its second write (connection-secrets.json still has sk-legacy-fifth).
    const tornCfg = JSON.parse(await readFile(connectionsFile, 'utf8'));
    tornCfg.providers[providerId] = {
      ...tornCfg.providers[providerId],
      baseUrl: 'https://sixth-tts.example.test/v1',
      revision: 'rev-sixth',
      keyHash: createHash('sha256').update('sk-sixth-secret').digest('hex'),
    };
    await writeFile(connectionsFile, JSON.stringify(tornCfg));
    assert.equal(await gateway.connections.credential(providerId), '');
    await assert.rejects(() => gateway.connections.sync(providerId), /Configure a compatible provider/);
    await assert.rejects(() => gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Fresh submit must fail closed on torn legacy update',
      idempotencyKey: 'fresh-submit-torn-legacy',
      library: {},
    }), /unavailable|configuration changed/);
    await gateway.tick();
    await Promise.all([...gateway.active.values()].map(task => task.done));
    const failedLegacyCrash = await gateway.getJob(legacyQueued.id);
    assert.equal(failedLegacyCrash.state, 'failed');
    assert.match(failedLegacyCrash.error!, /Provider is no longer available|Provider API origin changed|Provider or model configuration changed/);
    assert.equal(sentRequests.length, 0);

    // Re-saving via configure() repairs the torn state cleanly.
    await gateway.connections.configure(providerId, {
      baseUrl: 'https://sixth-tts.example.test/v1',
      apiKey: 'sk-sixth-secret',
      enabled: true,
    });
    assert.equal(await gateway.connections.credential(providerId), 'sk-sixth-secret');

    // Disable-only edit after status() (Codex R4 P2): key, URL, revision, and models stay unchanged,
    // yet the atomic locked snapshot in run() MUST see available=false and abort before dispatch.
    const queuedForDisable = await gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Disabled right after status check',
      idempotencyKey: 'worker-disabled-after-status',
      library: {},
    });
    let disabledAfterStatus = false;
    gateway.status = async (...args) => {
      const result = await origStatus(...args);
      if (!disabledAfterStatus) {
        disabledAfterStatus = true;
        await gateway.connections.configure(providerId, { enabled: false });
      }
      return result;
    };
    await gateway.tick();
    await Promise.all([...gateway.active.values()].map(task => task.done));
    const failedDisable = await gateway.getJob(queuedForDisable.id);
    assert.equal(failedDisable.state, 'failed');
    assert.match(failedDisable.error!, /Provider is no longer available/);
    assert.equal(sentRequests.length, 0);

    // Disable during worker runtime probe (Codex R5 P2): status() returns available=true, worker enters
    // requireLibraryMediaRuntime() (paused ffprobe), provider is disabled while probe is running, then probe finishes.
    // The dispatch-boundary locked check MUST abort before adapter.generate() sends any request.
    gateway.status = origStatus;
    await gateway.connections.configure(providerId, { enabled: true });
    const queuedForProbeDisable = await gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Disabled while worker waits on ffprobe',
      idempotencyKey: 'worker-disabled-during-probe',
      library: {},
    });
    await rm(marker, { force: true });
    await rm(gate, { force: true });
    process.env.HYPERFRAMES_FFPROBE_PATH = pausedProbe;
    await gateway.tick();
    await until(() => stat(marker).then(() => true, () => false));
    await gateway.connections.configure(providerId, { enabled: false });
    await writeFile(gate, 'go');
    await Promise.all([...gateway.active.values()].map(task => task.done));
    const failedProbeDisable = await gateway.getJob(queuedForProbeDisable.id);
    assert.equal(failedProbeDisable.state, 'failed');
    assert.match(failedProbeDisable.error!, /Provider is no longer available/);
    assert.equal(sentRequests.length, 0);

    // Disable right before compatibleProvider's progress('submitting') write (Codex R6 P2):
    // run()'s initial dispatch-boundary snapshot succeeds with available=true, then the provider is disabled
    // before compatibleProvider awaits progress('submitting'). The re-verification inside progress('submitting')
    // MUST abort before fetcher() issues the first outbound request.
    if (original === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH; else process.env.HYPERFRAMES_FFPROBE_PATH = original;
    await gateway.connections.configure(providerId, { enabled: true });
    const queuedForProgressDisable = await gateway.submit({
      modality: 'audio',
      model: modelId,
      mode: 'text-to-speech',
      prompt: 'Disabled right before compatible progress(submitting)',
      idempotencyKey: 'worker-disabled-before-submitting',
      library: {},
    });
    let sawDispatchCheck = false;
    let disabledBeforeSubmitting = false;
    const origMediaModels = gateway.connections.mediaModels.bind(gateway.connections);
    const origLock = store.lock.bind(store);
    gateway.connections.mediaModels = async () => {
      sawDispatchCheck = true;
      return origMediaModels();
    };
    store.lock = (async <T>(fn: () => Promise<T>): Promise<T> => {
      const prev = sawDispatchCheck;
      sawDispatchCheck = false;
      const result = await origLock(fn);
      if (sawDispatchCheck && !disabledBeforeSubmitting) {
        disabledBeforeSubmitting = true;
        gateway.connections.mediaModels = origMediaModels;
        store.lock = origLock;
        await gateway.connections.configure(providerId, { enabled: false });
      }
      sawDispatchCheck ||= prev;
      return result;
    }) as typeof store.lock;
    try {
      await gateway.tick();
      await Promise.all([...gateway.active.values()].map(task => task.done));
    } finally {
      gateway.connections.mediaModels = origMediaModels;
      store.lock = origLock;
    }
    assert.equal(disabledBeforeSubmitting, true);
    const failedProgressDisable = await gateway.getJob(queuedForProgressDisable.id);
    assert.equal(failedProgressDisable.state, 'failed');
    assert.match(failedProgressDisable.error!, /Provider is no longer available/);
    assert.equal(sentRequests.length, 0);

    // Catalogue sync atomic snapshot (Codex R6 P1): concurrent rotation between connections.json and
    // connection-secrets.json MUST block sync() on store.lock so sync() never sends a mismatched endpoint/key pair.
    await gateway.connections.configure(providerId, { enabled: true });
    let enteredSyncRotation!: () => void;
    let failSyncRotation!: (error: unknown) => void;
    const syncRotationReached = new Promise<void>((resolve, reject) => { enteredSyncRotation = resolve; failSyncRotation = reject; });
    let releaseSyncRotation!: () => void;
    const syncRotationGate = new Promise<void>(resolve => { releaseSyncRotation = resolve; });
    const syncRotation = store.lock(async () => {
      const cfg = JSON.parse(await readFile(connectionsFile, 'utf8'));
      cfg.providers[providerId] = {
        ...cfg.providers[providerId],
        baseUrl: 'https://seventh-tts.example.test/v1',
        revision: 'rev-seventh',
        keyHash: createHash('sha256').update('sk-seventh-secret').digest('hex'),
      };
      await writeFile(connectionsFile, JSON.stringify(cfg));
      enteredSyncRotation();
      await syncRotationGate;
      const keys = JSON.parse(await readFile(secretsFile, 'utf8'));
      keys[providerId] = 'sk-seventh-secret';
      await writeFile(secretsFile, JSON.stringify(keys));
    }).catch(err => { failSyncRotation(err); throw err; });
    await syncRotationReached;
    const syncPromise = gateway.connections.sync(providerId);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(sentRequests.length, 0);
    releaseSyncRotation();
    await Promise.all([syncRotation, syncPromise]);
    assert.equal(sentRequests.length, 1);
    assert.equal(sentRequests[0].url, 'https://seventh-tts.example.test/v1/models');
    assert.equal(sentRequests[0].auth, 'Bearer sk-seventh-secret');

    // OpenDesign reference upload pre-POST guard (Codex R7/R8 P2): rotating opendesign while returning the
    // first 413 (after the old pre-prepare progress('uploading') would already have completed) MUST abort inside
    // uploadAttempt()'s progress('uploading') after local compression, sending NO retry POST /uploads.
    clearLearnedOpenDesignUploadLimits();
    let cloudUploadCalls = 0;
    let cloudSubmitCalls = 0;
    let cloudGateway!: ModelGateway;
    cloudGateway = new ModelGateway(store, {
      detect: async () => [],
      fetcher: (async (input: string | URL) => {
        const url = String(input);
        if (/\/api\/v1\/media\/models(?:\?|$)/.test(url)) {
          return Response.json({
            models: [{
              model: 'cloud-edit',
              kind: 'image',
              capabilities: { edits: true, max_input_images: 1 },
            }],
          });
        }
        if (url.endsWith('/api/v1/media/uploads')) {
          cloudUploadCalls++;
          if (cloudUploadCalls === 1) {
            // Rotate key right as the first >2 MiB upload receives 413 so compression runs with the stale key
            // captured in uploadInputs; the retry attempt MUST re-verify inside uploadAttempt() and abort before POST #2.
            await cloudGateway.configureProvider('opendesign', { apiKey: 'sk-cloud-rotated' });
            return Response.json({ error: 'asset_too_large' }, { status: 413 });
          }
          return Response.json({ error: 'must not send retry POST /uploads after key rotation' }, { status: 500 });
        }
        if (url.includes('/api/v1/media/images')) {
          cloudSubmitCalls++;
        }
        return Response.json({ error: 'must not reach submit' }, { status: 500 });
      }) as typeof fetch,
    });
    try {
      await cloudGateway.configureProvider('opendesign', {
        baseUrl: 'https://cloud-upload-guard.example.test',
        apiKey: 'sk-cloud-before',
        enabled: true,
      });
      await cloudGateway.ensureCloudCatalogFresh(true);
      const bigRefPath = path.join(store.directory, 'cloud-ref-big.png');
      const genBig = await execute(
        verificationBinaries().ffmpeg,
        ['-v', 'error', '-f', 'lavfi', '-i', "nullsrc=s=1300x1300,format=rgb24,geq=r='random(1)*255':g='random(2)*255':b='random(3)*255'", '-frames:v', '1', '-y', bigRefPath],
        store.directory,
        30_000,
      );
      assert.equal(genBig.code, 0, genBig.stderr);
      assert.ok((await stat(bigRefPath)).size > OPEN_DESIGN_LEGACY_UPLOAD_LIMIT_BYTES);
      const refAsset = await new AssetLibrary(store).importFile(bigRefPath, { requestId: 'cloud-ref-upload', name: 'Big Ref' });
      const cloudJob = await cloudGateway.submit({
        modality: 'image',
        model: 'opendesign:cloud-edit',
        prompt: 'Edit with >2 MiB reference',
        idempotencyKey: 'cloud-upload-413-rotate-guard',
        library: { references: [{ assetId: refAsset.id, versionId: refAsset.currentVersionId }] },
      });
      await cloudGateway.tick();
      await Promise.all([...cloudGateway.active.values()].map(task => task.done));
      const failedCloud = await cloudGateway.getJob(cloudJob.id);
      assert.equal(failedCloud.state, 'failed');
      assert.match(failedCloud.error!, /Provider or model configuration changed/);
      assert.equal(cloudUploadCalls, 1);
      assert.equal(cloudSubmitCalls, 0);
    } finally {
      clearLearnedOpenDesignUploadLimits();
      await cloudGateway.close();
    }
  } finally {
    await writeFile(gate, 'go').catch(() => {});
    await gateway.close();
    if (original === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH; else process.env.HYPERFRAMES_FFPROBE_PATH = original;
  }
}, false));

test('immutable upload versions, content-based receipts, filters and reversible trash survive reopening', () => fixture(async store => {
  const library = new AssetLibrary(store), first = await image(store.directory), duplicate = path.join(store.directory, 'copy.png');
  await writeFile(duplicate, await readFile(first));
  const a = await library.importFile(first, { requestId: 'upload', name: 'Landscape' });
  assert.equal((await library.importFile(duplicate, { requestId: 'upload', name: 'Landscape' })).id, a.id);
  assert.equal((await library.list()).total, 1);
  const old = await library.resolve({ assetId: a.id, versionId: a.currentVersionId });
  const second = await image(store.directory, 'second.png', 'blue');
  await assert.rejects(library.importFile(second, { requestId: 'upload', name: 'Landscape' }), /REQUEST_ID_CONFLICT/);
  const b = await library.importFile(second, { requestId: 'edit', name: 'Landscape', assetId: a.id, parentVersionId: a.currentVersionId });
  assert.equal(b.versions.length, 2); assert.equal(b.versions[1].parentVersionId, a.currentVersionId);
  assert.deepEqual(await readFile(old.filename), await readFile(first));
  assert.equal((await library.list({ modality: 'video' })).total, 0);
  assert.equal((await library.list({ source: 'upload', query: 'land' })).total, 1);
  await library.update(a.id, { trashed: true }); assert.equal((await library.list()).total, 0); assert.equal((await library.list({ trash: true })).total, 1);
  await assert.rejects(library.resolve({ assetId: a.id, versionId: a.currentVersionId }), /UNAVAILABLE/);
  await library.update(a.id, { trashed: false, currentVersionId: a.currentVersionId });
  assert.equal((await new AssetLibrary(store).get(a.id)).versions.length, 2);
  assert.equal((await stat(old.filename)).mode & 0o777, 0o600);
  await assert.rejects(library.get('../outside'), /NOT_FOUND/);
  await symlink(first, path.join(store.directory, 'linked.png'));
  await assert.rejects(library.importFile(path.join(store.directory, 'linked.png'), { requestId: 'link', name: 'link' }));
  await writeFile(path.join(store.directory, 'fake.png'), '<script>bad</script>');
  await assert.rejects(library.importFile(path.join(store.directory, 'fake.png'), { requestId: 'fake', name: 'fake' }), /not readable/);
}, false));

test('an AVIF still is probed as an image, not as the MP4 its container resembles', () => fixture(async store => {
  // 64 x 64 red still, major brand "avif".
  const still = Buffer.from('AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAlAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAABAAAAAQAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAtbWRhdAoLAgAABVV//Gr5gEAyFhAA1wIZZMMCAAAIAYtJxybx8/EU+8A=', 'base64');
  const file = path.join(store.directory, 'still.avif');
  await writeFile(file, still);
  assert.deepEqual(await probeLibraryMedia(file), { modality: 'image', mimeType: 'image/avif', extension: 'avif', bytes: still.length, width: 64, height: 64 });
  const asset = await new AssetLibrary(store).importFile(file, { requestId: 'avif', name: 'Still' });
  assert.equal(asset.modality, 'image');
}));

test('a video stored sideways is probed at the size it plays at', () => fixture(async store => {
  const ffmpeg = async (...args: string[]) => { const result = await execute(verificationBinaries().ffmpeg, ['-v', 'error', ...args], store.directory, 20_000); assert.equal(result.code, 0, result.stderr); };
  const flat = path.join(store.directory, 'flat.mp4'), turned = path.join(store.directory, 'turned.mp4'), flipped = path.join(store.directory, 'flipped.mp4');
  await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10:duration=1', '-an', '-y', flat);
  // What a phone held upright records: landscape frames plus a display matrix.
  await ffmpeg('-display_rotation', '90', '-i', flat, '-c', 'copy', '-y', turned);
  await ffmpeg('-display_rotation', '180', '-i', flat, '-c', 'copy', '-y', flipped);
  const size = async (file: string) => { const media = await probeLibraryMedia(file); return [media.width, media.height]; };
  assert.deepEqual(await size(flat), [64, 48]);
  assert.deepEqual(await size(turned), [48, 64]);
  assert.deepEqual(await size(flipped), [64, 48]);
}));

test('workspace generation keeps job identity and pinned references without requiring a project', () => fixture(async store => {
  const original = await image(store.directory), bytes = await readFile(original); let calls = 0;
  const gateway = new ModelGateway(store, { detect: agents, codex: async () => { calls++; return bytes; } });
  const input = { modality: 'image' as const, model: 'codex:image-generation', prompt: 'A lake\nAt sunrise', library: {}, idempotencyKey: 'generate' };
  const job = await gateway.submit(input); assert.equal(job.projectId, undefined);
  assert.equal((await gateway.submit(input)).id, job.id);
  await gateway.tick(); await Promise.all([...gateway.active.values()].map(task => task.done));
  const completed = await gateway.getJob(job.id); assert.equal(completed.state, 'completed', completed.error); assert.equal(calls, 1);
  const reference = completed.libraryAssets![0], asset = await new AssetLibrary(store).get(reference.assetId);
  assert.equal(asset.versions[0].prompt, 'A lake\nAt sunrise'); assert.equal(asset.name, 'A lake At sunrise');
  const edited = await gateway.submit({ ...input, idempotencyKey: 'edit', library: { assetId: asset.id, parentVersionId: reference.versionId, references: [reference] } });
  await new AssetLibrary(store).update(asset.id, { trashed: true });
  await gateway.tick(); await Promise.all([...gateway.active.values()].map(task => task.done));
  assert.equal((await gateway.getJob(edited.id)).state, 'completed');
  assert.ok((await new AssetLibrary(store).get(asset.id)).trashedAt, 'A running job preserves trash state and retains its paid output');
  const versions = (await new AssetLibrary(store).get(asset.id)).versions;
  assert.equal(versions.length, 2); assert.deepEqual(versions[1].references, [reference]);
  assert.equal((await gateway.submit(input)).id, job.id); assert.equal(calls, 2);
  await gateway.close();
}, false));

test('workspace asset catalog filters before pagination, counts all matches, and propagates read errors', () => fixture(async store => {
  const records = path.join(store.directory, 'asset-library', 'records');
  await mkdir(records, { recursive: true });
  const ids = Array.from({ length: 1001 }, (_, index) => `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`);
  await Promise.all(ids.map((id, index) => writeFile(path.join(records, `${id}.json`), JSON.stringify({
    id, name: index === 0 ? 'Oldest kitchen video' : `Poster ${index}`, modality: index === 0 ? 'video' : 'image', versions: [], updatedAt: index,
  }))));

  const fetch = transport(store);
  const endpoint = '/motion-api/super-agent/resources?kind=asset';
  const catalog = await (await fetch(`${endpoint}&limit=1000`)).json();
  assert.equal(catalog.counts.assets, ids.length);
  assert.equal(catalog.items.length, 1000);
  assert.deepEqual(catalog.assetPage, { total: 1001, nextOffset: 1000 });
  const oldPage = await (await fetch(`${endpoint}&offset=1000`)).json();
  assert.deepEqual(oldPage.items.map(item => item.id), [ids[0]]);
  assert.deepEqual(oldPage.assetPage, { total: 1001, nextOffset: null });

  for (const filter of ['modality=video', 'limit=1&query=kitchen', 'modality=video&query=kitchen']) {
    const matching = await (await fetch(`${endpoint}&${filter}`)).json();
    assert.deepEqual(matching.items.map(item => item.id), [ids[0]]);
    assert.deepEqual(matching.assetPage, { total: 1, nextOffset: null });
    assert.equal(matching.counts.assets, ids.length);
  }
  const noMatches = await (await fetch(`${endpoint}&modality=image&query=kitchen`)).json();
  assert.deepEqual(noMatches.items, []);
  assert.deepEqual(noMatches.assetPage, { total: 0, nextOffset: null });
  const unified = await (await fetch('/motion-api/super-agent/resources?query=kitchen')).json();
  assert.ok(unified.items.some(item => item.id === ids[0]));
  await assert.rejects(new AssetLibrary(store).list({ limit: 101 }), /Invalid asset pagination/);

  await writeFile(path.join(records, `${ids[0]}.json`), '{');
  const failed = await fetch(`${endpoint}&modality=video`);
  assert.equal(failed.ok, false);
  assert.equal(typeof (await failed.json()).error, 'string');
}));

test('asset HTTP uploads are replayable and media supports byte ranges; project imports pin independent copies', () => fixture(async store => {
  const source = await image(store.directory), bytes = await readFile(source), fetch = transport(store);
  const upload = (request = 'browser-upload') => fetch('/motion-api/assets/upload?requestId=' + request, { method: 'POST', body: new Blob([bytes]), headers: { 'X-File-Name': encodeURIComponent('My image.png') } });
  const refused = await upload('video-picker&modality=video');
  assert.equal(refused.ok, false);
  assert.match(await refused.text(), /Unsupported media type/);
  assert.equal((await new AssetLibrary(store).list()).total, 0);
  const response = await upload(); assert.equal(response.status, 200, await response.clone().text());
  const { asset } = await response.json(); assert.equal((await (await upload()).json()).asset.id, asset.id);
  const picker = await fetch('/motion-api/super-agent/resources?kind=asset&limit=200');
  assert.equal(picker.status, 200);
  assert.deepEqual((await picker.json()).items.map(item => item.id), [asset.id]);
  const url = `/motion-api/assets/${asset.id}/versions/${asset.currentVersionId}/file`;
  const range = await fetch(url, { headers: { Range: 'bytes=0-7' } }); assert.equal(range.status, 206); assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(0, 8));
  const download = await fetch(url + '?download=1'); assert.match(download.headers.get('content-disposition')!, /attachment/);
  const named = await fetch(assetDownloadUrl(asset.id, asset.currentVersionId, "测试 · 夏日's 封面"), { method: 'HEAD' });
  assert.equal(named.status, 200);
  const utf8Name = named.headers.get('content-disposition')!.split("UTF-8''")[1];
  assert.ok(utf8Name.includes('%27'));
  assert.equal(decodeURIComponent(utf8Name), "测试 · 夏日's 封面.png");
  const invalid = await fetch(url, { headers: { Range: 'bytes=999999-' } }); assert.equal(invalid.status, 416);
  const service = new Phase1Service(store, pluginRoot, { origin: () => 'http://localhost:4173', nativeUrl: () => undefined, openProject: async () => {}, mutation: async task => task(), cancel: async () => {} });
  const project = await service.call('openmotion_create_project', { requestId: 'project', projectType: 'natural_language', title: 'Film', requirements: 'A silent film' });
  await new AssetLibrary(store).update(asset.id, { name: 'User chosen name' });
  const imported = await service.call('openmotion_assets', { action: 'import_to_project', projectId: project.projectId, requestId: 'import', assetId: asset.id, versionId: asset.currentVersionId });
  assert.equal(imported.items[0].name, 'User chosen name');
  assert.equal(imported.status, 'completed', JSON.stringify(imported)); assert.equal(imported.appliedToTimeline, false);
  const copied = path.join(store.projectDirectoryFor(project.projectId), imported.items[0].path);
  await new AssetLibrary(store).update(asset.id, { name: 'Later library name' });
  const reused = await service.call('openmotion_assets', { action: 'import_to_project', projectId: project.projectId, requestId: 'import-again', assetId: asset.id, versionId: asset.currentVersionId });
  assert.equal(reused.status, 'completed');
  assert.equal(reused.items[0].assetId, imported.items[0].assetId);
  assert.equal(reused.items[0].name, 'User chosen name');
  const replay = await service.call('openmotion_assets', { action: 'import_to_project', projectId: project.projectId, requestId: 'import', assetId: asset.id, versionId: asset.currentVersionId });
  assert.equal(replay.items[0].assetId, imported.items[0].assetId);
  assert.equal(replay.items[0].name, 'User chosen name');
  await new AssetLibrary(store).update(asset.id, { trashed: true });
  assert.deepEqual(await readFile(copied), bytes);
}, false));

test('in-app Agent streams, confirms generation, persists threads, rejects duplicate turns and stops without resubmitting', t => fixture(async store => {
  const binaries: any[] = [];
  class FakeRpc {
    notify: (message: any) => void; sent: any[] = []; requests: any[] = [];
    constructor(_bin: string, _cwd: string, notify: (message: any) => void) { this.notify = notify; binaries.push(this); }
    async request(method: string, params: any) { this.requests.push({ method, params }); return method.startsWith('thread/') ? { thread: { id: 'codex-thread' } } : method === 'turn/start' ? { turn: { id: 'turn' } } : {}; }
    send(value: any) { this.sent.push(value); }
    close() {}
  }
  const chats = new AssetConversations(store, { resolve: async () => '/fake/codex', rpc: FakeRpc as unknown as typeof AssetAgentRpc });
  t.after(() => chats.close());
  const chat = await chats.create(), input = { requestId: 'one', text: 'Make a lake image', model: 'fixture-model', reasoning: 'high' };
  assert.equal(chats.pending, 0);
  await chats.start(chat.id, input); await until(() => binaries[0]?.requests.some((r: any) => r.method === 'turn/start'));
  assert.equal(chats.pending, 1);
  const rpc = binaries[0];
  const accountGateway = gatewayFor(store); accountGateway.options.detect = agents;
  const refreshes: boolean[] = [];
  let accountTier = 'go';
  const summary = t.mock.method(accountGateway.account, 'summary', async (refresh = false) => {
    refreshes.push(refresh);
    if (refresh) accountTier = 'plus';
    return { state: 'signed-in', plan: accountTier, balance: '0.00', billingUnavailable: false, consoleUrl: 'https://example.test', user: { email: 'private@example.test' } };
  });
  rpc.notify({ id: 88, method: 'item/tool/call', params: { tool: 'openmotion_asset_models', arguments: {} } });
  await until(() => rpc.sent.some((r: any) => r.id === 88));
  const reply = rpc.sent.find((r: any) => r.id === 88).result;
  assert.equal(reply.success, true);
  assert.deepEqual(refreshes, [false]);
  const account = JSON.parse(reply.contentItems[0].text).providers.find((p: any) => p.id === 'account');
  assert.deepEqual(account, { id: 'account', available: true, reason: 'Signed in; multimodal generation requires OpenDesign Plus or above', mediaEntitlement: 'not-included', plan: 'go', hasBalance: false });
  assert.doesNotMatch(reply.contentItems[0].text, /0\.00|private@example|"balance"/);
  rpc.notify({ id: 87, method: 'item/tool/call', params: { tool: 'openmotion_asset_models', arguments: { refreshAccount: true } } });
  await until(() => rpc.sent.some((r: any) => r.id === 87));
  const refreshedReply = rpc.sent.find((r: any) => r.id === 87).result;
  assert.equal(refreshedReply.success, true);
  assert.deepEqual(refreshes, [false, true]);
  const refreshedAccount = JSON.parse(refreshedReply.contentItems[0].text).providers.find((p: any) => p.id === 'account');
  assert.deepEqual(refreshedAccount, { id: 'account', available: true, reason: 'Included with your account', mediaEntitlement: 'included', plan: 'plus' });
  rpc.notify({ id: 86, method: 'item/tool/call', params: { tool: 'openmotion_asset_models', arguments: { refreshAccount: 'yes' } } });
  await until(() => rpc.sent.some((r: any) => r.id === 86));
  assert.equal(rpc.sent.find((r: any) => r.id === 86).result.success, false);
  summary.mock.restore();
  rpc.notify({ id: 89, method: 'item/tool/call', params: { tool: 'openmotion_asset_models', arguments: {} } });
  await until(() => rpc.sent.some((r: any) => r.id === 89));
  const signedOut = JSON.parse(rpc.sent.find((r: any) => r.id === 89).result.contentItems[0].text).providers.find((p: any) => p.id === 'account');
  assert.deepEqual(Object.keys(signedOut).sort(), ['available', 'id', 'reason']);

  assert.equal(rpc.requests.find((r: any) => r.method === 'turn/start').params.effort, 'high');
  await assert.rejects(chats.start(chat.id, { requestId: 'invalid-effort', text: 'hello', reasoning: 'high' }), /Choose an Agent model/);
  assert.equal(rpc.requests.find((r: any) => r.method === 'thread/start').params.sandbox, 'read-only');
  assert.ok(rpc.requests.find((r: any) => r.method === 'thread/start').params.dynamicTools.some((tool: any) => tool.name === 'openmotion_assets_use'));
  rpc.notify({ method: 'item/agentMessage/delta', params: { itemId: 'message', delta: 'Creating an image.' } });
  assert.equal((await chats.get(chat.id)).messages.at(-1)?.text, 'Creating an image.');
  await assert.rejects(chats.start(chat.id, { ...input, requestId: 'two' }), /already working/);
  assert.equal((await chats.start(chat.id, input)).id, chat.id);
  rpc.notify({ id: 90, method: 'item/tool/call', params: { tool: 'openmotion_assets', callId: 'paid', arguments: { action: 'generate', requestId: 'agent-choice', model: 'codex:image-generation', modality: 'image', prompt: 'A lake' } } });
  await until(async () => (await chats.get(chat.id)).approvals.length === 1);
  assert.equal((await gatewayFor(store).listJobs()).length, 0);
  const approval = (await chats.get(chat.id)).approvals[0]; await chats.answer(chat.id, approval.id, false);
  await until(() => rpc.sent.some((r: any) => r.id === 90));
  assert.equal(rpc.sent.find((r: any) => r.id === 90).result.success, false);
  assert.equal((await gatewayFor(store).listJobs()).length, 0);
  const gateway = gatewayFor(store); gateway.options.detect = agents;
  gateway.options.codex = async () => readFile(await image(store.directory));
  rpc.notify({ id: 91, method: 'item/tool/call', params: { tool: 'openmotion_assets', callId: 'approved', arguments: { action: 'generate', requestId: 'proposed', model: 'codex:image-generation', modality: 'image', prompt: 'A lake' } } });
  await until(async () => (await chats.get(chat.id)).approvals.length === 1);
  await chats.answer(chat.id, (await chats.get(chat.id)).approvals[0].id, true);
  await until(() => rpc.sent.some((r: any) => r.id === 91));
  const toolResult = rpc.sent.find((r: any) => r.id === 91).result;
  assert.equal(toolResult.success, true, JSON.stringify(toolResult));
  const approvedJob = JSON.parse(toolResult.contentItems[0].text).job;
  assert.equal(approvedJob.library.conversationId, chat.id);
  await gateway.tick(); await Promise.all([...gateway.active.values()].map(task => task.done));
  assert.equal((await gateway.getJob(approvedJob.id)).state, 'completed');
  const pinned = (await gateway.getJob(approvedJob.id)).libraryAssets![0];
  rpc.notify({ id: 92, method: 'item/tool/call', params: { tool: 'openmotion_assets_use', arguments: { action: 'read', ...pinned } } });
  await until(() => rpc.sent.some((r: any) => r.id === 92));
  const viewed = rpc.sent.find((r: any) => r.id === 92).result;
  assert.equal(viewed.success, true);
  assert.ok(viewed.contentItems.some((item: any) => item.type === 'inputImage' && item.imageUrl.startsWith('data:image/png;base64,')));
  const tone = path.join(store.directory, 'chat-audio.wav');
  assert.equal((await execute(verificationBinaries().ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.2', tone], store.directory)).code, 0);
  const audio = await new AssetLibrary(store).importFile(tone, { requestId: 'chat-audio', name: 'Audio' });
  rpc.notify({ id: 93, method: 'item/tool/call', params: { tool: 'openmotion_assets_use', arguments: { action: 'read', assetId: audio.id, versionId: audio.currentVersionId } } });
  await until(() => rpc.sent.some((r: any) => r.id === 93));
  assert.ok(rpc.sent.find((r: any) => r.id === 93).result.contentItems.some((item: any) => item.type === 'inputAudio' && item.audioUrl.startsWith('data:audio/wav;base64,')));
  assert.doesNotMatch(JSON.stringify((await chats.get(chat.id)).messages), /base64|"data":/);
  rpc.notify({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  await until(() => !chats.active.size);
  assert.equal(chats.pending, 0);
  await chats.start(chat.id, { requestId: 'follow-up', text: 'Try another idea' });
  await until(() => binaries[1]?.requests.some((r: any) => r.method === 'turn/start'));
  assert.equal(binaries[1].requests.find((r: any) => r.method === 'thread/resume').params.threadId, 'codex-thread');
  assert.equal((await chats.start(chat.id, input)).id, chat.id);
  await assert.rejects(chats.start(chat.id, { ...input, text: 'Different paid work' }), /REQUEST_ID_CONFLICT/);
  await chats.stop(chat.id); assert.equal((await chats.get(chat.id)).state, 'cancelled');
  await chats.start(chat.id, { requestId: 'follow-up', text: 'Try another idea' }); assert.equal(binaries.length, 2);
  await chats.start(chat.id, input);
  const restarted = new AssetConversations(store, { resolve: async () => { throw new Error('Replay must not need Codex'); } });
  const replay = await restarted.start(chat.id, input);
  assert.equal(replay.messages.filter(message => message.role === 'user').length, 2);
  assert.equal(replay.requestReceipts?.length, 2);
  await assert.rejects(restarted.start(chat.id, { ...input, text: 'Different paid work' }), /REQUEST_ID_CONFLICT/);
  assert.equal(binaries.length, 2);
  await chats.close(); await gatewayFor(store).close();
}, false));

test('legacy conversation receipts survive new turns and replay after references are trashed', () => fixture(async store => {
  const library = new AssetLibrary(store), asset = await library.importFile(await image(store.directory), { requestId: 'reference', name: 'Reference' });
  let launches = 0;
  class FakeRpc {
    constructor() { launches++; }
    async request(method: string) { return method.startsWith('thread/') ? { thread: { id: 'legacy-thread' } } : method === 'turn/start' ? { turn: { id: 'turn' } } : {}; }
    send() {}
    close() {}
  }
  const chats = new AssetConversations(store, { resolve: async () => '/fake/codex', rpc: FakeRpc as unknown as typeof AssetAgentRpc });
  try {
    const chat = await chats.create(), input = { requestId: 'legacy', text: 'Use this reference', references: [{ assetId: asset.id, versionId: asset.currentVersionId }] };
    await writeFile(await chats.file(chat.id), JSON.stringify({ ...chat, lastRequestId: input.requestId, lastRequestHash: assetHash(input) }));
    await chats.start(chat.id, { requestId: 'next', text: 'A new turn' });
    await until(() => launches === 1);
    await chats.stop(chat.id);
    await library.update(asset.id, { trashed: true });
    const restarted = new AssetConversations(store, { resolve: async () => null });
    assert.equal((await restarted.start(chat.id, input)).requestReceipts?.length, 2);
    await assert.rejects(restarted.start(chat.id, { ...input, text: 'Changed legacy input' }), /REQUEST_ID_CONFLICT/);
    assert.equal(launches, 1);
  } finally { await chats.close(); }
}, false));

test('audio assets persist probed waveforms, filter by server-side audioKind, search voice names, and derive short titles', () => fixture(async store => {
  const library = new AssetLibrary(store);
  const wav = path.join(store.directory, 'voice-sample.wav');
  assert.equal((await execute(verificationBinaries().ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4', wav], store.directory)).code, 0);
  const uploaded = await library.importFile(wav, { requestId: 'upload-audio-1', name: 'Uploaded cue' });
  assert.ok(Array.isArray(uploaded.versions[0].waveform) && uploaded.versions[0].waveform!.length === 128);
  assert.equal(uploaded.versions[0].audioKind, 'upload');

  const speechPrepared = await library.prepare(wav);
  const speech = await store.lock(() => library.addLocked(speechPrepared, {
    name: audioAssetTitle('把需求详情页做成一个交付视图。负责人打开需求后，可以直接看出需求拆成了哪些工作、每项进展如何。'),
    expectedModality: 'audio',
    version: { source: 'generated', prompt: '把需求详情页做成一个交付视图。负责人打开需求后，可以直接看出需求拆成了哪些工作、每项进展如何。', model: 'opendesign:elevenlabs-v3', parameters: { voice: '21m00Tcm4TlvDq8ikWAM' }, references: [], requestId: 'gen-speech-1', requestHash: 'h1' },
  }));
  assert.equal(speech.name, '把需求详情页做成一个交付视图。');
  assert.equal(speech.versions[0].audioKind, 'speech');

  const sfxPrepared = await library.prepare(wav);
  await store.lock(() => library.addLocked(sfxPrepared, {
    name: 'Whoosh',
    expectedModality: 'audio',
    version: { source: 'generated', prompt: 'Cinema whoosh', model: 'fal:fal-ai/elevenlabs/sound-effects/v2', parameters: { duration_seconds: 2 }, references: [], requestId: 'gen-sfx-1', requestHash: 'h2' },
  }));

  // Persisted audioKind preserves catalogue mode/label classification even for opaque endpoint IDs.
  const opaqueSpeechPrepared = await library.prepare(wav);
  const opaqueSpeech = await store.lock(() => library.addLocked(opaqueSpeechPrepared, {
    name: 'Opaque narrator',
    expectedModality: 'audio',
    version: {
      source: 'generated',
      prompt: 'Narrator intro',
      model: 'opendesign:acme/narrator-v2',
      audioKind: classifyAudioKind('opendesign:acme/narrator-v2', 'text-to-speech', 'generated', 'acme/narrator-v2 Acme Narrator'),
      parameters: {},
      references: [],
      requestId: 'gen-opaque-speech',
      requestHash: 'h3',
    },
  }));
  assert.equal(opaqueSpeech.versions[0].audioKind, 'speech');

  const opaqueSfxPrepared = await library.prepare(wav);
  const opaqueSfx = await store.lock(() => library.addLocked(opaqueSfxPrepared, {
    name: 'Opaque impact',
    expectedModality: 'audio',
    version: {
      source: 'generated',
      prompt: 'Impact boom',
      model: 'opendesign:acme/impact-v1',
      audioKind: classifyAudioKind('opendesign:acme/impact-v1', 'text-to-audio', 'generated', 'acme/impact-v1 Acme Sound Effects'),
      parameters: {},
      references: [],
      requestId: 'gen-opaque-sfx',
      requestHash: 'h4',
    },
  }));
  assert.equal(opaqueSfx.versions[0].audioKind, 'sfx');

  assert.equal((await library.list({ modality: 'audio', audioKind: 'speech' })).total, 2);
  assert.equal((await library.list({ modality: 'audio', audioKind: 'sfx' })).total, 2);
  assert.equal((await library.list({ modality: 'audio', audioKind: 'upload' })).total, 1);
  assert.equal((await library.list({ modality: 'audio', audioKind: 'music' })).total, 0);
  // Searching by friendly voice name finds assets storing the raw ElevenLabs voice ID.
  assert.equal((await library.list({ modality: 'audio', query: 'Rachel' })).assets.map(a => a.id).includes(speech.id), true);
}, false));
