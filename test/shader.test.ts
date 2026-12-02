// 段階2-10: シェーダー（画像ごとの効果・画面全体の後処理）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Project } from '../src/project/project.ts';
import { STD_SHADERS, codeHash, parseShader, wrapShader } from '../src/core/shader.ts';
import { writeShaderResult } from '../src/project/shader-status.ts';
import { cmdCheck, cmdMap, cmdRun, cmdSchema } from '../src/cli/ages.ts';
import { findChrome } from '../src/cli/shot.ts';

process.env.AGES_HOME ??= await mkdtemp(join(tmpdir(), 'ages-home-'));
const ai = { who: 'ai', kind: 'ai' as const, win: 'cli' };

async function fresh(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ages-'));
  await cp(new URL('../examples/shooter', import.meta.url), dir, { recursive: true });
  await rm(join(dir, '.ages'), { recursive: true, force: true });
  return dir;
}

const WAVE = `// 横に揺らす
// 水の中のように
uniform float amp; // 0..0.1 =0.02 揺れの大きさ
uniform int steps; // 1..16 =4 段数
uniform bool on; // =true 揺らすか
uniform vec2 dir; // =1,0 向き
uniform vec3 tint; // =#FF8000 色
uniform sampler2D noise; // =assets/kenney-pixel-shmup/tiles.png ムラ
vec4 effect(vec4 c, vec2 uv) {
  return pick(uv + dir * sin(uv.y * 40.0 + u_time) * amp) * vec4(tint, 1.0);
}
`;

test('シェーダーのファイル: 先頭のコメントが説明、uniform の行の終わりのコメントが 範囲・既定値・説明', () => {
  const d = parseShader('assets/wave.frag', WAVE);
  assert.deepEqual(d.errors, []);
  assert.equal(d.desc, '横に揺らす 水の中のように');
  assert.deepEqual(d.uniforms.amp, { type: 'number', default: 0.02, min: 0, max: 0.1, step: 0.001, desc: '揺れの大きさ' });
  assert.deepEqual(d.uniforms.steps, { type: 'int', default: 4, min: 1, max: 16, desc: '段数' });
  assert.deepEqual(d.uniforms.on, { type: 'bool', default: true, desc: '揺らすか' });
  assert.deepEqual(d.uniforms.dir, { type: 'vec2', default: [1, 0], desc: '向き' });
  assert.deepEqual(d.uniforms.tint, { type: 'color', default: '#ff8000', desc: '色' });
  assert.deepEqual(d.uniforms.noise, { type: 'asset', kind: 'image', default: 'assets/kenney-pixel-shmup/tiles.png', desc: 'ムラ' });
  assert.deepEqual(Object.keys(d.glsl), ['amp', 'steps', 'on', 'dir', 'tint', 'noise']);
  // エラーの行番号がファイルの行と合うように
  assert.match(wrapShader(d), /#line 1\n\/\/ 横に揺らす/);
  // 標準のシェーダーはどれも読める
  for (const s of STD_SHADERS.values()) assert.deepEqual(s.errors, [], s.path);
});

test('シェーダーのファイル: 書き方の間違いは、行と直し方つきで知らせる', () => {
  const bad = parseShader('a.frag', `uniform float a, b;
uniform mat4 m;
uniform float u_time2;
uniform float x; // 0..1 =5
uniform vec3 col; // =red
void main() {}
`);
  assert.match(bad.errors[0], /a\.frag:1: uniform は1行に1つ/);
  assert.match(bad.errors[1], /a\.frag:2: uniform の型 mat4 は使えません/);
  assert.match(bad.errors[2], /a\.frag:3: u_time2 は AGES が使う名前/);
  assert.match(bad.errors[3], /a\.frag:4: 既定値 5 が範囲 0\.\.1 の外/);
  assert.match(bad.errors[4], /a\.frag:5: vec3 は色として扱います/);
  assert.ok(bad.errors.some((e) => /vec4 effect\(vec4 c, vec2 uv\) がありません/.test(e)));
  assert.ok(bad.errors.some((e) => /main は書きません/.test(e)));
});

test('Effect: 選んだシェーダーの値を params.名前 で指し、範囲・名前を検証する。省いた値は既定値', async () => {
  const p = await Project.load(await fresh());
  const g = p.newGame();
  const e = g.world.spawn('enemy');
  assert.deepEqual(e.c.Effect.params, { amount: 0, color: '#ffffff' }, 'std:flash の既定値で埋まる');
  await p.apply([{ op: 'set', path: '@enemy.Effect.params.amount', value: 0.5 }], ai);
  assert.deepEqual(p.docs.prefabs.get('enemy')!.components.Effect.params, { amount: 0.5 });
  await assert.rejects(p.apply([{ op: 'set', path: '@enemy.Effect.params.amount', value: 2 }], ai), /最大値 1/);
  await assert.rejects(p.apply([{ op: 'set', path: '@enemy.Effect.params.amout', value: 1 }], ai), /amout という項目はありません.*もしかして: amount/s);
  await assert.rejects(p.apply([{ op: 'set', path: '@enemy.Effect.params', value: { amount: 1, glow: 1 } }], ai), /glow という項目はありません/);
  // シェーダーを選ぶ前は指せない。ないシェーダーは候補つき
  await assert.rejects(p.apply([{ op: 'addComponent', target: '@bullet', component: 'Effect' }, { op: 'set', path: '@bullet.Effect.params.amount', value: 1 }], ai), /先に shader でシェーダーを選んでください/);
  await assert.rejects(p.apply([{ op: 'set', path: '@enemy.Effect.shader', value: 'std:flsh' }], ai), /std:flsh がありません.*もしかして: std:flash/s);
  // シェーダーを変えると、新しいシェーダーにない値は外れる（意味を保つ直し）
  await p.apply([{ op: 'set', path: '@enemy.Effect.shader', value: 'std:dissolve' }], ai);
  assert.deepEqual(p.docs.prefabs.get('enemy')!.components.Effect.params, { amount: 0.5 }, '同じ名前の値は残る');
  const r = await p.apply([{ op: 'set', path: '@enemy.Effect.shader', value: 'std:outline' }], ai);
  assert.deepEqual(p.docs.prefabs.get('enemy')!.components.Effect.params, {});
  assert.deepEqual(r.changes.find((c) => c.path === '@enemy.Effect.params'), { path: '@enemy.Effect.params', from: { amount: 0.5 }, to: {} });
  assert.deepEqual(p.validate(), []);
  // 後処理をかけるカメラは Camera の付いた物
  await p.apply([{ op: 'set', path: 'main#vignette.PostEffect.camera', value: 'camera' }], ai);
  await assert.rejects(p.apply([{ op: 'set', path: 'main#vignette.PostEffect.camera', value: 'hud' }], ai), /hud に Camera が付いていません（カメラ: camera）/);
});

test('プロジェクトのシェーダー: assets の .frag を読み、地図・ages schema に値が1行で出る。間違いは検証で分かる', async () => {
  const dir = await fresh();
  await mkdir(join(dir, 'assets/shaders'), { recursive: true });
  await writeFile(join(dir, 'assets/shaders/wave.frag'), WAVE);
  const p = await Project.load(dir);
  await p.apply([{ op: 'set', path: '@enemy.Effect.shader', value: 'assets/shaders/wave.frag' }, { op: 'set', path: '@enemy.Effect.params.amp', value: 0.05 }], ai);
  assert.equal(p.newGame().world.spawn('enemy').c.Effect.params.steps, 4);
  const map = await cmdMap(dir);
  assert.match(map, /assets\/shaders\/wave\.frag 横に揺らす 水の中のように \| amp:num 0\.\.0\.1=0\.02 steps:int 1\.\.16=4/);
  // 標準のシェーダーは、使っているものだけ（敵は wave に変えたので std:flash は出ない）
  assert.match(map, /^標準: std:vignette\(amount,size,color\)$/m);
  assert.match(await cmdSchema(dir, ['std:flash']), /--- std:flash の中身/);
  // 画像の値（sampler2D）は、ないファイルを知らせる
  await writeFile(join(dir, 'assets/shaders/wave.frag'), WAVE.replace('=assets/kenney-pixel-shmup/tiles.png', '=assets/none.png'));
  const p2 = await Project.load(dir);
  assert.ok(p2.validate().some((e) => /wave\.frag: noise の既定値のファイル assets\/none\.png がありません/.test(e)), p2.validate().join('\n'));
  await assert.rejects(p2.apply([{ op: 'set', path: '@enemy.Effect.params.noise', value: 'assets/nai.png' }], ai), /params\.noise: ファイル assets\/nai\.png がありません/);
  await writeFile(join(dir, 'assets/shaders/broken.frag'), 'uniform float a;\n');
  assert.ok((await Project.load(dir)).validate().some((e) => /broken\.frag: 関数 vec4 effect/.test(e)));
});

test('トゥイーン: シェーダーの値も "Effect.params.名前" で動かせる', async () => {
  const p = await Project.load(await fresh());
  const g = p.newGame();
  const e = g.world.spawn('enemy');
  g.ctx.tween(e.id, { 'Effect.params.amount': 0, 'Effect.params.color': '#000000' }, { time: 0.05, ease: 'linear', from: { 'Effect.params.amount': 1 } });
  g.step();
  assert.equal(Number(g.world.get(e.id)!.c.Effect.params.amount.toFixed(3)), 0.667);
  for (let i = 0; i < 2; i++) g.step();
  assert.deepEqual(g.world.get(e.id)!.c.Effect.params, { amount: 0, color: '#000000' });
  assert.throws(() => g.ctx.tween(e.id, { 'Effect.params.amout': 1 }), /amout はありません.*もしかして: amount/s);
  assert.throws(() => g.ctx.tween(e.id, { 'Effect.params': 1 }), /'Effect\.params\.名前' で書きます/);
  // サンプル: 弾が当たると白く光る（表 $tweens の hitFlash）
  const out = await cmdRun(p.dir, { frames: '400', keys: '0-400:KeyZ;100-300:ArrowLeft' });
  assert.doesNotMatch(out, /error/);
});

test('ages check: エディタでコンパイルした結果を、今の中身と同じときだけ出す。まだなら確かめていないと書く', async () => {
  const dir = await fresh();
  await mkdir(join(dir, 'assets/shaders'), { recursive: true });
  await writeFile(join(dir, 'assets/shaders/wave.frag'), WAVE);
  // まだ確かめていなければ、headless の Chrome でその場でコンパイルする（Chrome がなければ、確かめていないと書く。issue #148）
  assert.match(await cmdCheck(dir), findChrome() ? /^ok/ : /シェーダー assets\/shaders\/wave\.frag はまだコンパイルを確かめていません/);
  await writeShaderResult(dir, 'assets/shaders/wave.frag', codeHash(WAVE), "assets/shaders/wave.frag:10: 'pick' : no matching overloaded function found");
  const out = await cmdCheck(dir);
  assert.match(out, /error: assets\/shaders\/wave\.frag:10: 'pick'.*（コンパイルしたときのエラー）/);
  // 中身が変わったら、前の結果は使わない
  await writeFile(join(dir, 'assets/shaders/wave.frag'), WAVE + '\n');
  assert.doesNotMatch(await cmdCheck(dir), /error:/);
  await writeShaderResult(dir, 'assets/shaders/wave.frag', codeHash(WAVE + '\n'), null);
  assert.match(await cmdCheck(dir), /^ok/);
});

test('ages check: エディタを開いていなくても、headless の Chrome でコンパイルして元のファイルの行で出す。uniform のコメントの書き間違いも（issue #148）', { skip: !findChrome() && 'Chrome がない' }, async () => {
  const dir = await fresh();
  await mkdir(join(dir, 'assets/shaders'), { recursive: true });
  await writeFile(join(dir, 'assets/shaders/bad.frag'), `// 壊れたシェーダー
uniform float amount; // 0..1 =0 強さ
vec4 effect(vec4 c, vec2 uv) {
  return c * nope;
}
`);
  assert.match(await cmdCheck(dir), /error: assets\/shaders\/bad\.frag:4: .*nope.*（コンパイルしたときのエラー）/);
  await writeFile(join(dir, 'assets/shaders/bad.frag'), `// 範囲の書き間違い
uniform float width; // 0-40 =0 縁の太さ
vec4 effect(vec4 c, vec2 uv) { return c; }
`);
  assert.match(await cmdCheck(dir), /assets\/shaders\/bad\.frag:2: コメント「0-40 =0 縁の太さ」の範囲・既定値が読めません/);
});

const WINS = `// 窓をいくつも描く
uniform vec4 wins[4]; // 0..1 窓（左, 上, 右, 下）
uniform float level[3]; // 0..1 =0.5,1 明るさ
uniform vec2 pts[2]; // =1,2;3,4 点
uniform vec4 box; // [data] =0,0,0,0 青い四角
vec4 effect(vec4 c, vec2 uv) {
  vec2 f = frameUV(uv);
  for (int i = 0; i < 4; i++) {
    vec4 w = wins[i];
    if (w.z > w.x && f.x >= w.x && f.x <= w.z && f.y >= w.y && f.y <= w.w) return vec4(level[1], 0.0, 0.0, 1.0);
  }
  if (f.x >= box.x && f.x <= box.z && f.y >= box.y && f.y <= box.w) return vec4(0.0, 0.0, 1.0, 1.0);
  return vec4(0.0, 0.0, 0.0, 1.0);
}
`;

test('シェーダーの配列と、色でない vec4（[data]）: 読み方・既定値・検証（#166）', async () => {
  const d = parseShader('assets/shaders/wins.frag', WINS);
  assert.deepEqual(d.errors, []);
  assert.equal(d.glsl.wins, 'vec4[4]');
  assert.equal(d.glsl.box, 'vec4data');
  assert.deepEqual(d.uniforms.level.default, [0.5, 1]);
  assert.deepEqual(d.uniforms.pts.default, [[1, 2], [3, 4]]);
  assert.deepEqual(d.uniforms.box.default, [0, 0, 0, 0]);
  const bad = (line: string) => parseShader('x.frag', `${line}\nvec4 effect(vec4 c, vec2 uv) { return c; }\n`).errors.join('\n');
  assert.match(bad('uniform float a[2]; // =1,2,3'), /既定値が 3 個あり、配列の長さ 2 を超えています/);
  assert.match(bad('uniform vec2 a[2]; // =1,2;3'), /vec2\[2\] の既定値は =0,0;…/);
  assert.match(bad('uniform int a[2];'), /配列にできる型は float・vec2・vec4 です/);
  assert.match(bad('uniform float a[N];'), /配列の長さは 1〜256 の数字で書きます/);
  assert.match(bad('uniform vec4 b; // [data] =1,2'), /\[data\] の vec4 の既定値は =1,2,3,4/);
  assert.equal(parseShader('x.frag', 'uniform vec4 c; // =#ff0000 色\nvec4 effect(vec4 c, vec2 uv) { return c; }').uniforms.c.type, 'color', '色の vec4 は今のまま');
  // 値の検証: 長さ・型
  const dir = await fresh();
  await mkdir(join(dir, 'assets/shaders'), { recursive: true });
  await writeFile(join(dir, 'assets/shaders/wins.frag'), WINS);
  const p = await Project.load(dir);
  await p.apply([{ op: 'set', path: 'main#vignette.PostEffect.shader', value: 'assets/shaders/wins.frag' }], ai);
  await p.apply([{ op: 'set', path: 'main#vignette.PostEffect.params.wins', value: [[0, 0, 0.5, 0.5]] }], ai);
  await assert.rejects(p.apply([{ op: 'set', path: 'main#vignette.PostEffect.params.wins', value: [[0, 0, 1, 1], [0, 0, 1, 1], [0, 0, 1, 1], [0, 0, 1, 1], [0, 0, 1, 1]] }], ai), /4 個まで/);
  await assert.rejects(p.apply([{ op: 'set', path: 'main#vignette.PostEffect.params.box', value: [1, 2] }], ai), /4 個以上/);
  await assert.rejects(p.apply([{ op: 'set', path: 'main#vignette.PostEffect.params.wins[0][1]', value: 'x' }], ai), /数/);
  assert.match(await cmdSchema(dir, ["assets/shaders/wins.frag"]), /wins list<list<num 0..1>\(4..4個\)>\(0..4個\)=\[\] — 窓/);
});

test('シェーダーの配列: 渡した分だけ効き、残りは 0。コードから毎フレーム変えると、そのフレームの絵になる（#166）', { skip: !findChrome() && 'Chrome がない' }, async () => {
  const dir = await fresh();
  await mkdir(join(dir, 'assets/shaders'), { recursive: true });
  await writeFile(join(dir, 'assets/shaders/wins.frag'), WINS);
  // 毎フレーム、窓の右端を変えるシステム（偶数フレームは 0.75、奇数は 0.25）
  await writeFile(join(dir, 'game', 'wins.ts'), `import { defineSystem } from 'ages';
export const wins = defineSystem({
  name: 'wins', desc: '窓を動かす', reads: ['PostEffect'],
  update({ world, frame }) {
    for (const e of world.query('PostEffect')) e.c.PostEffect.params.wins = [[0, 0, frame % 2 ? 0.25 : 0.75, 0.5]];
  },
});
`);
  const idx = join(dir, 'game', 'index.ts');
  await writeFile(idx, (await readFile(idx, 'utf8')).replace("import * as T from './tables.ts';", "import * as T from './tables.ts';\nimport { wins } from './wins.ts';").replace('S.resultScreen]', 'S.resultScreen, wins]'));
  const p = await Project.load(dir);
  await p.apply([{ op: 'set', path: 'main#vignette.PostEffect.shader', value: 'assets/shaders/wins.frag' }, { op: 'set', path: 'main#vignette.PostEffect.params.box', value: [0.5, 0.5, 1, 1] }], ai);
  const out = await cmdRun(dir, { frames: '41', shot: '40,41', 'shot-scale': '0.5' });
  assert.doesNotMatch(out, /⚠/, out);
  const { decodePng } = await import('../src/project/png.ts');
  // そのフレームの値（Node で同じだけ進めた）
  const g = p.newGame();
  const at = (n: number) => { while (g.frame < n) g.step(); return (g.world.query('PostEffect')[0].c.PostEffect.params.wins as number[][])[0][2]; };
  for (const f of [40, 41]) {
    const right = at(f);
    const png = decodePng(await readFile(join(dir, `.ages/shots/main-f${f}.png`)));
    const px = (fx: number, fy: number) => { const i = (Math.floor(fy * png.h) * png.w + Math.floor(fx * png.w)) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]]; };
    assert.deepEqual(px(0.1, 0.1), [255, 0, 0], `f${f}: 窓の中は赤（level[1]=1）`);
    assert.deepEqual(px(0.5, 0.1), right > 0.5 ? [255, 0, 0] : [0, 0, 0], `f${f}: 窓の右端 ${right}（そのフレームの値）`);
    assert.deepEqual(px(0.9, 0.1), [0, 0, 0], `f${f}: 渡していない窓（0）は描かない`);
    assert.deepEqual(px(0.75, 0.75), [0, 0, 255], `f${f}: [data] の vec4`);
  }
});

test('後処理の std:bloom（光のにじみ）・std:motionblur（動きのぶれ）: 描く側で前の準備をする。撮る絵は撮る場所によらない', { skip: !findChrome() && 'Chrome がない' }, async () => {
  const { decodePng } = await import('../src/project/png.ts');
  const dir = await fresh();
  const KEYS = '0-60:@fire;0-60:@move_x=-1';
  const shot = async (sub: string, frames: string) => {
    const out = await cmdRun(dir, { frames: '60', keys: KEYS, shot: frames, 'shot-dir': join(dir, sub) });
    assert.doesNotMatch(out, /⚠/, out);
    return decodePng(await readFile(join(dir, sub, 'main-f60.png')));
  };
  const lum = (png: { w: number; data: ArrayLike<number> }, x0 = 0, y0 = 0, x1 = png.w, y1 = (png.data.length / 4) / png.w) => {
    let s = 0, n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * png.w + x) * 4; s += png.data[i] + png.data[i + 1] + png.data[i + 2]; n++; }
    return s / n;
  };
  const p = await Project.load(dir);
  await p.apply([{ op: 'set', path: 'main#vignette.PostEffect.enabled', value: false }], ai);
  const plain = await shot('plain', '60');
  // にじみ: 明るい物のまわりが明るくなる
  await p.apply([{ op: 'set', path: 'main#vignette.PostEffect.enabled', value: true }, { op: 'set', path: 'main#vignette.PostEffect.shader', value: 'std:bloom' }, { op: 'set', path: 'main#vignette.PostEffect.params.threshold', value: 0.4 }, { op: 'set', path: 'main#vignette.PostEffect.params.intensity', value: 2 }], ai);
  const bloom = await shot('bloom', '60');
  assert.ok(lum(bloom) > lum(plain) * 1.05, `にじんで明るくなる ${lum(plain)} → ${lum(bloom)}`);
  // ぶれ: 左へ動いた自機の右に尾が残る。撮る場所（前に撮ったか）によらず同じ絵
  await p.apply([{ op: 'set', path: 'main#vignette.PostEffect.shader', value: 'std:motionblur' }, { op: 'set', path: 'main#vignette.PostEffect.params.amount', value: 0.8 }], ai);
  const blur = await shot('blur', '60');
  const blur2 = await shot('blur2', '30,60');
  let most = 0;
  for (let i = 0; i < blur.data.length; i++) if (i % 4 !== 3) most = Math.max(most, Math.abs(blur.data[i] - blur2.data[i]));
  assert.ok(most <= 3, `前に撮ったかで変わらない（差 ${most}）`);
  const band = (png: typeof plain) => lum(png, 30, 540, 160, 580);
  assert.ok(band(blur) > band(plain) + 5, `自機の通った所に尾が残る ${band(plain)} → ${band(blur)}`);
});
