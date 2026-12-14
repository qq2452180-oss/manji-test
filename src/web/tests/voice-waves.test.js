import { afterEach, expect, it, vi } from 'vitest';
import { createVoiceWaves } from '../src/lib/voice-waves.js';

afterEach(() => vi.unstubAllGlobals());

it('年轮仅在有声音时刷新，暂停、减少动态效果和卸载时停止', () => {
  const motion = new EventTarget();
  motion.matches = false;
  vi.stubGlobal('matchMedia', () => motion);
  let pending;
  vi.stubGlobal('requestAnimationFrame', callback => { pending = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { pending = null; });
  const noop = () => {};
  const ctx = {
    setTransform: noop, clearRect: vi.fn(), fillRect: noop, beginPath: noop, closePath: noop,
    arc: noop, lineTo: noop, moveTo: noop, fill: noop, stroke: noop,
    createRadialGradient: () => ({ addColorStop: noop }),
  };
  const waves = createVoiceWaves({ getContext: () => ctx });
  waves.update('listening', 0);
  expect(pending).toBeNull();
  waves.update('listening', .04);
  pending(40);
  expect(ctx.clearRect).toHaveBeenCalledTimes(2);
  waves.update('listening', 0);
  for (let time = 80; pending && time <= 1500; time += 40) {
    const draw = pending;
    pending = null;
    draw(time);
  }
  expect(pending).toBeNull();
  waves.update('speaking', .1);
  pending(1600);
  waves.update('paused', .1);
  expect(pending).toBeNull();
  waves.update('speaking', .1);
  motion.matches = true;
  motion.dispatchEvent(new Event('change'));
  expect(pending).toBeNull();
  motion.matches = false;
  motion.dispatchEvent(new Event('change'));
  expect(pending).toBeTypeOf('function');
  waves.stop();
  expect(pending).toBeNull();
});
