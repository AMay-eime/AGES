// 後処理の前の準備（描く側だけで使う）。std:bloom は明るい所をぼかした絵を、std:motionblur は前のフレームの絵を作り、
// 後処理のシェーダーに u_extra として渡す。シェーダーの宣言・値・ロック・トゥイーンは、ふつうの後処理と同じ
const VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }
`;
const HEAD = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_src;
uniform vec2 u_texel;
out vec4 o_color;
`;
/** 明るい所だけを取り出して、半分の大きさにする（2x2 の平均） */
const BRIGHT = HEAD + `uniform float u_threshold;
uniform float u_soft;
void main() {
  vec2 o = u_texel * 0.5;
  vec3 c = (texture(u_src, v_uv + vec2(-o.x, -o.y)).rgb + texture(u_src, v_uv + vec2(o.x, -o.y)).rgb
          + texture(u_src, v_uv + vec2(-o.x, o.y)).rgb + texture(u_src, v_uv + vec2(o.x, o.y)).rgb) * 0.25;
  float b = max(c.r, max(c.g, c.b));
  float k = smoothstep(u_threshold - u_soft * 0.5, u_threshold + u_soft * 0.5 + 0.0001, b);
  o_color = vec4(c * k, 1.0);
}
`;
/** 半分にする（なめらかに読むので、4か所で 16 の平均） */
const DOWN = HEAD + `void main() {
  vec2 o = u_texel;
  o_color = vec4((texture(u_src, v_uv + vec2(-o.x, -o.y)).rgb + texture(u_src, v_uv + vec2(o.x, -o.y)).rgb
          + texture(u_src, v_uv + vec2(-o.x, o.y)).rgb + texture(u_src, v_uv + vec2(o.x, o.y)).rgb) * 0.25, 1.0);
}
`;
/** 一方向にぼかす（9か所のガウス） */
const BLUR = HEAD + `uniform vec2 u_dir;
void main() {
  float w[5] = float[](0.227027, 0.1945946, 0.1216216, 0.054054, 0.016216);
  vec3 c = texture(u_src, v_uv).rgb * w[0];
  for (int i = 1; i < 5; i++) {
    vec2 d = u_dir * u_texel * float(i);
    c += (texture(u_src, v_uv + d).rgb + texture(u_src, v_uv - d).rgb) * w[i];
  }
  o_color = vec4(c, 1.0);
}
`;

interface Target { w: number; h: number; tex: WebGLTexture; fb: WebGLFramebuffer }
interface Pass { prog: WebGLProgram; loc: Map<string, WebGLUniformLocation | null> }

/** 前のフレームの絵（std:motionblur の物ごと） */
interface History { w: number; h: number; t: [Target, Target]; cur: 0 | 1; frame?: number; prevOk: boolean; curOk: boolean; used: number }

export class PrePass {
  private passes = new Map<string, Pass>();
  private vao: WebGLVertexArrayObject | null = null;
  private targets = new Map<string, Target>();
  private hist = new Map<string, History>();
  private drawNo = 0;

  private gl: WebGL2RenderingContext;
  constructor(gl: WebGL2RenderingContext) { this.gl = gl; }

  private pass(name: string, fs: string): Pass {
    let p = this.passes.get(name);
    if (p) return p;
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`後処理の準備（${name}）: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(prog, 0, 'a_pos');
    gl.linkProgram(prog);
    p = { prog, loc: new Map() };
    this.passes.set(name, p);
    return p;
  }

  private target(key: string, w: number, h: number): Target {
    let t = this.targets.get(key);
    if (t && t.w === w && t.h === h) return t;
    if (t) { this.gl.deleteTexture(t.tex); this.gl.deleteFramebuffer(t.fb); }
    t = this.make(w, h);
    this.targets.set(key, t);
    return t;
  }

  private make(w: number, h: number): Target {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { w, h, tex, fb };
  }

  /** 1回なぞる（src を読んで to に描く） */
  private run(p: Pass, src: WebGLTexture, srcW: number, srcH: number, to: Target, set?: (u: (n: string) => WebGLUniformLocation | null) => void): void {
    const gl = this.gl;
    if (!this.vao) {
      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    }
    const u = (n: string) => { if (!p.loc.has(n)) p.loc.set(n, gl.getUniformLocation(p.prog, n)); return p.loc.get(n)!; };
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb);
    gl.viewport(0, 0, to.w, to.h);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(p.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.uniform1i(u('u_src'), 0);
    gl.uniform2f(u('u_texel'), 1 / srcW, 1 / srcH);
    set?.(u);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** 明るい所をぼかした絵（1/4 の大きさ）。呼んだ側は、描く先・視点・頂点の設定を戻す */
  bloom(src: WebGLTexture, W: number, H: number, params: Record<string, unknown>): WebGLTexture {
    const num = (k: string, d: number) => (typeof params[k] === 'number' ? (params[k] as number) : d);
    const w2 = Math.max(1, W >> 1), h2 = Math.max(1, H >> 1), w4 = Math.max(1, W >> 2), h4 = Math.max(1, H >> 2);
    const half = this.target('half', w2, h2), a = this.target('qa', w4, h4), b = this.target('qb', w4, h4);
    this.run(this.pass('bright', BRIGHT), src, W, H, half, (u) => {
      this.gl.uniform1f(u('u_threshold'), num('threshold', 0.7));
      this.gl.uniform1f(u('u_soft'), num('soft', 0.2));
    });
    this.run(this.pass('down', DOWN), half.tex, w2, h2, a);
    const r = Math.max(0.5, num('radius', 1));
    const blur = this.pass('blur', BLUR);
    // 2回ずつぼかす（広さは間隔で変える）
    for (const s of [r, r * 2]) {
      this.run(blur, a.tex, w4, h4, b, (u) => this.gl.uniform2f(u('u_dir'), s, 0));
      this.run(blur, b.tex, w4, h4, a, (u) => this.gl.uniform2f(u('u_dir'), 0, s));
    }
    return a.tex;
  }

  /**
   * 前のフレームの絵（std:motionblur）。frame はゲームのフレーム（同じフレームを描き直しても重ねない。飛んだら残像を消す）。
   * 省くと描くたびに1フレーム進んだとする。返す prev が null なら、まだ前の絵がない
   */
  historyBegin(key: string, W: number, H: number, frame: number | undefined, reset = false): { prev: WebGLTexture | null; out: Target } {
    this.drawNo++;
    let h = this.hist.get(key);
    if (!h || h.w !== W || h.h !== H) {
      if (h) for (const t of h.t) { this.gl.deleteTexture(t.tex); this.gl.deleteFramebuffer(t.fb); }
      h = { w: W, h: H, t: [this.make(W, H), this.make(W, H)], cur: 0, prevOk: false, curOk: false, used: 0 };
      this.hist.set(key, h);
    }
    h.used = this.drawNo;
    // 1フレーム進んだ（フレームが分からなければ、描くたびに進んだとする）: いまの絵が前の絵になる
    if (frame === undefined || (h.frame !== undefined && frame === h.frame + 1)) {
      h.cur = (1 - h.cur) as 0 | 1;
      h.prevOk = h.curOk;
    } else if (frame !== h.frame) h.prevOk = false; // 初めて・飛んだ（シーンの頭・撮るとき・戻したとき）
    if (reset) h.prevOk = false;
    h.frame = frame;
    return { prev: h.prevOk ? h.t[1 - h.cur].tex : null, out: h.t[h.cur] };
  }

  historyEnd(key: string): void {
    const h = this.hist.get(key);
    if (h) h.curOk = true;
  }

  /** しばらく使っていない前の絵を捨てる（物が消えたとき） */
  sweep(): void {
    for (const [k, h] of this.hist) {
      if (this.drawNo - h.used > 600) {
        for (const t of h.t) { this.gl.deleteTexture(t.tex); this.gl.deleteFramebuffer(t.fb); }
        this.hist.delete(k);
      }
    }
  }
}
