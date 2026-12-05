/**
 * Login-page ambience (canvas half). The aurora is pure CSS — compositor-only
 * transforms, zero canvas cost. This canvas draws just the dot lattice and
 * the pointer ripple rings. The frame loop is capped at ~30fps, renders at
 * 0.8x backing scale (CSS upscales — dots are soft), and skips drawing
 * entirely when the pointer has been idle for a few seconds, so the page
 * costs nothing while untouched. prefers-reduced-motion gets one static
 * frame and no listeners. The sign-in form works with JS fully disabled.
 */

const GREEN = "62, 207, 142";
const BLUE = "122, 162, 247";
const GOLD = "255, 175, 0";
const RIPPLE_COLORS = [GREEN, BLUE, GOLD];

const SCALE = 0.8; // backing-store scale; CSS stretches the canvas back to 100vw/100vh
const GAP = 30; // dot lattice spacing in CSS px
const SIGMA = 30; // ripple influence width
const FRAME_MS = 33; // ~30fps cap — ripples are slow, 60fps buys nothing
const IDLE_MS = 2600; // stop drawing after this much pointer silence

interface Ripple {
  x: number;
  y: number;
  born: number;
  max: number;
  strength: number;
  color: string;
}

interface Ring {
  x: number;
  y: number;
  r: number;
  strength: number;
  color: string;
  alpha: number;
}

let vw = 0;
let vh = 0;

const ease = (p: number) => 1 - (1 - p) ** 3;

const canvas = document.getElementById("loginfx") as HTMLCanvasElement | null;

if (canvas) {
  document.body.classList.add("fx"); // reveals JS-only touches (password toggle)
  wirePasswordToggle();
  wireErrorShake();
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) staticScene(canvas);
  else liveScene(canvas);
}

/** Reveal the password in place. Pure DOM: the form's submit path is untouched. */
function wirePasswordToggle() {
  const wrap = document.querySelector(".pwwrap");
  const input = wrap?.querySelector<HTMLInputElement>('input[name="password"]');
  const btn = wrap?.querySelector<HTMLButtonElement>(".pwtoggle");
  if (!wrap || !input || !btn) return;
  btn.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.setAttribute("aria-pressed", String(show));
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
  });
}

/** app.ts only writes #loginmsg text; translate a fresh non-empty message
 *  into a shake of the card so a failed sign-in feels acknowledged. */
function wireErrorShake() {
  const msg = document.getElementById("loginmsg");
  const form = document.getElementById("loginform");
  if (!msg || !form) return;
  let last = "";
  new MutationObserver(() => {
    const text = msg.textContent ?? "";
    if (text && text !== last) {
      form.classList.remove("loginshake");
      void form.offsetWidth; // restart the CSS animation
      form.classList.add("loginshake");
    }
    last = text;
  }).observe(msg, { childList: true, characterData: true, subtree: true });
}

function fit(canvas: HTMLCanvasElement): void {
  const dpr = Math.min(1.25, devicePixelRatio || 1) * SCALE;
  vw = innerWidth;
  vh = innerHeight;
  canvas.width = Math.max(1, Math.round(vw * dpr));
  canvas.height = Math.max(1, Math.round(vh * dpr));
  canvas.getContext("2d")?.setTransform(dpr, 0, 0, dpr, 0, 0);
}

/** Ripples resolved to this frame's geometry (eased radius, fading strength). */
function ringsAt(ripples: Ripple[], t: number): Ring[] {
  const out: Ring[] = [];
  for (const rp of ripples) {
    const life = (t - rp.born) / 1200;
    if (life < 0 || life >= 1) continue;
    out.push({
      x: rp.x,
      y: rp.y,
      r: rp.max * ease(life),
      strength: (1 - life) * rp.strength,
      color: rp.color,
      alpha: (1 - life) * 0.4 * rp.strength,
    });
  }
  return out;
}

/** One frame: dot lattice (dots near a ring get pushed outward and brighten),
 *  then the rings themselves. `t` in ms. */
function drawScene(canvas: HTMLCanvasElement, t: number, ripples: Ripple[]): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const rings = ringsAt(ripples, t);
  ctx.clearRect(0, 0, vw, vh);

  const boosted: { x: number; y: number; a: number }[] = [];
  ctx.fillStyle = "rgba(255, 255, 255, 0.055)";
  for (let x = GAP / 2; x < vw; x += GAP) {
    for (let y = GAP / 2; y < vh; y += GAP) {
      let px = x;
      let py = y;
      let glow = 0;
      for (const ring of rings) {
        const dx = px - ring.x;
        const dy = py - ring.y;
        const d = Math.hypot(dx, dy) || 1;
        const band = Math.exp(-((d - ring.r) ** 2) / (2 * SIGMA * SIGMA)) * ring.strength;
        if (band > 0.02) {
          px += (dx / d) * band * 8;
          py += (dy / d) * band * 8;
          glow += band * 0.3;
        }
      }
      if (glow > 0.03) boosted.push({ x: px, y: py, a: Math.min(0.32, 0.055 + glow) });
      else ctx.fillRect(px - 1, py - 1, 2, 2);
    }
  }
  for (const d of boosted) {
    ctx.fillStyle = `rgba(255, 255, 255, ${d.a})`;
    ctx.fillRect(d.x - 1, d.y - 1, 2, 2);
  }

  for (const ring of rings) {
    ctx.strokeStyle = `rgba(${ring.color}, ${ring.alpha})`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(ring.x, ring.y, ring.r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = `rgba(${ring.color}, ${ring.alpha * 0.35})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(ring.x, ring.y, ring.r * 0.82, 0, Math.PI * 2);
    ctx.stroke();
  }
}

function staticScene(canvas: HTMLCanvasElement): void {
  fit(canvas);
  drawScene(canvas, 4000, []);
  addEventListener("resize", () => {
    fit(canvas);
    drawScene(canvas, 4000, []);
  });
}

function liveScene(canvas: HTMLCanvasElement): void {
  fit(canvas);
  const ripples: Ripple[] = [];
  let colorIdx = 0;
  let lastMove = 0;
  let lx = -1e4;
  let ly = -1e4;
  let nextAuto = 900;
  let lastFrame = -1e4;
  let lastActivity = performance.now();

  const spawn = (x: number, y: number, max: number, strength: number) => {
    ripples.push({ x, y, born: performance.now(), max, strength, color: RIPPLE_COLORS[colorIdx++ % RIPPLE_COLORS.length] });
    if (ripples.length > 8) ripples.shift();
    lastActivity = performance.now();
  };

  addEventListener("pointermove", (e: PointerEvent) => {
    const now = performance.now();
    if (now - lastMove < 90 || Math.hypot(e.clientX - lx, e.clientY - ly) < 40) return;
    lastMove = now;
    lx = e.clientX;
    ly = e.clientY;
    spawn(e.clientX, e.clientY, 150, 0.8);
  });
  addEventListener("pointerdown", (e: PointerEvent) => spawn(e.clientX, e.clientY, 340, 1.5));
  addEventListener("resize", () => fit(canvas));

  const frame = (t: number) => {
    requestAnimationFrame(frame);
    if (document.hidden) return;
    if (t - lastFrame < FRAME_MS) return; // ~30fps is plenty for slow rings
    lastFrame = t;
    const active = ripples.some((r) => t - r.born < 1200);
    const recentlyUsed = t - lastActivity < IDLE_MS;
    if (!active && !recentlyUsed) return; // idle: no canvas work at all
    if (recentlyUsed && t > nextAuto) {
      // Ambient ripples keep the scene alive briefly after first interaction.
      spawn(Math.random() * vw, Math.random() * vh, 220, 0.5);
      nextAuto = t + 3200 + Math.random() * 2200;
    }
    for (let i = ripples.length - 1; i >= 0; i--) {
      if (t - ripples[i].born >= 1200) ripples.splice(i, 1);
    }
    drawScene(canvas, t, ripples);
  };
  requestAnimationFrame(frame);
}
