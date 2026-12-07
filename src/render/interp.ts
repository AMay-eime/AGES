// 描くときの補間（issue #172）。計算は fps で固定のまま（同じ入力なら同じ結果）、画面の書き換えが計算より多いときは、
// 前の計算と今の計算の間の位置・向き・大きさで描く（120Hz・144Hz の画面でもなめらかに見える）。
// 瞬間移動（出たばかりの物・ワープ・巻き戻す背景）は、動きから自動で見分けて補間しない（制作側は何も書かなくてよい）:
// - 前の計算になかった物（出たばかり）・シーンが変わった
// - 1回の移動が画面の短い辺の 1/3 を超える
// - 1回の移動が、その物の前の1回の移動の 4 倍を超え、かつ 16 を超える（止まっていた物が急に遠くへ・巻き戻し）
// 値は Transform（親から見た値）で補間するので、親について動く子はそのまま親と一緒に動く。描いたら元に戻す
import type { World } from '../core/world.ts';


/** 1回の移動が前の何倍を超えたら瞬間移動とみるか・そのときの最小の距離 */
const JUMP_RATIO = 4;
const JUMP_MIN = 16;


export class Interp {
  /** 前の計算の後（いまの計算の前）の値と、その1回前からの移動の大きさ */
  private prev = new Map<string, { x: number; y: number; rot: number; sx: number; sy: number; move: number }>();
  private world: World | null = null;
  private gen: unknown = undefined;
  /** 描くときに書き換えた物と、元の値（使い回す） */
  private touched: { t: Record<string, unknown>; x: unknown; y: unknown; rot: unknown; sx: unknown; sy: unknown }[] = [];
  private nTouched = 0;
  private restore = () => {
    for (let i = 0; i < this.nTouched; i++) {
      const k = this.touched[i], t = k.t;
      t.x = k.x; t.y = k.y;
      if (k.rot === undefined) delete t.rot; else t.rot = k.rot;
      if (k.sx === undefined) delete t.sx; else t.sx = k.sx;
      if (k.sy === undefined) delete t.sy; else t.sy = k.sy;
      k.t = EMPTY;
    }
    this.nTouched = 0;
  };

  /** 計算を1回進める直前に呼ぶ（gen が変わったら、前の値を捨てる。シーンの切り替えなど） */
  before(world: World, gen: unknown): void {
    if (world !== this.world || gen !== this.gen) { this.prev.clear(); this.world = world; this.gen = gen; }
    const next = new Map<string, { x: number; y: number; rot: number; sx: number; sy: number; move: number }>();
    for (const e of world.entities.values()) {
      const t = e.c.Transform as Record<string, number | undefined> | undefined;
      if (!t || !world.isAlive(e.id)) continue;
      const x = t.x ?? 0, y = t.y ?? 0, p = this.prev.get(e.id);
      next.set(e.id, { x, y, rot: t.rot ?? 0, sx: t.sx ?? 1, sy: t.sy ?? 1, move: p ? Math.hypot(x - p.x, y - p.y) : 0 });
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
    this.restore();
    // 計算の途中でシーンが変わった（gen が違う）ときは、前の値は別のシーンのもの
    if (world !== this.world || gen !== this.gen || !this.prev.size || alpha >= 1) return NOOP;
    const a = alpha > 0 ? alpha : 0, far = shortSide / 3;
    for (const [id, p] of this.prev) {
      const e = world.entities.get(id);
      const t = e?.c.Transform as Record<string, unknown> | undefined;
      if (!t) continue;
      const cx = Number(t.x ?? 0), cy = Number(t.y ?? 0);
      const crot = t.rot === undefined ? 0 : Number(t.rot), csx = t.sx === undefined ? 1 : Number(t.sx), csy = t.sy === undefined ? 1 : Number(t.sy);
      if (cx === p.x && cy === p.y && crot === p.rot && csx === p.sx && csy === p.sy) continue; // 動いていない
      const dx = cx - p.x, dy = cy - p.y, move = Math.hypot(dx, dy);
      if (move > far || (move > JUMP_MIN && move > p.move * JUMP_RATIO)) continue; // 瞬間移動
      if (!world.isAlive(id)) continue;
      let dr = crot - p.rot;
      dr = ((dr + 540) % 360) - 180; // 359° → 1° は近いほうを回る
      let k = this.touched[this.nTouched];
      if (!k) { k = { t, x: 0, y: 0, rot: 0, sx: 0, sy: 0 }; this.touched.push(k); }
      this.nTouched++;
      k.t = t; k.x = t.x; k.y = t.y; k.rot = t.rot; k.sx = t.sx; k.sy = t.sy;
      t.x = p.x + dx * a;
      t.y = p.y + dy * a;
      if (crot !== p.rot && Math.abs(dr) <= 90) t.rot = p.rot + dr * a;
      if (csx !== p.sx) t.sx = p.sx + (csx - p.sx) * a;
      if (csy !== p.sy) t.sy = p.sy + (csy - p.sy) * a;
    }
    return this.restore;
  }
}

const NOOP = () => {};
const EMPTY: Record<string, unknown> = {};
