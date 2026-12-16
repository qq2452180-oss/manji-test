const maxPhotoBytes = 10 * 1024 * 1024;

// Mobile pickers may omit or mislabel the format. Let the server decode the original file.
export function validateInterviewPhoto(file) {
  if (!file?.size) throw new Error('照片文件为空，请重新选择。');
  if (file.size > maxPhotoBytes) throw new Error('照片超过 10 MB，请缩小后再发送。');
}
