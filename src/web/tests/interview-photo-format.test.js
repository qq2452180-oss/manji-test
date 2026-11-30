import { describe, expect, it } from 'vitest';
import { validateInterviewPhoto } from '../src/lib/interview-photo.js';

describe('photo format detection before upload', () => {
  it.each([
    ['image/jpeg', '\xff\xd8\xff\xe1'],
    ['image/png', '\x89PNG\r\n\x1a\n'],
    ['image/webp', 'RIFF\x10\x00\x00\x00WEBPVP8 '],
    ['image/heic', '\x00\x00\x00\x18ftypheic'],
    ['image/heif', '\x00\x00\x00\x18ftypmif1'],
  ])('identifies %s by the header despite an unrelated file type and extension', async (type, header) => {
    const file = new File([Uint8Array.from(header, char => char.charCodeAt(0))], 'photo.bin', { type: 'application/octet-stream' });
    await expect(validateInterviewPhoto(file)).resolves.toBe(type);
  });

  it.each(['<svg/>', '\x00\x00\x00\x18ftypisom', 'RIFF0000WAVE'])('rejects other content labeled as a photo', async header => {
    const file = new File([header], 'camera.jpg', { type: 'image/jpeg' });
    await expect(validateInterviewPhoto(file)).rejects.toThrow('无法识别照片格式');
  });
});
