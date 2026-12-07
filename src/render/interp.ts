// 描くときの補間（issue #172）。計算は fps で固定のまま（同じ入力なら同じ結果）、画面の書き換えが計算より多いときは、
// 前の計算と今の計算の間の位置・向き・大きさで描く（120Hz・144Hz の画面でもなめらかに見える）。
// 瞬間移動（出たばかりの物・ワープ・巻き戻す背景）は、動きから自動で見分けて補間しない（制作側は何も書かなくてよい）:
// - 前の計算になかった物（出たばかり）・シーンが変わった
// - 1回の移動が画面の短い辺の 1/3 を超える
// - 1回の移動が、その物の前の1回の移動の 4 倍を超え、かつ 16 を超える（止まっていた物が急に遠くへ・巻き戻し）
// 値は Transform（親から見た値）で補間するので、親について動く子はそのまま親と一緒に動く。描いたら元に戻す
import type { World } from '../core/world.ts';

interface Snap { x: number; y: number; rot: number; sx: number; sy: number }
const KEYS = ['x', 'y', 'rot', 'sx', 'sy'] as const;

/** 1回の移動が前の何倍を超えたら瞬間移動とみるか・そのときの最小の距離 */
const JUMP_RATIO = 4;
const JUMP_MIN = 16;

const snapOf = (t: Record<string, unknown>): Snap => ({ x: Number(t.x ?? 0), y: Number(t.y ?? 0), rot: Number(t.rot ?? 0), sx: Number(t.sx ?? 1), sy: Number(t.sy ?? 1) });

export class Interp {
  /** 前の計算の後（いまの計算の前）の値と、その1回前からの移動の大きさ */
  private prev = new Map<string, { s: Snap; move: number }>();
  private world: World | null = null;
  private gen: unknown = undefined;

  /** 計算を1回進める直前に呼ぶ（gen が変わったら、前の値を捨てる。シーンの切り替えなど） */
  before(world: World, gen: unknown): void {
    if (world !== this.world || gen !== this.gen) { this.prev.clear(); this.world = world; this.gen = gen; }
    const next = new Map<string, { s: Snap; move: number }>();
    for (const e of world.entities.values()) {
      const t = e.c.Transform as Record<string, unknown> | undefined;
      if (!t || !world.isAlive(e.id)) continue;
      const s = snapOf(t), p = this.prev.get(e.id);
      next.set(e.id, { s, move: p ? Math.hypot(s.x - p.s.x, s.y - p.s.y) : 0 });
    }
    this.prev = next;
  }

  /** 前の値を捨てる（止めた・巻き戻した・読み直した） */
  reset(): void {
    this.prev.clear();
    this.world = null;
  }

  /**
   * 前の計算と今の計算の間（alpha: 0=前 … 1=今）の値を Transform に書く。描いたら、返す関数で元に戻す。
   * shortSide は画面（設計）の短い辺、gen は before と同じもの（いまの値）
   */
  apply(world: World, alpha: number, shortSide: number, gen: unknown): () => void {
    // 計算の途中でシーンが変わった（gen が違う）ときは、前の値は別のシーンのもの
    if (world !== this.world || gen !== this.gen || !this.prev.size || alpha >= 1) return () => {};
    const a = Math.max(0, alpha), far = shortSide / 3;
    const keep: [Record<string, unknown>, Snap, Record<string, boolean>][] = [];
    for (const [id, p] of this.prev) {
      const e = world.entities.get(id);
      const t = e?.c.Transform as Record<string, unknown> | undefined;
      if (!t || !world.isAlive(id)) continue;
      const cur = snapOf(t);
      const move = Math.hypot(cur.x - p.s.x, cur.y - p.s.y);
      if (move > far || (move > JUMP_MIN && move > p.move * JUMP_RATIO)) continue; // 瞬間移動
      let rot = cur.rot - p.s.rot;
      rot = ((rot + 540) % 360) - 180; // 359° → 1° は近いほうを回る
      const mid: Snap = {
        x: p.s.x + (cur.x - p.s.x) * a,
        y: p.s.y + (cur.y - p.s.y) * a,
        rot: Math.abs(rot) > 90 ? cur.rot : p.s.rot + rot * a,
        sx: p.s.sx + (cur.sx - p.s.sx) * a,
        sy: p.s.sy + (cur.sy - p.s.sy) * a,
      };
      if (KEYS.every((k) => mid[k] === cur[k])) continue;
      const had = Object.fromEntries(KEYS.map((k) => [k, k in t]));
      keep.push([t, cur, had]);
      for (const k of KEYS) if (had[k] || mid[k] !== cur[k]) t[k] = mid[k];
    }
    return () => {
      for (const [t, cur, had] of keep) for (const k of KEYS) { if (had[k]) t[k] = cur[k]; else delete t[k]; }
    };
  }
}
