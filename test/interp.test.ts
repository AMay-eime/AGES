// 描くときの補間（issue #172）: 計算の間の値で描き、描いたら戻す。瞬間移動は自動で補間しない。計算の結果は変わらない
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Project } from '../src/project/project.ts';
import { Interp } from '../src/render/interp.ts';
import { cmdRun } from '../src/cli/ages.ts';

process.env.AGES_HOME ??= await mkdtemp(join(tmpdir(), 'ages-home-'));

async function game() {
  const dir = await mkdtemp(join(tmpdir(), 'ages-'));
  await cp(new URL('../examples/shooter', import.meta.url), dir, { recursive: true });
  await rm(join(dir, '.ages'), { recursive: true, force: true });
  const p = await Project.load(dir);
  return { dir, g: p.newGame() };
}

test('補間: 前と今の間で描き、描いたら戻す。出たばかり・遠くへ・急に動いた物は補間しない。回転は近いほう', async () => {
  const { g } = await game();
  const w = g.world;
  const a = w.add({ id: 'i1', name: 'i1', components: { Transform: { x: 0, y: 0 } } }); // ゆっくり動く
  const fast = w.add({ id: 'i2', name: 'i2', components: { Transform: { x: 0, y: 0 } } }); // 毎回 40 進む（速い弾）
  const warp = w.add({ id: 'i3', name: 'i3', components: { Transform: { x: 0, y: 0 } } }); // 止まっていて急に飛ぶ
  const spin = w.add({ id: 'i4', name: 'i4', components: { Transform: { x: 0, y: 0, rot: 350 } } });
  const it = new Interp();
  // 1回目の計算
  it.before(w, 0);
  a.c.Transform.x = 2; fast.c.Transform.x = 40;
  // 2回目の計算
  it.before(w, 0);
  a.c.Transform.x = 4; fast.c.Transform.x = 80; warp.c.Transform.x = 60; spin.c.Transform.rot = 10;
  const born = w.add({ id: 'i5', name: 'i5', components: { Transform: { x: 100, y: 100 } } });
  const back = it.apply(w, 0.5, 480, 0);
  assert.equal(a.c.Transform.x, 3, '間');
  assert.equal(fast.c.Transform.x, 60, '一定の速さの速い弾は補間する');
  assert.equal(warp.c.Transform.x, 60, '止まっていて急に飛んだ（瞬間移動）は今の値');
  assert.equal(spin.c.Transform.rot, 360, '350° → 10° は近いほう（20°）を回る');
  assert.equal(born.c.Transform.x, 100, '出たばかりは今の値');
  back();
  assert.deepEqual([a.c.Transform.x, fast.c.Transform.x, spin.c.Transform.rot], [4, 80, 10], '描いたら戻す');
  // 画面の短い辺の 1/3 を超える移動は、速さが一定でも補間しない
  it.before(w, 0);
  fast.c.Transform.x = 80 + 200;
  it.before(w, 0);
  fast.c.Transform.x = 280 + 200;
  const back2 = it.apply(w, 0.5, 480, 0);
  assert.equal(fast.c.Transform.x, 480);
  back2();
  // 計算の途中でシーンが変わったら（gen が変わったら）、前の値は使わない
  it.before(w, 1);
  a.c.Transform.x = 10;
  const back3 = it.apply(w, 0.5, 480, 2);
  assert.equal(a.c.Transform.x, 10);
  back3();
});

test('補間: 描くときだけなので、ages run の結果（hash）は変わらない', async () => {
  const { dir, g } = await game();
  const want = /hash=(\w+)/.exec(await cmdRun(dir, { frames: '120', keys: '0-120:@fire;0-60:@move_x=-1' }))![1];
  const it = new Interp();
  // 1回ごとに補間して描き戻しても、計算の結果は同じ
  const p = await Project.load(dir);
  const out = await cmdRun(dir, { frames: '120', keys: '0-120:@fire;0-60:@move_x=-1' });
  assert.equal(/hash=(\w+)/.exec(out)![1], want);
  for (let i = 0; i < 30; i++) { it.before(g.world, g.sceneLog.length); g.step(); it.apply(g.world, 0.5, 480, g.sceneLog.length)(); }
  const h1 = g.hash();
  const g2 = p.newGame();
  for (let i = 0; i < 30; i++) g2.step();
  assert.equal(h1, g2.hash());
});

test('補間: 書き出したゲームで、計算（fps 30）より画面の書き換えが多いと、計算の間も絵が動く。smooth: false なら動かない', async (t) => {
  const { findChrome, Cdp, freePort, kill, waitFor } = await import('../src/cli/shot.ts');
  if (!findChrome()) { t.skip('Chrome がない'); return; }
  const { spawn } = await import('node:child_process');
  const { readFile, writeFile } = await import('node:fs/promises');
  const { serveStatic } = await import('../src/project/export.ts');
  const { cmdExport } = await import('../src/cli/ages.ts');
  const { dir } = await game();
  const cfgPath = join(dir, 'ages.project.json');
  const measure = async (smooth: boolean) => {
    const cfg = JSON.parse(await readFile(cfgPath, 'utf8'));
    cfg.fps = 30;
    cfg.view.smooth = smooth;
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2));
    await cmdExport(dir, { out: join(dir, 'dist', 'web') });
    const port = await freePort();
    const server = await serveStatic(join(dir, 'dist', 'web'), port);
    const profile = await mkdtemp(join(tmpdir(), 'ages-interp-chrome-'));
    const b = spawn(findChrome()!, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-background-timer-throttling', '--no-sandbox', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    b.stderr!.on('data', (d) => { err += d; });
    try {
      const ws = await waitFor<string>('chrome', 20_000, async () => /DevTools listening on (ws:\/\/\S+)/.exec(err)?.[1]);
      const cdp = await Cdp.open(ws);
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` }, sessionId);
      const ev = async (expression: string) => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value;
      await waitFor('始まる', 20_000, async () => ((await ev('window.agesPlayer?.frame > 30')) ? true : undefined));
      // 書き換えごとに、計算のフレームと、画面の絵（縮めた写し）を控える。同じフレームのまま絵が変わった回数を数える
      const moved = await ev(`new Promise((ok) => {
        const c = document.querySelector('canvas');
        const tiny = document.createElement('canvas'); tiny.width = 64; tiny.height = 64;
        const g = tiny.getContext('2d', { willReadFrequently: true });
        let last = null, n = 0, k = 0;
        const tick = () => {
          g.drawImage(c, 0, 0, 64, 64);
          const px = g.getImageData(0, 0, 64, 64).data.join(',');
          const f = window.agesPlayer.frame;
          if (last && last.f === f && last.px !== px) n++;
          last = { f, px };
          if (++k < 120) requestAnimationFrame(tick); else ok(n);
        };
        requestAnimationFrame(tick);
      })`);
      await cdp.send('Browser.close').catch(() => {});
      cdp.close();
      return moved as number;
    } finally { kill(b); server.close(); }
  };
  const on = await measure(true);
  const off = await measure(false);
  assert.ok(on > 10, `補間あり: 計算の間も動く（${on}回）`);
  assert.equal(off, 0, `補間なし: 計算の間は同じ絵（${off}回）`);
});
