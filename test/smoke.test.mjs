/**
 * Smoke test: boot the plugin's host half against a stub DSH context and a
 * real http.Server, then exercise the HTTP surface end to end
 * (list → settings → control → state → stream 200/206 → dispose).
 * No DSH runtime required — CI/L5-style sandbox verification can run this in
 * a plain Node process without touching real user data (DSH_HOME is isolated).
 *
 * Run: node --test test/smoke.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

test('smoke: host boots, serves list/settings/control/stream and disposes cleanly', async () => {
  const home = await mkdtemp(join(tmpdir(), 'x-'));
  process.env.DSH_HOME = home; // 隔离数据根（settings.json 与默认音乐目录）
  const musicDir = join(home, 'lib'); await mkdir(musicDir, {recursive:true});
  const wav = Buffer.alloc(1044,0); wav.write('RIFF',0); wav.writeUInt32LE(1036,4); wav.write('WAVE',8);
  await writeFile(join(musicDir,'A - B.wav'), wav);

  const effects=[]; const routes=[]; const tools=[];
  const ctx={effect(f){effects.push(f);return ()=>{};},webServer:{register(r){routes.push(r);return ()=>{};}},tools:{register(t){tools.push(t);return ()=>{};}}};
  const mod=await import('../index.js?isolated');
  mod.apply(ctx,{dirs:[musicDir]});
  const disposers=[];
  for (const f of effects.splice(0)) { const d = await f(); if (typeof d === 'function') disposers.push(d); }
  const handler=routes[0].handler;
// handler 是 (req, res)：包一层真实 http.Server，用 fetch 走完整请求生命周期。
  const server = createServer((rq,rs)=>handler(rq,rs));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port;
  const listJson = await (await fetch('http://127.0.0.1:'+port+'/dsh-pet-music/list')).json();
  assert.equal(listJson.ok, true);
  assert.ok(listJson.tracks.length >= 1);
  const t0 = listJson.tracks[0];
  const settingsJson = await (await fetch('http://127.0.0.1:'+port+'/dsh-pet-music/settings')).json();
  assert.equal(settingsJson.ok, true);
  assert.ok(Array.isArray(settingsJson.dirs));
  const controlJson = await (await fetch('http://127.0.0.1:'+port+'/dsh-pet-music/control',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'play',index:0})})).json();
  assert.equal(controlJson.ok, true, 'control play should succeed');
  const stateJson = await (await fetch('http://127.0.0.1:'+port+'/dsh-pet-music/state')).json();
  assert.equal(stateJson.desired.action, 'play');
  assert.equal(stateJson.desired.trackId, t0.id);
  const tid = t0.id;
  const r5 = await fetch('http://127.0.0.1:'+port+'/dsh-pet-music/stream?id='+encodeURIComponent(tid));
  const buf = Buffer.from(await r5.arrayBuffer());
  assert.equal(r5.status, 200);
  assert.ok(buf.length > 44, 'stream must carry real audio bytes');
  assert.match(r5.headers.get('content-type') ?? '', /^audio\//);
  const r6 = await fetch('http://127.0.0.1:'+port+'/dsh-pet-music/stream?id='+encodeURIComponent(tid),{headers:{Range:'bytes=0-99'}});
  assert.equal(r6.status, 206, 'Range must be honored with 206');
  assert.equal((await r6.arrayBuffer()).byteLength, 100);
  server.close();
  for (const d of disposers) await d();

  console.log('smoke assertions all passed');
});
