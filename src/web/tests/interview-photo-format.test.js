import { describe, expect, it } from 'vitest';
import { validateInterviewPhoto } from '../src/lib/interview-photo.js';

describe('photo checks before upload', () => {
  it.each(['', 'application/octet-stream', 'image/jpeg', 'image/avif'])('leaves format detection to the server for type "%s"', type => {
    const file = new File(['\x00\x00\x00\x18ftypavif'], 'photo.bin', { type });
    expect(() => validateInterviewPhoto(file)).not.toThrow();
  });

  it('requires only a nonempty file up to and including 10 MB', () => {
    const limit = 10 * 1024 * 1024;
    expect(() => validateInterviewPhoto(null)).toThrow('照片文件为空');
    expect(() => validateInterviewPhoto({ size: 0 })).toThrow('照片文件为空');
    expect(() => validateInterviewPhoto({ size: limit })).not.toThrow();
    expect(() => validateInterviewPhoto({ size: limit + 1 })).toThrow('照片超过 10 MB');
  });
});
