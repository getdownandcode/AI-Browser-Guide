import * as React from "react";
import {
  MEADOW_PRESETS,
  mrfBotany,
  mrfCrestAt,
  mrfHex,
  mrfLayerSpec,
  mrfMistBand,
  mrfNoiseTable,
  mrfPaintLayer,
  mrfRng,
  type MeadowPalette,
  type MeadowPreset,
  type MrfPaintOptions,
} from "./meadow-rise-painting";

/**
 * The painting engine positions its hills in a virtual 1000px landscape.
 * Rendering that landscape at 1000px and scaling it to the panel width keeps
 * all six rolling ridges visible in a narrow 280-420px side panel.
 */
const VIEW_WIDTH = 1000;
// Extra virtual landscape on each side so the largest pointer-parallax shift
// (13.5 CSS px) cannot expose a layer edge at 280px width.
const VIEW_MARGIN = 64;

export interface MeadowRiseBackdropProps {
  /** The sky-zone element; its height marks where the forest floor begins. */
  horizonRef: React.RefObject<HTMLElement | null>;
  preset?: MeadowPreset;
  seed?: number;
  mist?: number;
  drift?: number;
  interactive?: boolean;
  botanicals?: boolean;
  className?: string;
}

function prefersDark(root: HTMLElement | null): boolean {
  if (window.matchMedia("(prefers-color-scheme: dark)").matches) return true;
  if (document.documentElement.classList.contains("dark")) return true;
  return Boolean(root?.closest(".dark"));
}

/**
 * Full-panel painted backdrop adapted from the Meadow Rise footer engine.
 * It reveals immediately on mount, paints in small chunks, and stays decorative
 * (aria-hidden, pointer-events: none) behind the side-panel content.
 */
export function MeadowRiseBackdrop({
  horizonRef,
  preset = "auto",
  seed = 3,
  mist = 0.55,
  drift = 1,
  interactive = true,
  botanicals = true,
  className = "",
}: MeadowRiseBackdropProps) {
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const sceneRef = React.useRef<HTMLDivElement | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const [systemDark, setSystemDark] = React.useState(() =>
    typeof window === "undefined" ? false : prefersDark(null),
  );

  React.useEffect(() => {
    if (preset !== "auto") return;
    const read = () => setSystemDark(prefersDark(rootRef.current));
    read();
    const mo = new MutationObserver(read);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    if (document.body) {
      mo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", read);
    return () => {
      mo.disconnect();
      mq.removeEventListener("change", read);
    };
  }, [preset]);

  const activePreset: MeadowPreset =
    preset === "auto" ? (systemDark ? "moonlit" : "meadow") : preset;
  const colors: MeadowPalette = MEADOW_PRESETS[activePreset];
  const hills = colors.hills;

  const opts = React.useRef({ mist, drift, interactive });
  const wakeRef = React.useRef<() => void>(() => {});

  React.useEffect(() => {
    opts.current = { mist, drift, interactive };
    wakeRef.current();
  }, [mist, drift, interactive]);

  React.useEffect(() => {
    const root = rootRef.current;
    const scene = sceneRef.current;
    const canvas = canvasRef.current;
    if (!root || !scene || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const rgb = (color: string, fallback: number[]) => mrfHex(color) || fallback;
    const sky0 = rgb(colors.sky[0], [244, 244, 239]);
    const sky1 = rgb(colors.sky[1], [233, 236, 227]);
    const hazeC = rgb(colors.haze, sky1);
    const glowC = rgb(colors.glow, [255, 251, 239]);
    const groundC = rgb(colors.ground, [37, 48, 25]);
    const css = (c: number[], alpha: number) =>
      `rgba(${c[0]},${c[1]},${c[2]},${alpha})`;
    const hillC = hills.map((hill) => [
      rgb(hill[0], [120, 140, 80]),
      rgb(hill[1], [80, 100, 50]),
    ]);
    const night = Boolean(colors.night);
    const layerCount = hillC.length;
    const noise = mrfNoiseTable(seed);
    const specs = hillC.map((_, index) => mrfLayerSpec(index, layerCount, seed));

    let W = 1;
    let H = 1;
    let SH = 1;
    let overlap = 1;
    let cs = 1;

    type Layer = { c: HTMLCanvasElement; top: number; w: number; h: number };
    type Job = {
      i: number;
      c: HTMLCanvasElement;
      g: CanvasRenderingContext2D;
      img: ImageData;
      o: MrfPaintOptions;
      w: number;
      h: number;
      col: number;
    };

    const layers: Array<Layer | null> = specs.map(() => null);
    let building = layerCount;
    let builtFor = "";
    let mistC: HTMLCanvasElement | null = null;
    let stars = new Float32Array(0);
    let rebuildTimer = 0;
    let job: Job | null = null;
    let raf = 0;
    let last = 0;
    let dirty = false;
    let tx = 0;
    let ty = 0;
    let px = 0;
    let py = 0;

    const makeMist = () => {
      const w = 320;
      const h = 64;
      const alpha = mrfMistBand(noise, w, h);
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const g = c.getContext("2d");
      if (!g) return;
      const img = g.createImageData(w, h);
      for (let i = 0; i < alpha.length; i++) {
        img.data[i * 4] = hazeC[0];
        img.data[i * 4 + 1] = hazeC[1];
        img.data[i * 4 + 2] = hazeC[2];
        img.data[i * 4 + 3] = alpha[i] * 255;
      }
      g.putImageData(img, 0, 0);
      mistC = c;
    };

    const makeStars = () => {
      if (!night) return;
      const rnd = mrfRng(seed + 404);
      const count = Math.max(16, Math.round((W * H) / 4200));
      stars = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) {
        stars[i * 4] = rnd() * W;
        stars[i * 4 + 1] = Math.pow(rnd(), 1.4) * H * 0.62;
        stars[i * 4 + 2] = 0.5 + rnd() * rnd() * 1.3;
        stars[i * 4 + 3] = rnd() * 6.28;
      }
    };

    const measure = () => {
      W = Math.max(1, root.clientWidth);
      H = Math.max(
        1,
        horizonRef.current?.offsetHeight ?? Math.round(W * 1.3),
      );
      const bodyH = Math.max(0, root.clientHeight - H);
      overlap = Math.round(Math.min(280, Math.max(150, bodyH * 0.55)));
      SH = H + overlap;
      scene.style.height = `${SH}px`;
      cs = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.round(W * cs);
      const ch = Math.round(SH * cs);
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      const signature = `${W}x${H}x${SH}`;
      if (signature !== builtFor) {
        window.clearTimeout(rebuildTimer);
        const first = builtFor === "";
        builtFor = signature;
        const go = () => {
          building = 0;
          job = null;
          makeMist();
          makeStars();
          work();
          draw(performance.now());
          last = performance.now();
          wake();
        };
        if (first) go();
        else rebuildTimer = window.setTimeout(go, 140);
      }
    };

    const startJob = (index: number): Job | null => {
      const spec = specs[index];
      let minC = Infinity;
      for (let x = -VIEW_MARGIN; x <= VIEW_WIDTH + VIEW_MARGIN; x += 4) {
        minC = Math.min(minC, mrfCrestAt(spec, x, VIEW_WIDTH, H));
      }
      const top = Math.floor(minC - 4);
      const s = Math.min(
        window.devicePixelRatio || 1,
        spec.q > 0.5 ? 1.25 : 1,
      );
      const w = Math.ceil((VIEW_WIDTH + VIEW_MARGIN * 2) * s);
      const h = Math.ceil((SH - top) * s);
      const c = document.createElement("canvas");
      const g = h > 0 ? c.getContext("2d") : null;
      if (!g) {
        layers[index] = null;
        return null;
      }
      c.width = w;
      c.height = h;
      let detailTo = H + overlap * 0.8;
      if (index + 1 < layerCount) {
        let maxC = -Infinity;
        for (let x = -VIEW_MARGIN; x <= VIEW_WIDTH + VIEW_MARGIN; x += 4) {
          maxC = Math.max(
            maxC,
            mrfCrestAt(specs[index + 1], x, VIEW_WIDTH, H),
          );
        }
        detailTo = Math.min(detailTo, maxC + 70);
      }
      return {
        i: index,
        c,
        g,
        img: g.createImageData(w, h),
        o: {
          s,
          mx: VIEW_MARGIN,
          top,
          W: VIEW_WIDTH,
          H,
          spec,
          lit: hillC[index][0],
          shadow: hillC[index][1],
          haze: hazeC,
          noise,
          detailTo,
        },
        w,
        h,
        col: 0,
      };
    };

    // Layer painting takes only a few dozen ms; building synchronously in one
    // pass avoids showing half-painted bands on mount or after a resize.
    const work = () => {
      while (building < layerCount) {
        if (!job) job = startJob(building);
        if (!job) {
          building++;
          continue;
        }
        const next = Math.min(job.w, job.col + 40);
        mrfPaintLayer(job.img.data, job.w, job.h, job.o, job.col, next);
        job.col = next;
        if (job.col >= job.w) {
          job.g.putImageData(job.img, 0, 0);
          layers[job.i] = {
            c: job.c,
            top: job.o.top,
            w: job.w / job.o.s,
            h: job.h / job.o.s,
          };
          job = null;
          building++;
        }
      }
    };

    const draw = (now: number) => {
      const o = opts.current;
      ctx.setTransform(cs, 0, 0, cs, 0, 0);

      const sky = ctx.createLinearGradient(0, 0, 0, H * 0.86);
      sky.addColorStop(0, css(sky0, 1));
      sky.addColorStop(1, css(sky1, 1));
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, W, SH);

      // Keep the moon in the top-right gutter so it never collides with the
      // heading in narrow panels; pointer parallax on it stays subtle.
      const gutter = Math.min(28, Math.max(22, W * 0.064));
      const moonR = Math.max(10, Math.min(15, W * 0.042));
      const ox = W - gutter - moonR + px * 8;
      const oy = Math.max(moonR + 16, H * 0.105) + py * 14;

      if (night) {
        for (let i = 0; i < stars.length; i += 4) {
          const twinkle = reduced
            ? 0.8
            : 0.55 + 0.45 * Math.sin(now * 0.0013 + stars[i + 3]);
          ctx.fillStyle = css([236, 240, 255], 0.75 * twinkle);
          const r = stars[i + 2];
          ctx.fillRect(stars[i] - r / 2 + px * 6, stars[i + 1] - r / 2, r, r);
        }
      }

      const R = Math.max(W, H) * 0.62;
      const glow = ctx.createRadialGradient(ox, oy, 0, ox, oy, R);
      glow.addColorStop(0, css(glowC, night ? 0.24 : 0.85));
      glow.addColorStop(0.35, css(glowC, night ? 0.08 : 0.32));
      glow.addColorStop(1, css(glowC, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, W, SH);

      if (night) {
        const k = moonR / 15;
        ctx.fillStyle = css([244, 246, 255], 0.92);
        ctx.beginPath();
        ctx.arc(ox, oy, moonR, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = css(sky0, 0.2);
        ctx.beginPath();
        ctx.arc(ox - 4 * k, oy - 3 * k, 4 * k, 0, Math.PI * 2);
        ctx.arc(ox + 5 * k, oy + 4 * k, 2.5 * k, 0, Math.PI * 2);
        ctx.fill();
      }

      const scaleX = W / VIEW_WIDTH;
      const mistOn = o.mist > 0;
      for (let i = 0; i < layerCount; i++) {
        const layer = layers[i];
        if (!layer) continue;
        const lx = -px * (2 + i * 5);
        const ly = -py * (1 + i * 2);
        ctx.drawImage(
          layer.c,
          -VIEW_MARGIN * scaleX + lx,
          layer.top + ly,
          layer.w * scaleX,
          layer.h,
        );
        if (
          mistOn &&
          mistC &&
          (i === 1 || i === 3) &&
          i + 1 < layerCount
        ) {
          const bw = W * 1.7;
          const bh = H * (i === 1 ? 0.26 : 0.2);
          const speed = (i === 1 ? 7 : 11) * o.drift;
          const off = reduced ? 0 : ((now * speed) / 1000) % bw;
          const y = H * specs[i + 1].base - bh * 0.62;
          ctx.globalAlpha = o.mist * (i === 1 ? 0.9 : 0.65);
          ctx.drawImage(mistC, -off + lx * 1.4, y, bw, bh);
          ctx.drawImage(mistC, bw - off + lx * 1.4, y, bw, bh);
          ctx.globalAlpha = 1;
        }
      }

      ctx.globalCompositeOperation = "soft-light";
      const pool = ctx.createRadialGradient(ox, H * 0.7, 0, ox, H * 0.7, W * 0.5);
      pool.addColorStop(0, css(glowC, night ? 0.3 : 0.45));
      pool.addColorStop(1, css(glowC, 0));
      ctx.fillStyle = pool;
      ctx.fillRect(0, 0, W, SH);
      ctx.globalCompositeOperation = "source-over";

      const groundStart = H - overlap * 0.05;
      const g = ctx.createLinearGradient(0, groundStart, 0, SH);
      g.addColorStop(0, css(groundC, 0));
      g.addColorStop(0.55, css(groundC, 0.72));
      g.addColorStop(1, css(groundC, 1));
      ctx.fillStyle = g;
      ctx.fillRect(0, groundStart, W, SH - groundStart + 1);
    };

    const tick = (now: number) => {
      raf = 0;
      const o = opts.current;
      const live = o.interactive && !reduced;
      px += ((live ? tx : 0) - px) * 0.06;
      py += ((live ? ty : 0) - py) * 0.06;
      const easing =
        Math.abs((live ? tx : 0) - px) > 0.001 ||
        Math.abs((live ? ty : 0) - py) > 0.001;
      const ambient = !reduced && ((o.mist > 0 && o.drift > 0) || night);
      if (dirty || easing || now - last > 50) {
        draw(now);
        last = now;
        dirty = false;
      }
      if (easing || ambient) {
        raf = requestAnimationFrame(tick);
      }
    };

    const wake = () => {
      dirty = true;
      if (!raf) raf = requestAnimationFrame(tick);
    };
    wakeRef.current = wake;

    const onMove = (event: PointerEvent) => {
      const r = root.getBoundingClientRect();
      tx = Math.max(
        -0.5,
        Math.min(0.5, (event.clientX - r.left) / Math.max(1, r.width) - 0.5),
      );
      ty = Math.max(
        -0.5,
        Math.min(0.5, (event.clientY - r.top) / Math.max(1, r.height) - 0.5),
      );
      wake();
    };
    const onLeave = () => {
      tx = 0;
      ty = 0;
      wake();
    };
    const onResize = () => wake();
    const onVisibility = () => wake();

    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerleave", onLeave);
    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", onVisibility);

    const ro = new ResizeObserver(() => {
      measure();
      wake();
    });
    ro.observe(root);
    if (horizonRef.current) ro.observe(horizonRef.current);

    measure();
    wake();

    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(rebuildTimer);
      ro.disconnect();
      if (wakeRef.current === wake) wakeRef.current = () => {};
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [colors, horizonRef, seed]);

  const flowers = React.useMemo(
    () => (botanicals ? mrfBotany(seed, 9) : []),
    [botanicals, seed],
  );

  return (
    <div
      ref={rootRef}
      className={`mr-backdrop${className ? ` ${className}` : ""}`}
      aria-hidden="true"
    >
      <div ref={sceneRef} className="mr-backdrop__scene">
        <canvas ref={canvasRef} className="mr-backdrop__canvas" />
      </div>
      {flowers.length > 0 && (
        <svg
          className="mr-backdrop__botany"
          viewBox="0 0 1200 420"
          preserveAspectRatio="xMidYMax slice"
        >
          {flowers.map((flower, index) => (
            <g
              key={index}
              className="mr-backdrop__stem"
              style={{
                transformOrigin: `${flower.x}px 420px`,
                "--sd": index * 1.7,
              } as React.CSSProperties}
            >
              <path d={flower.stem} />
              {flower.parts.map((d, partIndex) => (
                <path key={partIndex} d={d} />
              ))}
            </g>
          ))}
        </svg>
      )}
    </div>
  );
}

export default MeadowRiseBackdrop;
