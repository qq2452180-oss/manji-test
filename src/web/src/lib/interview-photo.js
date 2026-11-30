const maxPhotoBytes = 10 * 1024 * 1024;
const heicBrands = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs'];

export async function validateInterviewPhoto(file) {
  if (!file.size) throw new Error('照片文件为空，请重新选择。');
  if (file.size > maxPhotoBytes) throw new Error('照片超过 10 MB，请缩小后再发送。');

  // Mobile pickers can omit or mislabel the MIME type. The server verifies the full image.
  let bytes;
  try { bytes = new Uint8Array(await file.slice(0, 64).arrayBuffer()); }
  catch { throw new Error('无法读取这张照片，请从相册重新选择。'); }
  const header = String.fromCharCode(...bytes);
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('RIFF') && header.startsWith('WEBP', 8)) return 'image/webp';
  if (header.startsWith('ftyp', 4)) {
    const brand = header.slice(8, 12);
    if (heicBrands.includes(brand)) return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
  }
  throw new Error('无法识别照片格式，请选择 JPG、PNG、WebP 或 HEIC/HEIF 静态照片。');
}
