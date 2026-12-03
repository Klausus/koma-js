// Paralaje de una página (extensión depth, spec §10.1) con WebGL2, para cualquier lector en el
// navegador: el dibujo de cada viñeta se desplaza según su mapa de profundidad y una postura (−1…1 en
// cada eje: puntero, giroscopio, automático…, a cargo de quien llama). Los bordes, las calles y los
// textos quedan quietos (motionMask), y un píxel nunca toma el color de otra viñeta.
//
// Sin efecto goma: el mapa (de baja resolución) se amplía una vez a la de la imagen afilando los saltos
// entre una figura y su fondo, y el hueco que deja una figura al moverse se rellena con el fondo en
// lugar de estirar su contorno.
import { bbox } from './geometry.ts';
import { motionMask } from './depth.ts';
import type { Shape } from './types.ts';

/** Desplazamiento máximo con intensidad 1, en fracción del ancho de la página. */
export const PARALLAX_SCALE = 0.022;

const VS = `#version 300 es
in vec2 p; out vec2 uv;
void main() { uv = vec2(p.x * .5 + .5, .5 - p.y * .5); gl_Position = vec4(p, 0., 1.); }`;

// Primer pase (una vez por página): el mapa de profundidad, de baja resolución, se amplía a la de la
// imagen afilando los saltos. Ampliado sin más, un borde entre algo cercano y su fondo queda como una
// rampa de varios píxeles de la página, y esa rampa es lo que se ve estirado como goma al moverse.
// Donde los valores de alrededor (4×4) tienen un salto grande, la rampa se convierte en un corte
// limpio, algo desplazado hacia el fondo: el contorno entintado se va entero con su figura y lo que
// queda en el hueco es fondo. Donde no (pendientes suaves, como un suelo que se aleja), se deja como
// está, para que no salgan escalones. No se guía por los colores de la imagen: los rótulos y las tramas
// confundirían los bordes (unas letras blancas tomarían la profundidad de lo blanco de al lado).
const UP = `#version 300 es
precision highp float;
in vec2 uv; out vec4 color;
uniform sampler2D dep, mask;
uniform vec2 depSize;
ivec2 cell(vec2 q) { return ivec2(clamp(q, vec2(0.), depSize - 1.)); }
float own(vec2 q) { return texelFetch(mask, cell(q), 0).g; }
// Solo cuenta lo de la misma viñeta: las calles tienen profundidad 0 y un borde de viñeta no es un
// salto del dibujo (cortaría lo que toca el borde, como un rótulo).
float me, mine;
float at(vec2 q) { return abs(own(q) - me) < .001 ? texelFetch(dep, cell(q), 0).r : mine; }
void main() {
  // En un framebuffer la fila 0 es la de abajo: se escribe la fila v en la fila v de la textura.
  vec2 q = vec2(uv.x, 1. - uv.y);
  vec2 pl = q * depSize - .5;
  vec2 b = floor(pl), f = pl - b;
  me = own(floor(q * depSize));
  mine = texelFetch(dep, cell(floor(q * depSize)), 0).r;
  float d = mix(mix(at(b), at(b + vec2(1., 0.)), f.x), mix(at(b + vec2(0., 1.)), at(b + vec2(1.)), f.x), f.y);
  float lo = 1., hi = 0.;
  for (int j = -1; j <= 2; j++) for (int i = -1; i <= 2; i++) { float v = at(b + vec2(float(i), float(j))); lo = min(lo, v); hi = max(hi, v); }
  float r = hi - lo;
  if (r > .2) d = mix(lo, hi, smoothstep(.12, .3, (d - lo) / r));
  color = vec4(vec3(d), 1.);
}`;

// Un punto s con cercanía n se ve en u = s + o·(n − foco)·peso. Para cada píxel u se prueban capas de
// cerca a lejos y se toma la primera que cuadra; después se afina entre las dos últimas. Si el rayo
// choca con el costado de algo más cercano (el hueco que deja un primer plano al moverse), no se
// repite su borde: el hueco toma el fondo del otro lado del borde, que conserva la trama.
const FS = `#version 300 es
precision highp float;
in vec2 uv; out vec4 color;
uniform sampler2D img, dep, mask;
uniform vec2 offset; uniform float focus;
const float FILL = .05;
float near(vec2 s) { return texture(dep, s).r; }
float owner(vec2 s) { ivec2 n = textureSize(mask, 0); return texelFetch(mask, clamp(ivec2(s * vec2(n)), ivec2(0), n - 1), 0).g; }
// Con las derivadas de uv, no las de s: dentro del bucle (que no es uniforme entre píxeles vecinos)
// las implícitas no valen y la tarjeta tomaría un nivel de mipmap borroso (manchas grises).
vec2 gx, gy;
vec3 pick(vec2 s) { return textureGrad(img, clamp(s, vec2(0.), vec2(1.)), gx, gy).rgb; }
void main() {
  gx = dFdx(uv); gy = dFdy(uv);
  vec4 m = texture(mask, uv);
  vec2 o = offset * m.b * m.r;
  vec2 s = uv;
  vec3 col = vec3(-1.);
  if (m.r > 0.002) {
    const int STEPS = 32;
    float prev = 1.;
    s = uv - o * (0. - focus);
    float me = owner(uv);
    for (int i = 0; i <= STEPS; i++) {
      float L = 1. - float(i) / float(STEPS);
      if (near(uv - o * (L - focus)) >= L) {
        float a = prev, b = L;
        for (int k = 0; k < 6; k++) { float h = (a + b) * .5; if (near(uv - o * (h - focus)) >= h) b = h; else a = h; }
        s = uv - o * (b - focus);
        // ¿Borde? Un salto grande de profundidad en un tramo muy corto del rayo (no una superficie).
        if (near(uv - o * (b - .03 - focus)) - near(uv - o * (a + .03 - focus)) > .15) {
          // Costado de un primer plano: se toma el fondo del otro lado del borde (nivel «a»).
          for (int k = 1; k <= 3; k++) {
            vec2 t = uv - o * (a + FILL * float(k) - focus);
            if (abs(owner(t) - me) < .001 && near(t) < a) { col = pick(t); break; }
          }
        }
        break;
      }
      prev = L;
    }
    if (abs(owner(s) - me) > .001) s = uv;
  }
  color = vec4(col.r >= 0. ? col : pick(s), 1.);
}`;

type Source = TexImageSource & { width: number; height: number };

export interface ParallaxPage {
  /** La página (ya decodificada: un HTMLImageElement cargado, un ImageBitmap, un canvas…). */
  image: Source;
  /** Su mapa de profundidad (spec §10.1), decodificado. */
  depth: Source;
  /** Viñetas y textos de la página, normalizados. */
  panels: Shape[];
  texts: Shape[];
}

export interface ParallaxRenderer {
  /** Lado del mapa ampliado: la imagen, como mucho 2048 px de lado. */
  readonly width: number;
  readonly height: number;
  /**
   * Pinta la página con la postura (x, y), cada una entre −1 y 1 multiplicada por la intensidad (1 es
   * lo normal). Usa el tamaño actual del lienzo.
   */
  draw(x: number, y: number): void;
  /** Libera las texturas y los programas (el contexto lo libera quien creó el lienzo). */
  dispose(): void;
}

const sizeOf = (s: Source) => ('naturalWidth' in s && s.naturalWidth ? { w: s.naturalWidth, h: s.naturalHeight } : { w: s.width, h: s.height });

/**
 * Prepara el paralaje de una página en un lienzo. Devuelve `undefined` si no hay WebGL2: entonces se
 * deja ver la imagen normal. Si los sombreadores no compilan, lanza un error.
 */
export function createParallax(canvas: HTMLCanvasElement | OffscreenCanvas, page: ParallaxPage): ParallaxRenderer | undefined {
  const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false }) as WebGL2RenderingContext | null;
  if (!gl) return undefined;
  const textures: WebGLTexture[] = [];
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
    return s;
  };
  const program = (fs: string) => {
    const pr = gl.createProgram()!;
    gl.attachShader(pr, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(pr, compile(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(pr, 0, 'p');
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr) ?? 'programa');
    return pr;
  };
  const texture = (unit: number, upload: () => void, filter: number = gl.LINEAR, minFilter: number = filter) => {
    const t = gl.createTexture()!;
    textures.push(t);
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    upload();
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };

  const { w: IW, h: IH } = sizeOf(page.image);
  const { w: W, h: H } = sizeOf(page.depth);
  // Máscara: R cuánto se mueve, G a qué viñeta pertenece, B escala de la viñeta (las pequeñas se
  // mueven menos que una a página completa, en proporción a su tamaño).
  const { weight, owner } = motionMask(page.panels, page.texts, W, H);
  const scale = new Uint8Array(256).fill(255);
  page.panels.slice(0, 255).forEach((sh, k) => { const b = bbox(sh); scale[k + 1] = Math.round(255 * Math.max(0.35, Math.min(1, Math.sqrt(b.w * b.h)))); });
  const mask = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { mask[i * 4] = weight[i]; mask[i * 4 + 1] = owner[i]; mask[i * 4 + 2] = scale[owner[i]]; mask[i * 4 + 3] = 255; }

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  // La imagen con mipmaps: al dibujarla más pequeña que su tamaño no salen dientes de sierra.
  texture(0, () => { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page.image); gl.generateMipmap(gl.TEXTURE_2D); }, gl.LINEAR, gl.LINEAR_MIPMAP_LINEAR);
  const low = texture(3, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page.depth), gl.NEAREST);
  texture(2, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, mask));

  // Mapa ampliado, a la resolución de la imagen (como mucho 2048 px de lado), una sola vez.
  const sc = Math.min(1, 2048 / Math.max(IW, IH));
  const UW = Math.max(W, Math.round(IW * sc)), UH = Math.max(H, Math.round(IH * sc));
  const fine = texture(1, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, UW, UH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null));
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fine, 0);
  const up = program(UP);
  gl.useProgram(up);
  gl.uniform1i(gl.getUniformLocation(up, 'dep'), 3);
  gl.uniform1i(gl.getUniformLocation(up, 'mask'), 2);
  gl.uniform2f(gl.getUniformLocation(up, 'depSize'), W, H);
  gl.viewport(0, 0, UW, UH);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(fb);
  gl.deleteTexture(low);
  textures.splice(textures.indexOf(low), 1);
  gl.deleteProgram(up);

  const prog = program(FS);
  gl.useProgram(prog);
  gl.uniform1i(gl.getUniformLocation(prog, 'img'), 0);
  gl.uniform1i(gl.getUniformLocation(prog, 'dep'), 1);
  gl.uniform1i(gl.getUniformLocation(prog, 'mask'), 2);
  const uOffset = gl.getUniformLocation(prog, 'offset');
  gl.uniform1f(gl.getUniformLocation(prog, 'focus'), 0.5);
  const aspect = IW / IH;

  return {
    width: UW,
    height: UH,
    draw(x, y) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(uOffset, -x * PARALLAX_SCALE, -y * PARALLAX_SCALE * aspect);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose() {
      for (const t of textures) gl.deleteTexture(t);
      textures.length = 0;
      gl.deleteProgram(prog);
      gl.deleteBuffer(buf);
    },
  };
}
