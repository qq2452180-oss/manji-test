// 以 320px 为一整圈，圆心的照片和图标由页面固定显示。
const TAU = 2 * Math.PI;
const outline = Array.from({ length: 144 }, (_, i) => {
  const a = i * TAU / 144;
  const grain = .46 * Math.sin(2 * a + .65) + .54 * Math.sin(3 * a - 1) + .3 * Math.sin(5 * a + .3);
  return { a, x: Math.cos(a), y: Math.sin(a), grain };
});

export function createVoiceWaves(canvas) {
  const ctx = canvas.getContext('2d');
  ctx.setTransform(2, 0, 0, 2, 320, 320);
  ctx.lineCap = ctx.lineJoin = 'round';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  // 保留最近约 400ms 的音量，外圈和内圈依次响应同一个音节。
  const history = new Float32Array(13);
  let state, target = 0, frame = 0, last = 0;

  function rim(radius, depth, time, seed) {
    const phase = seed + .86 * Math.sin(time * 3.4);
    const bend = Math.cos(time * 2.3) - seed * .31;
    const ripple = seed + .74 * Math.sin(time * 4.7);
    ctx.beginPath();
    for (const { a, x, y, grain } of outline) {
      const wave = .5 * Math.sin(3 * a + phase) + .3 * Math.sin(5 * a + bend) + .2 * Math.cos(8 * a + ripple);
      const r = radius + grain + depth * wave;
      ctx.lineTo(r * x, r * y);
    }
    ctx.closePath();
  }
  function stroke(color, width, opacity) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.globalAlpha = opacity;
    ctx.stroke();
  }
  function fill(color, opacity) {
    ctx.fillStyle = color;
    ctx.globalAlpha = opacity;
    ctx.fill();
  }
  function draw(time) {
    const listening = state === 'listening', speaking = state === 'speaking';
    const ink = listening ? '#a7731b' : '#b96220';
    const gold = listening ? '#f1bd52' : '#ffa54b';
    const motion = Math.max(history[0], history[3], .76 * history[7], .47 * history[11]);
    ctx.clearRect(-160, -160, 320, 320);
    const halo = ctx.createRadialGradient(0, 0, 66, 0, 0, 127 + motion * 21);
    halo.addColorStop(0, gold);
    halo.addColorStop(1, gold + '00');
    ctx.globalAlpha = .08 + motion * .13;
    ctx.fillStyle = halo;
    ctx.fillRect(-160, -160, 320, 320);

    for (let i = 2; i >= 0; i--) {
      const v = history[(listening ? 2 - i : i) * 2];
      rim(73 + i * 23 + (listening ? -2.5 : 5.8) * v, (1.7 + i) * v, time, i * 1.1);
      fill(gold, .022 + .028 * v);
      stroke('#b68645', 1.2, state === 'paused' ? .26 : .47 - .073 * i + .085 * v);
    }
    // 收音从外向内汇聚，放音从照片边缘向外扩散。没有声音就让波纹消退。
    for (let i = 0; i < 3 && motion; i++) {
      const progress = (time / (listening ? 1.32 : 1.48) + i / 3) % 1;
      const v = history[Math.round(progress * 10)];
      const amplitude = Math.sin(Math.PI * progress) * (.34 * motion + .66 * v);
      const r = listening ? 144 - progress * 77 : 66 + progress * 78;
      const depth = Math.min((r - 64) * .6, listening ? 2 + 6.6 * v : 4 + 11.5 * v) * (.25 + .75 * motion);
      const seed = progress * 2.4 + (listening ? .2 : 1.9);
      rim(r, depth, time, seed);
      fill(gold, amplitude * .075);
      stroke(gold, 3 + amplitude * (listening ? 3 : 6), amplitude * .22);
      stroke(ink, 1 + amplitude * 1.5, amplitude * .83);
      if (speaking) {
        rim(r - 3.7, depth * .84, time - .16, seed + .46);
        stroke(ink, 1, .42 * amplitude);
        rim(r + 3.1, depth * .83, time + .12, seed - .42);
        stroke('#fff8d7', 1.4, .76 * amplitude);
      }
    }
    if (listening) {
      for (let i = 0; i < 96; i++) {
        const a = i * TAU / 96, x = Math.cos(a), y = Math.sin(a);
        const v = history[Math.round(3 + Math.cos(a * 6) + 2 * Math.sin(a * 2))];
        const edge = .52 + .2 * Math.sin(a * 7) + .16 * Math.cos(a * 15 - 1.8) + .12 * Math.sin(a * 24 + time * 4.5);
        const end = 71 + (.37 + .63 * Math.abs(x)) * (4 * motion + v * (3 + 16 * edge));
        ctx.beginPath();
        ctx.moveTo(69 * x, 69 * y);
        ctx.lineTo(end * x, end * y);
        stroke(ink, 2.3, .28 + .52 * v + .12 * edge);
      }
      for (let i = 0; i < 22 && motion; i++) {
        const progress = (time / (.94 + .16 * Math.cos(i * 2)) + i * .618) % 1;
        const angle = i * 2.4, x = Math.cos(angle), y = Math.sin(angle);
        const r = 141 - 67 * progress, size = 1.36 + .54 * Math.cos(i * 1.24);
        const opacity = Math.sin(progress * Math.PI) * motion;
        ctx.beginPath();
        ctx.moveTo(r * x, r * y);
        ctx.lineTo((r + 9) * x, (r + 9) * y);
        stroke(ink, size * .85, opacity * .39);
        ctx.beginPath();
        ctx.arc(r * x, r * y, size, 0, TAU);
        fill(ink, opacity * .94);
      }
    }
    ctx.beginPath();
    ctx.arc(0, 0, 64, 0, TAU);
    fill('#fffdf6', 1);
    stroke('#b68645', 1, .68);
    if (speaking) {
      for (let i = -3; i <= 3; i++) {
        const height = 23 * history[(i + 3) * 2] * (1 - Math.abs(i) / 4) + 1;
        ctx.beginPath();
        ctx.moveTo(i * 10, -height);
        ctx.lineTo(i * 10, height);
        stroke('#a45419', 5, 1);
      }
    }
  }

  function tick(now) {
    frame = 0;
    if (now - last >= 32) {
      last = now;
      history.copyWithin(1, 0);
      const next = history[0] + (target - history[0]) * (target > history[0] ? .55 : .32);
      history[0] = next < .005 ? 0 : next;
      draw(now / 1000);
    }
    if (target || history.some(Boolean)) frame = requestAnimationFrame(tick);
  }
  function reset() {
    cancelAnimationFrame(frame);
    frame = 0;
    const active = state === 'speaking' || state === 'listening';
    history.fill(active && reduced.matches ? .55 : 0);
    draw(.68);
    if (active && target && !reduced.matches) frame = requestAnimationFrame(tick);
  }
  reduced.addEventListener('change', reset);
  return {
    update(nextState, level) {
      const changed = state !== nextState;
      state = nextState;
      // 低于底噪时停止绘制，暂停或等待连接也不响应残留音量。
      const active = state === 'speaking' || state === 'listening';
      target = active && level > .002 ? Math.min(1, Math.sqrt(level) * 2.5) : 0;
      if (changed) reset();
      else if (!frame && target && !reduced.matches) frame = requestAnimationFrame(tick);
    },
    stop() {
      cancelAnimationFrame(frame);
      reduced.removeEventListener('change', reset);
    },
  };
}
